/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { TypedEventEmitter } from "@fluid-internal/client-utils";
import type { IDeltaManager } from "@fluidframework/container-definitions/internal";
import type {
	IEvent,
	IEventProvider,
	ITelemetryBaseLogger,
	ITelemetryBaseProperties,
} from "@fluidframework/core-interfaces";
import type {
	IClient,
	IClientDetails,
	IQuorumClients,
	ISequencedClient,
} from "@fluidframework/driver-definitions";
import { MessageType } from "@fluidframework/driver-definitions/internal";
import {
	createChildLogger,
	type TelemetryLoggerExt,
} from "@fluidframework/telemetry-utils/internal";

import { summarizerClientType } from "./summarizerTypes.js";
// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
import type { ISummaryCollectionOpEvents } from "./summaryCollection.js";

function isClientEligible(client: ISequencedClient): boolean {
	const details: IClient["details"] | undefined = client.client.details;
	return (
		details === undefined || SummarizerClientElection.clientDetailsPermitElection(details)
	);
}

/**
 * Serialized state of the summarizer election.
 * @internal
 */
export interface ISerializedElection {
	/**
	 * Summary-progress baseline: the latest ack observed since the elected client changed,
	 * or its election sequence number. Parent-only changes preserve this value.
	 * @remarks The historical field name is retained for snapshot compatibility; the value tracks summary progress.
	 */
	readonly electionSequenceNumber: number;

	/** Elected parent or incumbent summarizer child. */
	readonly electedClientId: string | undefined;

	/**
	 * Compatibility only: readers starting with 3.12 derive the parent from quorum and ignore this field.
	 * Keep writing the parent identity while readers from 3.11 or earlier remain in the supported compatibility window.
	 */
	readonly electedParentId: string | undefined;
}

export interface ISummarizerClientElectionEvents extends IEvent {
	(event: "electedSummarizerChanged", handler: () => void): void;
}

export interface ISummarizerClientElection
	extends IEventProvider<ISummarizerClientElectionEvents> {
	readonly electedClientId: string | undefined;
	readonly electedParentId: string | undefined;
}

/**
 * Tracks the parent responsible for creating a summarizer and the elected client.
 * The elected client is either that parent or an incumbent summarizer child.
 *
 * Parent succession retains the incumbent child until its quorum departure.
 * When electedClientId === electedParentId, the parent may create a new child.
 *
 * On load, choose the parent from quorum and restore the summary-progress baseline.
 * Keep the recorded child if it is still a summarizer in quorum.
 */
export class SummarizerClientElection
	extends TypedEventEmitter<ISummarizerClientElectionEvents>
	implements ISummarizerClientElection
{
	private _electedParentId: string | undefined;
	private _electedClientId: string | undefined;
	/** Initial/restored baseline, replaced when the elected client changes. */
	private _electionSequenceNumber: number;
	/** Latest observed ack sequence number, cleared when the elected client changes. */
	private lastSummaryAckSeqForClient: number | undefined;
	/** Sequence number of the last warning, used to rate-limit progress telemetry. */
	private lastReportedSeq = 0;
	private lastReportedUnelectedSummarizerCount = 0;

	private readonly logger: TelemetryLoggerExt;

	public get electedClientId(): string | undefined {
		return this._electedClientId;
	}

	public get electedParentId(): string | undefined {
		return this._electedParentId;
	}

	constructor(
		logger: ITelemetryBaseLogger,
		private readonly deltaManager: Pick<
			IDeltaManager<unknown, unknown>,
			"lastSequenceNumber" | "lastMessage"
		>,
		private readonly quorum: Pick<IQuorumClients, "getMembers" | "getMember" | "on">,
		// eslint-disable-next-line import-x/no-deprecated -- Internal implementation use is supported (AB#88250).
		private readonly summaryCollection: IEventProvider<ISummaryCollectionOpEvents>,
		private readonly maxOpsSinceLastSummary: number,
		initialState: ISerializedElection | number,
	) {
		super();
		this.logger = createChildLogger({ logger, namespace: "SummarizerClientElection" });
		this._electedParentId = this.findOldestEligibleParent();

		if (typeof initialState === "number") {
			this._electionSequenceNumber = initialState;
			this._electedClientId = this.findSummarizerInQuorum() ?? this._electedParentId;
		} else {
			this._electionSequenceNumber = initialState.electionSequenceNumber;
			this.initFromSerializedState(initialState);
		}
		this.reportUnelectedSummarizerMembership("initial");
		quorum.on("addMember", (clientId: string, client: ISequencedClient) => {
			const sequenceNumber = deltaManager.lastSequenceNumber;
			if (!isClientEligible(client)) {
				return;
			}
			const isSummarizer = client.client.details.type === summarizerClientType;
			const electedClientIsSummarizer =
				this.electedClientId !== undefined &&
				this.quorum.getMember(this.electedClientId)?.client.details?.type ===
					summarizerClientType;
			if (this.electedClientId === undefined || (isSummarizer && !electedClientIsSummarizer)) {
				this.updateElection(
					clientId,
					isSummarizer ? this.electedParentId : clientId,
					sequenceNumber,
				);
			} else if (this.electedParentId === undefined && !isSummarizer) {
				this.updateElection(this.electedClientId, clientId, sequenceNumber);
			} else if (isSummarizer) {
				this.reportUnelectedSummarizerMembership("membershipChange");
			}
		});

		quorum.on("removeMember", (clientId: string) => {
			const sequenceNumber = deltaManager.lastSequenceNumber;

			if (clientId === this.electedClientId) {
				const parentId = this.findOldestEligibleParent();
				this.updateElection(parentId, parentId, sequenceNumber);
			} else if (clientId === this.electedParentId) {
				this.updateElection(
					this.electedClientId,
					this.findOldestEligibleParent(),
					sequenceNumber,
				);
			} else if (this.lastReportedUnelectedSummarizerCount > 0) {
				// A departure that leaves the election unchanged cannot introduce an unelected summarizer.
				this.reportUnelectedSummarizerMembership("membershipChange");
			}
		});

		// Recover an absent election; otherwise monitor summary progress.
		this.summaryCollection.on("default", ({ sequenceNumber }) => {
			if (this.electedClientId === undefined) {
				this.resetElectedClient(sequenceNumber);
				return;
			}

			const baseline = this.lastSummaryAckSeqForClient ?? this._electionSequenceNumber;
			const opsWithoutSummary = sequenceNumber - baseline;
			if (opsWithoutSummary > this.maxOpsSinceLastSummary) {
				const opsSinceLastReport = sequenceNumber - this.lastReportedSeq;
				if (opsSinceLastReport > this.maxOpsSinceLastSummary) {
					this.logger.sendTelemetryEvent({
						eventName: "ElectedClientNotSummarizing",
						electedClientId: this.electedClientId,
						lastSummaryAckSeqForClient: this.lastSummaryAckSeqForClient,
						electionSequenceNumber: this._electionSequenceNumber,
						opsWithoutSummary,
					});
					this.lastReportedSeq = sequenceNumber;
				}
			}
		});

		this.summaryCollection.on(MessageType.SummaryAck, (op) => {
			this.lastSummaryAckSeqForClient = op.sequenceNumber;
		});
	}

	/**
	 * Keep the recorded child if it is still a summarizer in quorum.
	 * If the recorded client is interactive or ineligible, elect the oldest eligible parent.
	 * If the recorded client is absent, choose the oldest summarizer, or the parent if none exists.
	 */
	private initFromSerializedState(state: ISerializedElection): void {
		const members = this.quorum.getMembers();

		if (state.electedClientId === undefined) {
			// With no recorded identity, recover from the children currently in quorum.
			this._electedClientId = this.findSummarizerInQuorum() ?? this.electedParentId;
			return;
		}

		const member = members.get(state.electedClientId);
		if (member === undefined) {
			// The recorded client has left; retain an existing child if one is available.
			this._electedClientId = this.findSummarizerInQuorum() ?? this.electedParentId;
			this.logger.sendErrorEvent({
				eventName: "InitialElectedClientNotFound",
				electionSequenceNumber: state.electionSequenceNumber,
				expectedClientId: state.electedClientId,
				electedClientId: this.electedClientId,
				clientCount: members.size,
			});
		} else if (isClientEligible(member)) {
			// A recorded interactive client means no child was elected.
			// Do not elect another child just because it is in quorum.
			this._electedClientId =
				member.client.details.type === summarizerClientType
					? state.electedClientId
					: this.electedParentId;
		} else {
			// Current writers never elect ineligible clients; this only handles legacy or invalid snapshot state.
			// An ineligible recorded client was not a summarizer. Recover to the parent
			// rather than promote a child that may have been intentionally ignored.
			this._electedClientId = this.electedParentId;
			this.logger.sendErrorEvent({
				eventName: "InitialElectedClientIneligible",
				electionSequenceNumber: state.electionSequenceNumber,
				expectedClientId: state.electedClientId,
				electedClientId: this.electedClientId,
			});
		}
	}

	/**
	 * Applies an election transition, preserving summary progress through parent-only changes.
	 */
	private updateElection(
		clientId: string | undefined,
		parentId: string | undefined,
		sequenceNumber: number,
	): void {
		if (clientId === this.electedClientId && parentId === this.electedParentId) {
			return;
		}
		const previousElectedClientId = this.electedClientId;
		const previousElectedParentId = this.electedParentId;
		if (clientId !== this.electedClientId) {
			this._electionSequenceNumber = sequenceNumber;
			this.lastSummaryAckSeqForClient = undefined;
		}
		this._electedClientId = clientId;
		this._electedParentId = parentId;
		this.logger.sendTelemetryEvent({
			eventName: "ElectionChanged",
			previousElectedClientId,
			previousElectedParentId,
			electedClientId: this.electedClientId,
			electedParentId: this.electedParentId,
			sequenceNumber,
		});
		if (clientId === undefined) {
			this.resetElectedClient(sequenceNumber);
		}
		this.emit("electedSummarizerChanged");
		this.reportUnelectedSummarizerMembership("electionChange");
	}

	/** Captures the current quorum and election state for telemetry. */
	public getSummarizerQuorumTelemetry(): ITelemetryBaseProperties & {
		summarizerCount: number;
		electedClientIsSummarizerInQuorum: boolean;
	} {
		let summarizerCount = 0;
		const summarizerIds: string[] = [];
		let electedClientIsSummarizerInQuorum = false;
		for (const [id, member] of this.quorum.getMembers()) {
			if (member.client.details?.type === summarizerClientType) {
				summarizerCount++;
				if (summarizerIds.length < 10) {
					summarizerIds.push(id);
				}
				electedClientIsSummarizerInQuorum ||= id === this.electedClientId;
			}
		}
		const { lastSequenceNumber: sequenceNumber, lastMessage } = this.deltaManager;
		return {
			sequenceNumber,
			sequencedTimestamp:
				lastMessage?.sequenceNumber === sequenceNumber ? lastMessage.timestamp : undefined,
			summarizerCount,
			summarizerClientIds: JSON.stringify(summarizerIds),
			summarizerClientIdsTruncated: summarizerCount > summarizerIds.length,
			electedClientId: this.electedClientId,
			electedParentId: this.electedParentId,
			electedClientIsSummarizerInQuorum,
			presenceRuleWouldPreventCreation:
				this.electedParentId !== undefined &&
				this.electedClientId === this.electedParentId &&
				summarizerCount > 0,
		};
	}

	private reportUnelectedSummarizerMembership(
		trigger: "initial" | "membershipChange" | "electionChange",
	): void {
		const quorumTelemetry = this.getSummarizerQuorumTelemetry();
		const unelectedSummarizerCount =
			quorumTelemetry.summarizerCount -
			(quorumTelemetry.electedClientIsSummarizerInQuorum ? 1 : 0);
		const previousCount = this.lastReportedUnelectedSummarizerCount;
		// Skip uninteresting cases with no unelected summarizer now or in the last report.
		if (unelectedSummarizerCount === 0 && previousCount === 0) {
			return;
		}
		// Skip membership-only changes that leave the unelected summarizer count unchanged,
		// such as a non-elected interactive client leaving.
		if (trigger === "membershipChange" && unelectedSummarizerCount === previousCount) {
			return;
		}
		this.lastReportedUnelectedSummarizerCount = unelectedSummarizerCount;
		this.logger.sendTelemetryEvent({
			...quorumTelemetry,
			eventName: "UnelectedSummarizerMembership",
			trigger,
		});
	}

	/**
	 * Resets the parent to the oldest eligible interactive client, retaining an elected summarizer.
	 */
	public resetElectedClient(sequenceNumber: number): void {
		const parentId = this.findOldestEligibleParent();
		this.updateElection(
			this.electedClientId === undefined || this.electedClientId === this.electedParentId
				? parentId
				: this.electedClientId,
			parentId,
			sequenceNumber,
		);
	}

	/** Selects the oldest eligible interactive parent. */
	private findOldestEligibleParent(): string | undefined {
		let nextId: string | undefined;
		let nextSeq = Number.POSITIVE_INFINITY;

		for (const [clientId, client] of this.quorum.getMembers()) {
			if (
				isClientEligible(client) &&
				client.client.details.type !== summarizerClientType &&
				client.sequenceNumber < nextSeq
			) {
				nextId = clientId;
				nextSeq = client.sequenceNumber;
			}
		}
		return nextId;
	}

	/** Selects the oldest summarizer client in quorum. */
	private findSummarizerInQuorum(): string | undefined {
		let oldestId: string | undefined;
		let oldestSequenceNumber = Number.POSITIVE_INFINITY;
		for (const [clientId, client] of this.quorum.getMembers()) {
			if (
				client.client.details.type === summarizerClientType &&
				client.sequenceNumber < oldestSequenceNumber
			) {
				oldestId = clientId;
				oldestSequenceNumber = client.sequenceNumber;
			}
		}
		return oldestId;
	}

	public serialize(): ISerializedElection {
		return {
			electionSequenceNumber: this.lastSummaryAckSeqForClient ?? this._electionSequenceNumber,
			electedClientId: this.electedClientId,
			electedParentId: this._electedParentId,
		};
	}

	public static readonly clientDetailsPermitElection = (details: IClientDetails): boolean =>
		details.capabilities.interactive || details.type === summarizerClientType;
}
