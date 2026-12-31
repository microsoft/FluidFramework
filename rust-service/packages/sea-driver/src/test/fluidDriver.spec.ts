/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { setImmediate } from "node:timers/promises";

import { SummaryType, type ISummaryTree } from "@fluidframework/driver-definitions";
import {
	MessageType,
	type ISummaryContext,
} from "@fluidframework/driver-definitions/internal";
import { createMemoryService } from "@fluidframework/sea-typescript/internal";
import { useFakeTimers } from "sinon";

import {
	SeaDeltaConnection,
	SeaDeltaStorage,
	SeaDocumentService,
	SeaDocumentStorage,
	SeaDriver,
	SeaSessionDriverClient,
	type DriverSnapshot,
	type NodeSession,
} from "../index.js";

describe("SeaDriver", () => {
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	for (const fail of [false, true]) {
		it(`bounds outstanding directory streams and closes them on ${fail ? "failure" : "success"}`, async () => {
			const service = await createMemoryService({ environment: "node" });
			let reading = false;
			let active = 0;
			let peak = 0;
			let calls = 0;
			let release: () => void = () => assert.fail("gate not initialized");
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const failure = new Error("Injected directory failure");
			const client = new SeaSessionDriverClient(async (document, options) => {
				const session = await service.open(document, options);
				return {
					...session,
					getBlobTrees: (roots, hint) => {
						const stream = session.getBlobTrees(roots, hint);
						const ordinal = reading ? ++calls : 0;
						let cancelled = false;
						if (ordinal > 0) {
							active++;
							peak = Math.max(peak, active);
						}
						return {
							cancel: () => {
								if (!cancelled && ordinal > 0) active--;
								cancelled = true;
								stream.cancel();
							},
							next: async () => {
								if (ordinal > 1) {
									await gate;
									if (fail) throw failure;
								}
								return stream.next();
							},
						};
					},
				};
			}, "readOnly");
			try {
				await client.create();
				const blob = await client.uploadBlob(encoder.encode("value"));
				const entries = Array.from({ length: 9 }, (_, i) => ({
					path: encoder.encode(`directory-${i}/value`),
					blob: blob.digest,
				}));
				const root = await client.publishSummary(entries);
				reading = true;
				let settled = false;
				const loading = client.fetchSummary(root.digest);
				void loading.then(
					() => {
						settled = true;
					},
					() => {
						settled = true;
					},
				);
				const checked = fail
					? assert.rejects(loading, (error) => error === failure)
					: loading.then((actual) => assert.deepEqual(actual, entries));
				for (let attempt = 0; calls < 2 && attempt < 100; attempt++) await setImmediate();
				assert.equal(calls, 2, "one root request and one child batch must be admitted");
				assert.equal(settled, false, "loading must wait for the pending response");
				release();
				await checked;
				assert.equal(peak, 1);
				assert.equal(active, 0);
				if (fail) assert.equal(calls, 2, "failure must stop later batches");
			} finally {
				release();
				client.disconnect();
				await client.reconnect();
				service.close();
			}
		});
	}

	it("published summary proposals produce ordered replayable acknowledgments", async () => {
		const service = await createMemoryService({ environment: "node" });
		const writer = new SeaSessionDriverClient(service.open, "clientSelected");
		const observer = new SeaSessionDriverClient(service.open, "readOnly");
		try {
			const document = await writer.create();
			await writer.openSession(document, encoder.encode("session"));
			const root = await writer.publishSummary([]);
			const version = await writer.publishSnapshotRoot(undefined, undefined, root.digest);
			const handle = Buffer.from(version).toString("hex");
			const subscription = await writer.subscribeProjected(version);
			try {
				await writer.submitEvent(
					encoder.encode(
						JSON.stringify({
							clientSequenceNumber: 1,
							referenceSequenceNumber: 0,
							type: MessageType.Summarize,
							contents: JSON.stringify({ handle }),
						}),
					),
					version,
				);
				const history = await writer.readProjected();
				const messages = history.operations.map((operation) =>
					JSON.parse(decoder.decode(operation.payload)),
				);
				assert.deepEqual(
					messages.map((message) => message.type),
					[MessageType.Summarize, MessageType.SummaryAck],
				);
				assert.deepEqual(messages[1].contents, {
					handle,
					summaryProposal: { summarySequenceNumber: 1 },
				});
				assert.equal((await subscription.next()).eventType, "application");
				assert.equal((await subscription.next()).eventType, "summaryAck");
				await observer.openSession(document, encoder.encode("observer-session"));
				assert.deepEqual((await observer.readProjected()).operations, history.operations);
				const page = await new SeaDeltaStorage(observer).fetchMessages(2, 3).read();
				assert.equal(page.done, false);
				if (!page.done) {
					assert.equal(page.value.length, 1);
					assert.equal(page.value[0]?.type, MessageType.SummaryAck);
					assert.equal(page.value[0]?.clientId, null);
					assert.equal(page.value[0]?.sequenceNumber, 2);
				}
			} finally {
				await subscription.cancel();
			}
		} finally {
			writer.disconnect();
			observer.disconnect();
			await Promise.all([writer.reconnect(), observer.reconnect()]);
			service.close();
		}
	});

	it("summary uploads remain private until proposal submission and are discarded on close", async () => {
		const service = await createMemoryService({ environment: "node" });
		const writer = new SeaSessionDriverClient(service.open, "clientSelected");
		const observer = new SeaSessionDriverClient(service.open, "readOnly");
		try {
			const document = await writer.create();
			await writer.openSession(document, encoder.encode("session"));
			const storage = new SeaDocumentStorage(writer);
			await storage.uploadInitialSummary({ type: SummaryType.Tree, tree: {} });
			const initial = (await storage.getVersions(null, 1))[0];
			assert.ok(initial);
			await writer.announceMembership(encoder.encode(JSON.stringify({ mode: "write" })));
			await writer.readProjected();
			await observer.openSession(document, encoder.encode("observer"));
			const reference = writer.positionForSequence(1);
			assert.ok(reference);
			const abandoned = await storage.uploadSummaryWithContext(
				{
					type: SummaryType.Tree,
					tree: { value: { type: SummaryType.Blob, content: "abandoned" } },
				},
				{ referenceSequenceNumber: 1, ackHandle: initial.id, proposalHandle: undefined },
			);
			const beforeReplacement = await observer.latestSnapshot();
			assert.ok(beforeReplacement);
			assert.equal(Buffer.from(beforeReplacement.id).toString("hex"), initial.id);
			writer.disconnect();
			await writer.openSession(document, encoder.encode("replacement"));
			const afterReplacement = await observer.latestSnapshot();
			assert.ok(afterReplacement);
			assert.equal(Buffer.from(afterReplacement.id).toString("hex"), initial.id);
			const proposal = await storage.uploadSummaryWithContext(
				{
					type: SummaryType.Tree,
					tree: { value: { type: SummaryType.Blob, content: "accepted" } },
				},
				{ referenceSequenceNumber: 1, ackHandle: initial.id, proposalHandle: undefined },
			);
			assert.notEqual(proposal, abandoned);
			await writer.submitEvent(
				encoder.encode(
					JSON.stringify({
						type: MessageType.Summarize,
						contents: JSON.stringify({ handle: proposal }),
					}),
				),
				reference,
			);
			const published = await observer.latestSnapshot();
			assert.ok(published);
			assert.deepEqual(published.atEvent, reference);
			const snapshot = await new SeaDocumentStorage(observer).getSnapshotTree();
			assert.ok(snapshot);
			assert.ok(snapshot.blobs.value);
			assert.equal(decoder.decode(await storage.readBlob(snapshot.blobs.value)), "accepted");
			const history = await observer.readProjected();
			const acknowledgment = history.operations.find(
				(operation) => operation.eventType === "summaryAck",
			);
			assert.ok(acknowledgment);
			assert.equal(
				JSON.parse(decoder.decode(acknowledgment.payload)).contents.handle,
				Buffer.from(reference).toString("hex"),
			);
		} finally {
			writer.disconnect();
			observer.disconnect();
			await Promise.all([writer.reconnect(), observer.reconnect()]);
			service.close();
		}
	});

	for (const replaceAt of ["proposal", "wrapper", "publication"]) {
		it(`accepted summary proposals stay with their author through ${replaceAt}`, async () => {
			const service = await createMemoryService({ environment: "node" });
			let proposed = false;
			let acknowledgments = 0;
			const writer = new SeaSessionDriverClient(async (...args) => {
				const session = await service.open(...args);
				const replace = async (stage: string): Promise<void> => {
					if (proposed && replaceAt === stage)
						await writer.openSession(session.document, encoder.encode("replacement"));
				};
				return {
					...session,
					submit: async (...submissionArgs) => {
						const message = JSON.parse(decoder.decode(submissionArgs[1]));
						if (message.type === MessageType.SummaryAck) acknowledgments++;
						const position = await session.submit(...submissionArgs);
						if (message.type === MessageType.Summarize) {
							proposed = true;
							await replace("proposal");
						}
						return position;
					},
					putNode: async (children) => {
						const node = await session.putNode(children);
						await replace("wrapper");
						return node;
					},
					publishSnapshot: async (...args) => {
						const result = await session.publishSnapshot(...args);
						await replace("publication");
						return result;
					},
				};
			}, "clientSelected");
			try {
				const document = await writer.create();
				await writer.openSession(document, encoder.encode("session"));
				const root = await writer.publishSummary([]);
				const initial = await writer.publishSnapshotRoot(undefined, undefined, root.digest);
				await writer.announceMembership(encoder.encode(JSON.stringify({ mode: "write" })));
				await writer.readProjected();
				const reference = writer.positionForSequence(1);
				assert.ok(reference);
				const staged = await writer.stageSnapshotRoot(initial, reference, root.digest);
				await assert.rejects(
					writer.submitEvent(
						encoder.encode(
							JSON.stringify({
								type: MessageType.Summarize,
								contents: JSON.stringify({ handle: bytesKey(staged) }),
							}),
						),
						reference,
					),
					/original session/,
				);
				assert.deepEqual(
					(await writer.latestSnapshot())?.id,
					replaceAt === "publication" ? reference : initial,
				);
				assert.equal(acknowledgments, 0);
				assert.equal(
					(await writer.readProjected()).operations.some(
						(operation) => operation.eventType === "summaryAck",
					),
					false,
				);
			} finally {
				writer.disconnect();
				await writer.reconnect();
				service.close();
			}
		});
	}

	for (const staged of [false, true]) {
		it(`requires SEA nomination before proposing a ${staged ? "staged" : "published"} snapshot`, async () => {
			const service = await createMemoryService({ environment: "node" });
			const publisher = new SeaSessionDriverClient(service.open, "clientSelected");
			const writer = new SeaSessionDriverClient(service.open, "seaSelected");
			try {
				const document = await publisher.create();
				await publisher.openSession(document, encoder.encode("publisher"));
				const root = await publisher.publishSummary([]);
				const initial = await publisher.publishSnapshotRoot(undefined, undefined, root.digest);
				await writer.openSession(document, encoder.encode("writer"));
				await writer.announceMembership(encoder.encode('{"mode":"write"}'));
				const reference = (await writer.readProjected()).cursor;
				assert.ok(reference);
				assert.equal(writer.canPublishSnapshot, false);
				const handle = staged
					? await writer.stageSnapshotRoot(initial, reference, root.digest)
					: initial;
				await assert.rejects(
					writer.submitEvent(
						encoder.encode(
							JSON.stringify({
								type: MessageType.Summarize,
								contents: { handle: bytesKey(handle) },
							}),
						),
						reference,
					),
					/nomination/u,
				);
				assert.deepEqual(
					(await publisher.readProjected()).operations.map((op) => op.eventType),
					["joined", "left"],
				);
			} finally {
				publisher.disconnect();
				writer.disconnect();
				await Promise.all([publisher.reconnect(), writer.reconnect()]);
				service.close();
			}
		});
	}

	it("unpublished summary proposals terminate membership without an acknowledgment", async () => {
		const service = await createMemoryService({ environment: "node" });
		const writer = new SeaSessionDriverClient(service.open, "clientSelected");
		try {
			const document = await writer.create();
			await writer.openSession(document, encoder.encode("session"));
			await writer.announceMembership(encoder.encode(JSON.stringify({ mode: "write" })));
			await assert.rejects(
				writer.submitEvent(
					encoder.encode(
						JSON.stringify({
							type: MessageType.Summarize,
							contents: JSON.stringify({ handle: "000000000000ffff" }),
						}),
					),
				),
				/published snapshot/,
			);
			await writer.openSession(document, encoder.encode("observer-session"));
			assert.deepEqual(
				(await writer.readProjected()).operations.map((operation) => operation.eventType),
				["joined", "left"],
			);
		} finally {
			writer.disconnect();
			await writer.reconnect();
			service.close();
		}
	});

	it("failed summary acknowledgment leaves only the accepted proposal before departure", async () => {
		const service = await createMemoryService({ environment: "node" });
		let acknowledgmentAttempts = 0;
		const writer = new SeaSessionDriverClient(async (...args) => {
			const session = await service.open(...args);
			return {
				...session,
				submit: async (...submissionArgs) => {
					if (JSON.parse(decoder.decode(submissionArgs[1])).seaFluid === "summaryAck") {
						acknowledgmentAttempts++;
						throw new Error("acknowledgment interrupted");
					}
					return session.submit(...submissionArgs);
				},
			};
		}, "clientSelected");
		try {
			const document = await writer.create();
			await writer.openSession(document, encoder.encode("session"));
			const root = await writer.publishSummary([]);
			const version = await writer.publishSnapshotRoot(undefined, undefined, root.digest);
			await writer.announceMembership(encoder.encode(JSON.stringify({ mode: "write" })));
			await assert.rejects(
				writer.submitEvent(
					encoder.encode(
						JSON.stringify({
							type: MessageType.Summarize,
							contents: JSON.stringify({ handle: Buffer.from(version).toString("hex") }),
						}),
					),
					version,
				),
				/acknowledgment interrupted/,
			);
			await writer.openSession(document, encoder.encode("observer-session"));
			assert.deepEqual(
				(await writer.readProjected()).operations.map((operation) => operation.eventType),
				["joined", "application", "left"],
			);
			assert.equal(acknowledgmentAttempts, 1);
		} finally {
			writer.disconnect();
			await writer.reconnect();
			service.close();
		}
	});

	it("neutral session driver hides initialization and preserves snapshot versions across reopen", async () => {
		const service = await createMemoryService({ environment: "node" });
		const writer = new SeaSessionDriverClient(service.open, "clientSelected");
		const observer = new SeaSessionDriverClient(service.open, "readOnly");
		try {
			const document = await writer.create();
			await writer.openSession(document, encoder.encode("writer-session"));
			const root = await writer.publishSummary([]);
			const initial = await writer.publishSnapshotRoot(undefined, undefined, root.digest);
			assert.deepEqual(writer.positionForSequence(0), initial);
			assert.deepEqual((await writer.readProjected()).operations, []);
			const position = await writer.submitEvent(
				encoder.encode(JSON.stringify({ clientSequenceNumber: 1 })),
				initial,
			);
			const history = await writer.readProjected();
			assert.equal(history.operations.length, 1);
			assert.equal(history.operations[0]?.sequenceNumber, 1n);
			assert.deepEqual(writer.positionForSequence(1), position);
			const version = await writer.publishSnapshotRoot(initial, position, root.digest);
			assert.deepEqual(version, position);
			await observer.openSession(document, encoder.encode("observer-session"));
			assert.deepEqual(observer.positionForSequence(0), initial);
			assert.deepEqual(observer.positionForSequence(1), position);
			assert.deepEqual((await observer.readProjected()).operations, []);
			await assert.rejects(
				observer.readProjected(initial),
				/precedes the loaded Fluid snapshot/u,
			);
			assert.deepEqual((await observer.snapshot(initial))?.id, initial);
			assert.deepEqual((await observer.latestSnapshot())?.id, version);
			assert.equal(await observer.snapshot(encodeU64(999n)), undefined);
			const firstSubscription = await observer.subscribeProjected();
			const secondSubscription = await observer.subscribeProjected();
			const suffix = await writer.submitEvent(
				encoder.encode(JSON.stringify({ clientSequenceNumber: 2 })),
				position,
			);
			assert.deepEqual((await firstSubscription.next()).position, suffix);
			await firstSubscription.cancel();
			assert.deepEqual((await secondSubscription.next()).position, suffix);
			await secondSubscription.cancel();
			const connection = new SeaDeltaConnection(
				"observer",
				{
					clientId: "observer",
					remoteClientId: "writer",
					cursor: position,
					lastPosition: initial,
					remoteClientSequenceNumber: 0,
					remoteSequenceNumbers: new Map(),
				},
				encoder.encode("observer-reopened"),
				document,
				observer,
				{
					details: { capabilities: { interactive: true } },
					permission: [],
					scopes: [],
					user: { id: "observer" },
					mode: "write",
				},
				"write",
				[],
			);
			try {
				await connection.open();
			} finally {
				connection.dispose();
			}
		} finally {
			writer.disconnect();
			observer.disconnect();
			await Promise.all([writer.reconnect(), observer.reconnect()]);
			service.close();
		}
	});

	it("restores projection and membership at the summary cut without reading its prefix", async () => {
		const service = await createMemoryService({ environment: "node" });
		const writer = new SeaSessionDriverClient(service.open, "clientSelected");
		let floor: bigint | undefined;
		const reads: [bigint, bigint | undefined][] = [];
		const observer = new SeaSessionDriverClient(async (document, options) => {
			const session = await service.open(document, options);
			return {
				...session,
				read: (after, stopAfter) => {
					assert.ok(
						floor !== undefined && after !== undefined && after >= floor,
						"must not request history before the snapshot",
					);
					reads.push([after, stopAfter]);
					return session.read(after, stopAfter);
				},
			};
		}, "readOnly");
		try {
			const document = await writer.create();
			await writer.openSession(document, encoder.encode("writer"));
			const root = await writer.publishSummary([]);
			const initial = await writer.publishSnapshotRoot(undefined, undefined, root.digest);
			await writer.announceMembership(encoder.encode(JSON.stringify({ mode: "read" })));
			const position = await writer.submitEvent(encoder.encode("{}"), initial);
			await writer.readProjected();
			const atSequence = 2n;
			const later = await writer.submitEvent(encoder.encode("{}"), position);
			await writer.readProjected();
			await writer.publishSnapshotRoot(initial, position, root.digest);
			floor = new DataView(
				position.buffer,
				position.byteOffset,
				position.byteLength,
			).getBigUint64(0);
			writer.disconnect();
			await writer.reconnect();
			await observer.openSession(document, encoder.encode("reader"));
			const history = await observer.readProjected();
			assert.deepEqual(
				history.operations.map((op) => op.sequenceNumber),
				[atSequence + 1n, atSequence + 2n],
			);
			assert.deepEqual(history.operations[0]?.position, later);
			assert.equal(history.operations[1]?.eventType, "left");
			assert.equal(history.operations[1]?.membershipMode, "read");
			assert.deepEqual(observer.positionForSequence(Number(atSequence)), position);
			const storage = new SeaDeltaStorage(observer);
			const before = reads.length;
			assert.deepEqual(await storage.fetchMessages(1, 3).read(), { done: true });
			assert.deepEqual(await storage.fetchMessages(4, 4).read(), { done: true });
			assert.equal(reads.length, before);
			const message = await storage.fetchMessages(4, 5).read();
			assert.ok(!message.done);
			assert.deepEqual(
				message.value.map((op) => op.sequenceNumber),
				[4],
			);
			const end = history.operations[1]?.position;
			assert.ok(end !== undefined);
			assert.deepEqual(reads.slice(before), [
				[Buffer.from(later).readBigUInt64BE(), Buffer.from(end).readBigUInt64BE()],
			]);
			const overlap = await storage.fetchMessages(1, 4).read();
			assert.ok(!overlap.done);
			assert.deepEqual(
				overlap.value.map((op) => op.sequenceNumber),
				[3],
			);
			assert.deepEqual(reads.at(-1), [floor, Buffer.from(later).readBigUInt64BE()]);
			observer.disconnect();
			await observer.reconnect();
			await observer.openSession(document, encoder.encode("replacement"), history.cursor);
			assert.deepEqual(
				(await observer.readProjected(position)).operations,
				history.operations,
			);
			await writer.openSession(document, encoder.encode("later-writer"));
			const gap = await writer.submitEvent(encoder.encode("{}"), end);
			const target = await writer.submitEvent(encoder.encode("{}"), gap);
			await writer.submitEvent(encoder.encode("{}"), target);
			const future = await storage.fetchMessages(6, 7).read();
			assert.ok(!future.done);
			assert.deepEqual(
				future.value.map((op) => op.sequenceNumber),
				[6],
			);
			assert.deepEqual(reads.at(-1), [Buffer.from(end).readBigUInt64BE(), undefined]);
			assert.deepEqual(observer.positionForSequence(5), gap);
			assert.deepEqual(observer.positionForSequence(6), target);
			assert.equal(observer.positionForSequence(7), undefined);
		} finally {
			writer.disconnect();
			observer.disconnect();
			await Promise.all([writer.reconnect(), observer.reconnect()]);
			service.close();
		}
	});

	it("keeps historical mappings while a cold reader starts at the snapshot's own floor", async () => {
		const service = await createMemoryService({ environment: "node" });
		const writer = new SeaSessionDriverClient(service.open, "clientSelected");
		const reader = new SeaSessionDriverClient(service.open, "readOnly");
		try {
			const document = await writer.create();
			await writer.openSession(document, encoder.encode("writer"));
			const root = await writer.publishSummary([]);
			const initial = await writer.publishSnapshotRoot(undefined, undefined, root.digest);
			const earlier = await writer.submitEvent(encoder.encode("{}"), initial);
			const floor = await writer.submitEvent(encoder.encode("{}"), earlier);
			const cut = await writer.submitEvent(encoder.encode("{}"), floor);
			const suffix = await writer.submitEvent(encoder.encode("{}"), cut);
			await writer.readProjected();
			await writer.publishSnapshotRoot(initial, cut, root.digest);
			assert.deepEqual(writer.positionForSequence(0), initial);
			assert.deepEqual(writer.positionForSequence(1), earlier);
			await reader.openSession(document, encoder.encode("reader"));
			assert.equal(reader.positionForSequence(1), undefined);
			assert.deepEqual(reader.positionForSequence(2), floor);
			assert.deepEqual(reader.positionForSequence(3), cut);
			assert.deepEqual(reader.positionForSequence(4), suffix);
			const history = await reader.readProjected();
			assert.deepEqual(
				history.operations.map((op) => [op.sequenceNumber, op.minimumSequenceNumber]),
				[[4n, 3n]],
			);
		} finally {
			writer.disconnect();
			reader.disconnect();
			await Promise.all([writer.reconnect(), reader.reconnect()]);
			service.close();
		}
	});

	for (const method of ["read", "subscribe"] as const) {
		it(`projects skipped history before a ${method} cursor and preserves it on reload`, async () => {
			const service = await createMemoryService({ environment: "node" });
			const writer = new SeaSessionDriverClient(service.open, "clientSelected");
			const reader = new SeaSessionDriverClient(service.open, "readOnly");
			try {
				const document = await writer.create();
				await writer.openSession(document, encoder.encode("writer"));
				const root = await writer.publishSummary([]);
				const initial = await writer.publishSnapshotRoot(undefined, undefined, root.digest);
				const first = await writer.submitEvent(encoder.encode("{}"), initial);
				const second = await writer.submitEvent(encoder.encode("{}"), initial);
				if (method === "read") {
					const page = await writer.readProjected(first);
					assert.deepEqual(
						page.operations.map((op) => op.sequenceNumber),
						[2n],
					);
				} else {
					const subscription = await writer.subscribeProjected(first);
					assert.equal((await subscription.next()).sequenceNumber, 2n);
					await subscription.cancel();
				}
				await writer.readProjected();
				await writer.publishSnapshotRoot(initial, second, root.digest);
				await reader.openSession(document, encoder.encode("reader"));
				assert.deepEqual(reader.positionForSequence(1), first);
				assert.deepEqual(reader.positionForSequence(2), second);
			} finally {
				writer.disconnect();
				reader.disconnect();
				await Promise.all([writer.reconnect(), reader.reconnect()]);
				service.close();
			}
		});
	}

	it("rejects missing and unsupported projection checkpoint formats", async () => {
		for (const version of [undefined, 99]) {
			const service = await createMemoryService({ environment: "node" });
			const raw = await service.open(undefined, {});
			const reader = new SeaSessionDriverClient(service.open, "readOnly");
			try {
				const metadata = await raw.putBlob(encoder.encode(JSON.stringify({ version })));
				const root = await raw.putNode(
					version === undefined ? [] : [metadata, await raw.putNode([])],
				);
				const position = await raw.submit(undefined, encoder.encode("{}"));
				const coordination = await raw.coordinateSnapshots("clientSelected");
				await coordination.next();
				await raw.publishSnapshot(undefined, undefined, position, root);
				await assert.rejects(
					reader.openSession(raw.document, encoder.encode("reader")),
					/invalid Fluid projection wrapper|Unsupported or invalid Fluid projection checkpoint/u,
				);
				coordination.cancel();
			} finally {
				reader.disconnect();
				await reader.reconnect();
				await raw.close();
				service.close();
			}
		}
	});

	for (const failure of [
		"subscription",
		"subscription and cleanup",
		"signal loss",
		"signal EOF",
		"signal EOF before projected rejection",
		"signal EOF and blocked reader",
		"signal EOF and coordination failure",
		"signal live EOF and coordination failure",
		"subscription open and coordination failure",
		"signal registration and coordination failure",
		"signal open and coordination failure",
		"live coordination",
		"paused coordination",
		"restart coordination",
		"standalone coordination",
	]) {
		it(`keeps a late ${failure} failure scoped to the original connection`, async () => {
			const service = await createMemoryService({ environment: "node" });
			let interrupt!: () => void;
			const competing = failure.endsWith("coordination failure");
			const stopped = new Promise<undefined>((resolve, reject) => {
				interrupt = () =>
					competing ? reject(new Error("permanent coordination failure")) : resolve(undefined);
			});
			let interruptOnce = competing || failure.endsWith("coordination");
			const notifications: string[] = [];
			const adapter = new SeaSessionDriverClient(async (...args) => {
				const session = await service.open(...args);
				if (!interruptOnce) return session;
				return {
					...session,
					coordinateSnapshots: async (mode) => {
						interruptOnce = false;
						const stream = await session.coordinateSnapshots(mode);
						let initial = true;
						return {
							cancel: () => stream.cancel(),
							next: () => {
								if (!initial) return stopped;
								initial = false;
								return stream.next();
							},
						};
					},
				};
			}, "clientSelected");
			const id = bytesKey(await adapter.create());
			const paused = failure === "paused coordination";
			let buffered!: () => void;
			const full = new Promise<void>((resolve) => {
				buffered = resolve;
			});
			if (paused) {
				const subscribe = adapter.subscribeProjected.bind(adapter);
				adapter.subscribeProjected = async () => {
					adapter.subscribeProjected = subscribe;
					return subscribe();
				};
			}
			const owner = new SeaDocumentService(
				{
					type: "fluid",
					id,
					url: `fluid://localhost/minimal/${id}`,
					tokens: {},
					endpoints: {},
				},
				async () => adapter,
				{
					onSynchronizationError: () => notifications.push("error"),
					...(paused ? { subscriptionBatchMaxOperations: 1, onSynchronized: buffered } : {}),
				},
			);
			if (failure === "subscription and cleanup") {
				const open = adapter.openSignals.bind(adapter);
				adapter.openSignals = async (member) => {
					const signals = await open(member);
					return {
						...signals,
						close: async () => {
							await signals.close();
							throw new Error("permanent close failure");
						},
					};
				};
			}
			if (failure.startsWith("subscription") && !competing) {
				adapter.subscribeProjected = async () => ({
					next: async () => {
						if (failure === "subscription and cleanup") {
							await Promise.resolve();
							throw Object.assign(new Error("offline"), { kind: "Unavailable" });
						}
						throw new Error("subscription failed before handoff");
					},
					cancel: () => {
						if (failure === "subscription and cleanup")
							throw Object.assign(new Error("cancel failed"), { kind: "Closed" });
					},
				});
			}
			if (failure === "signal EOF before projected rejection") {
				adapter.subscribeProjected = async () => ({
					next: async () => {
						throw new Error("projected failure after EOF");
					},
					cancel: () => {},
				});
			}
			if (failure === "signal EOF and blocked reader") {
				adapter.subscribeProjected = async () => ({
					next: async () => new Promise<never>(() => {}),
					cancel: async () => {
						throw new Error("cancel did not wake reader");
					},
				});
			}
			const late = failure.endsWith("open and coordination failure");
			let blocked = late || failure === "signal registration and coordination failure";
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			if (late && failure.startsWith("subscription")) {
				const subscribe = adapter.subscribeProjected.bind(adapter);
				adapter.subscribeProjected = async (...args) => {
					const reader = await subscribe(...args);
					if (!blocked) return reader;
					blocked = false;
					interrupt();
					await gate;
					return {
						...reader,
						cancel: async () => {
							await reader.cancel();
							notifications.push("late close");
						},
					};
				};
			}
			let endRelay!: () => void;
			const relayEOF = new Promise<undefined>((resolve) => {
				endRelay = () => resolve(undefined);
			});
			if (failure.startsWith("signal")) {
				const open = adapter.openSignals.bind(adapter);
				adapter.openSignals = async (member) => {
					const signals = await open(member);
					if (late) {
						if (!blocked) return signals;
						blocked = false;
						interrupt();
						await gate;
						return {
							...signals,
							close: async () => {
								await signals.close();
								notifications.push("late close");
							},
						};
					}
					let initial = true;
					if (blocked) {
						let wake!: () => void;
						const closed = new Promise<void>((resolve) => {
							wake = resolve;
						});
						return {
							...signals,
							next: async () => {
								interrupt();
								await closed;
								return undefined;
							},
							close: async () => {
								await signals.close();
								blocked = false;
								wake();
							},
						};
					}
					return {
						...signals,
						next: () => {
							if (failure === "signal registration and coordination failure")
								return signals.next();
							if (initial) {
								initial = false;
								return signals.next();
							}
							if (failure.startsWith("signal live")) return relayEOF;
							if (competing) interrupt();
							if (failure.startsWith("signal EOF")) return Promise.resolve(undefined);
							return Promise.reject(Object.assign(new Error("offline"), { kind: "Closed" }));
						},
					};
				};
			}
			const writer = {
				details: { capabilities: { interactive: true } },
				permission: [],
				scopes: [],
				user: { id: "writer" },
				mode: "write" as const,
			};
			let notify!: () => void;
			const synchronizationError = new Promise<void>((resolve) => {
				notify = resolve;
			});
			const standalone = failure === "standalone coordination";
			if (failure.startsWith("subscription") || failure.startsWith("signal")) {
				try {
					for (let attempt = 0; attempt < (competing ? 1 : 2); attempt++) {
						if (blocked) {
							await assert.rejects(
								owner.connectToDeltaStream(writer),
								/permanent coordination failure/u,
							);
							assert.equal(blocked, false);
							const replacement = await owner.connectToDeltaStream(writer);
							if (late) {
								release();
								await setImmediate();
								assert.deepEqual(notifications, ["late close"]);
								assert.equal(replacement.disposed, false);
							}
							replacement.dispose();
							continue;
						}
						if (competing) {
							const check = (error: unknown): boolean => {
								assert.ok(error instanceof AggregateError);
								assert.equal("canRetry" in error, false);
								assert.deepEqual(
									error.errors.map((cause: Error) => cause.message),
									["signal connection ended", "permanent coordination failure"],
								);
								return true;
							};
							if (failure.startsWith("signal live")) {
								const live = await owner.connectToDeltaStream(writer);
								const disconnected = new Promise<unknown>((resolve) =>
									live.once("disconnect", resolve),
								);
								interrupt();
								endRelay();
								check(await disconnected);
							} else {
								await assert.rejects(owner.connectToDeltaStream(writer), check);
							}
							continue;
						}
						if (failure === "signal EOF and blocked reader") {
							await assert.rejects(
								owner.connectToDeltaStream(writer),
								/setup and close failed/u,
							);
							continue;
						}
						if (failure === "subscription and cleanup") {
							await assert.rejects(owner.connectToDeltaStream(writer), (error: unknown) => {
								assert.ok(error instanceof AggregateError);
								assert.equal("canRetry" in error, false);
								const [delivery, cleanup] = error.errors;
								assert.ok(
									delivery instanceof Error && delivery.message === "SEA delivery lost",
								);
								assert.ok(cleanup instanceof AggregateError);
								assert.deepEqual(
									cleanup.errors.map((cause: Error) => cause.message),
									["SEA connection close lost", "permanent close failure"],
								);
								return true;
							});
							continue;
						}
						await assert.rejects(
							owner.connectToDeltaStream(writer),
							failure === "subscription"
								? /subscription failed before handoff/u
								: { canRetry: true },
						);
						assert.equal(adapter.sessionId, undefined);
					}
				} finally {
					owner.dispose();
					await adapter.reconnect();
					service.close();
				}
				return;
			}
			const connection = standalone
				? new SeaDeltaConnection(
						"writer",
						{
							clientId: "writer",
							remoteClientId: "remote",
							cursor: undefined,
							lastPosition: undefined,
							remoteClientSequenceNumber: 0,
							remoteSequenceNumbers: new Map(),
						},
						encoder.encode("writer"),
						Buffer.from(id, "hex"),
						adapter,
						writer,
						"write",
						[],
						notify,
					)
				: await owner.connectToDeltaStream(writer);
			try {
				if (standalone) await connection.open();
				const lost = standalone
					? synchronizationError
					: new Promise<void>((resolve) =>
							connection.once("disconnect", () => {
								notifications.push("disconnect");
								resolve();
							}),
						);
				if (paused) await full;
				if (paused) {
					const peer = new SeaSessionDriverClient(service.open, "clientSelected");
					try {
						await peer.openSession(Buffer.from(id, "hex"), encoder.encode("peer"));
						await peer.submitEvent(
							encoder.encode('{"type":"op","contents":"offline"}'),
							(await peer.readProjected()).cursor,
						);
					} finally {
						peer.disconnect();
						await peer.reconnect();
					}
					assert.ok(
						(await connection.synchronize()).some((message) => message.contents === "offline"),
					);
				}
				const restarting =
					failure === "restart coordination" ? connection.restartSubscription() : undefined;
				interrupt();
				if (restarting !== undefined) await assert.rejects(restarting, { canRetry: true });
				await lost;
				if (!standalone) assert.deepEqual(notifications, ["error", "disconnect"]);
				await connection.reconnect();
				if (paused)
					assert.equal(
						connection.initialMessages.filter((message) => message.contents === "offline")
							.length,
						1,
					);
				await connection.recoverPending();
				const received = new Promise<void>((resolve) =>
					connection.on("op", (_, messages) => {
						if (messages.some((message) => message.type === "op")) resolve();
					}),
				);
				connection.submit([
					{
						clientSequenceNumber: 1,
						referenceSequenceNumber: connection.checkpointSequenceNumber,
						type: "op",
						contents: {},
					},
				]);
				await connection.waitForIdle();
				await received;
			} finally {
				connection.dispose();
				owner.dispose();
				await adapter.reconnect();
				service.close();
			}
		});
	}

	it("detaches a throwing reader once and still closes the session", async () => {
		const service = await createMemoryService({ environment: "node" });
		let cancels = 0;
		let closes = 0;
		let inject = false;
		const adapter = new SeaSessionDriverClient(async (...args) => {
			const session = await service.open(...args);
			return {
				...session,
				read: (...readArgs) => {
					const reader = session.read(...readArgs);
					return {
						...reader,
						cancel: () => {
							reader.cancel();
							if (inject) {
								cancels++;
								throw new Error("reader cancellation failed");
							}
						},
					};
				},
				close: async () => {
					if (inject) closes++;
					await session.close();
				},
			};
		}, "clientSelected");
		const id = bytesKey(await adapter.create());
		const owner = new SeaDocumentService(
			{ type: "fluid", id, url: `fluid://localhost/minimal/${id}`, tokens: {}, endpoints: {} },
			async () => adapter,
			{},
		);
		try {
			const connection = await owner.connectToDeltaStream({
				details: { capabilities: { interactive: true } },
				permission: [],
				scopes: [],
				user: { id: "writer" },
				mode: "write",
			});
			inject = true;
			connection.disconnect();
			await assert.rejects(connection.reconnect(), /reader cancellation failed/u);
			await adapter.reconnect();
			assert.equal(cancels, 1);
			assert.equal(closes, 1);
		} finally {
			inject = false;
			owner.dispose();
			await adapter.reconnect();
			service.close();
		}
	});

	it("includes operations arriving before the loader attaches its listener exactly once", async () => {
		const service = await createMemoryService({ environment: "node" });
		const adapter = new SeaSessionDriverClient(service.open, "clientSelected");
		// Without membership announcements the subscription is the only source of replay.
		Object.defineProperty(adapter, "announceMembership", { value: undefined });
		const id = bytesKey(await adapter.create());
		const owner = new SeaDocumentService(
			{ type: "fluid", id, url: `fluid://localhost/minimal/${id}`, tokens: {}, endpoints: {} },
			async () => adapter,
			{ subscriptionBatchMaxOperations: 2 },
		);
		let cancel!: () => void;
		const end = new Promise<void>((resolve) => {
			cancel = resolve;
		});
		let retry = false;
		adapter.subscribeProjected = async (after) => {
			let sequence = after?.[7] ?? 0;
			return {
				next: async () => {
					const number = ++sequence;
					if (number === 2 && !retry)
						throw Object.assign(new Error("offline"), { kind: "Unavailable" });
					if (number > 3) {
						await end;
						throw new Error("cancelled");
					}
					return {
						position: new Uint8Array(8).fill(number, 7),
						sequenceNumber: BigInt(number + 1),
						session: encoder.encode("other"),
						localSequenceNumber: BigInt(number),
						eventType: "application",
						payload: encoder.encode(JSON.stringify({ type: "op", contents: number })),
					};
				},
				cancel: () => {
					if (retry) cancel();
				},
			};
		};
		try {
			const connect = async () =>
				owner.connectToDeltaStream({
					details: { capabilities: { interactive: true } },
					permission: [],
					scopes: [],
					user: { id: "writer" },
					mode: "write",
				});
			await assert.rejects(connect(), { canRetry: true });
			retry = true;
			const connection = await connect();
			assert.ok(connection.initialMessages.some((message) => message.contents === 1));
			const received = new Promise<unknown[]>((resolve) =>
				connection.on("op", (_, messages) =>
					resolve(messages.map((message) => message.contents)),
				),
			);
			assert.deepEqual(await received, [3]);
			assert.deepEqual(
				connection.initialMessages
					.filter((message) => message.type === "op")
					.map((message) => message.contents),
				[1, 2],
			);
		} finally {
			owner.dispose();
			await adapter.reconnect();
			service.close();
		}
	});

	it("subscription restart preserves membership, signals, and ordered delivery", async () => {
		const service = await createMemoryService({ environment: "node" });
		let sessionOpens = 0;
		const adapter = new SeaSessionDriverClient(async (...args) => {
			sessionOpens++;
			return service.open(...args);
		}, "readOnly");
		const document = await adapter.create();
		const connection = new SeaDeltaConnection(
			"writer",
			{
				clientId: "writer",
				remoteClientId: "remote",
				cursor: undefined,
				lastPosition: undefined,
				remoteClientSequenceNumber: 0,
				remoteSequenceNumbers: new Map(),
			},
			encoder.encode("writer"),
			document,
			adapter,
			{
				details: { capabilities: { interactive: true } },
				permission: [],
				scopes: [],
				user: { id: "writer" },
				mode: "write",
			},
			"write",
			[],
		);
		const received: number[] = [];
		const signals: unknown[] = [];
		connection.on("op", (_document, messages) => {
			for (const message of messages) {
				if (message.type === "op") received.push(message.clientSequenceNumber);
			}
		});
		connection.on("signal", (signal) => {
			for (const message of Array.isArray(signal) ? signal : [signal]) {
				signals.push(message.content);
			}
		});
		try {
			await connection.open();
			const initialOpens = sessionOpens;
			const allocatedClientId = connection.clientId;
			connection.submit([
				{
					clientSequenceNumber: 1,
					referenceSequenceNumber: connection.checkpointSequenceNumber,
					type: "op",
					contents: "before restart",
				},
			]);
			await connection.waitForIdle();
			await setImmediate();
			assert.deepEqual(received, [1]);
			const checkpoint = connection.checkpointSequenceNumber;
			assert.equal(await connection.restartSubscription(), true);
			assert.equal(connection.clientId, allocatedClientId);
			assert.equal(sessionOpens, initialOpens);
			assert.equal(connection.checkpointSequenceNumber, checkpoint);
			assert.deepEqual(signals, []);
			connection.submit([
				{
					clientSequenceNumber: 2,
					referenceSequenceNumber: checkpoint,
					type: "op",
					contents: "after restart",
				},
			]);
			connection.submitSignal("after restart");
			await connection.waitForIdle();
			await setImmediate();
			assert.deepEqual(received, [1, 2]);
			assert.deepEqual(signals, ["after restart"]);
		} finally {
			connection.dispose();
			adapter.disconnect();
			await adapter.reconnect();
			service.close();
		}
	});

	it("detaches event delivery before delayed signal close during post-commit reconnect", async () => {
		const service = await createMemoryService({ environment: "node" });
		let holdSignalClose = false;
		let releaseSignalClose = (): void => {};
		const signalClose = new Promise<void>((resolve) => {
			releaseSignalClose = resolve;
		});
		const adapter = new SeaSessionDriverClient(async (...args) => {
			const session = await service.open(...args);
			return {
				...session,
				openSignals: async (member) => {
					const signals = await session.openSignals(member);
					return {
						...signals,
						close: async () => {
							if (holdSignalClose) await signalClose;
							await signals.close();
						},
					};
				},
			};
		}, "readOnly");
		const document = await adapter.create();
		const errors: unknown[] = [];
		const connection = new SeaDeltaConnection(
			"writer",
			{
				clientId: "writer",
				remoteClientId: "remote",
				cursor: undefined,
				lastPosition: undefined,
				remoteClientSequenceNumber: 0,
				remoteSequenceNumbers: new Map(),
			},
			encoder.encode("writer"),
			document,
			adapter,
			{
				details: { capabilities: { interactive: true } },
				permission: [],
				scopes: [],
				user: { id: "writer" },
				mode: "write",
			},
			"write",
			[],
			(error) => {
				errors.push(error);
			},
		);
		const received: number[] = [];
		connection.on("op", (_document, messages) => {
			for (const message of messages)
				if (message.type === "op") received.push(message.clientSequenceNumber);
		});
		let reopening: Promise<void> | undefined;
		try {
			await connection.open();
			connection.submit([
				{
					clientSequenceNumber: 1,
					referenceSequenceNumber: connection.checkpointSequenceNumber,
					type: "op",
					contents: "before disconnect",
				},
			]);
			await connection.waitForIdle();
			await setImmediate();
			assert.deepEqual(received, [1]);
			holdSignalClose = true;
			connection.disconnect();
			await setImmediate();
			assert.deepEqual(
				errors,
				[],
				"intentional stream cancellation must not report synchronization failure",
			);
			let reopened = false;
			reopening = connection.reconnect().then(() => {
				reopened = true;
			});
			const submitDuringReconnect = (): void =>
				connection.submit([
					{
						clientSequenceNumber: 2,
						referenceSequenceNumber: connection.checkpointSequenceNumber,
						type: "op",
						contents: "during reconnect",
					},
				]);
			assert.throws(submitDuringReconnect, /before membership is established/u);
			await setImmediate();
			assert.throws(submitDuringReconnect, /before membership is established/u);
			assert.equal(connection.pending.size, 0);
			assert.deepEqual(
				errors,
				[],
				"intentional stream cancellation must not report synchronization failure",
			);
			assert.equal(reopened, false, "reconnect must drain the previous signal close");
			const subscribe = adapter.subscribeProjected.bind(adapter);
			let admitted = false;
			adapter.subscribeProjected = async (...args) => {
				adapter.subscribeProjected = subscribe;
				const reader = await subscribe(...args);
				// Probe the handoff from the first registration to the next queued open.
				let remaining = 32;
				const probe = (): void => {
					try {
						submitDuringReconnect();
						admitted = true;
					} catch (error) {
						assert.match(String(error), /before membership is established/u);
						if (--remaining > 0) queueMicrotask(probe);
					}
				};
				queueMicrotask(probe);
				return reader;
			};
			const replacement = connection.reconnect();
			releaseSignalClose();
			await Promise.all([reopening, replacement]);
			assert.equal(admitted, false);
			assert.equal(
				(await connection.synchronize()).filter((message) => message.type === "op").length,
				0,
			);
			connection.submit([
				{
					clientSequenceNumber: 2,
					referenceSequenceNumber: connection.checkpointSequenceNumber,
					type: "op",
					contents: "after reconnect",
				},
			]);
			await connection.waitForIdle();
			await setImmediate();
			assert.deepEqual(received, [1, 2]);
			assert.deepEqual(errors, []);
		} finally {
			releaseSignalClose();
			await reopening;
			connection.dispose();
			adapter.disconnect();
			await adapter.reconnect();
			service.close();
		}
	});

	it("pong waits for a service response and ignores failed or disposed measurements", async () => {
		const service = await createMemoryService({ environment: "node" });
		const adapter = new SeaSessionDriverClient(service.open, "readOnly");
		const document = await adapter.create();
		const connection = new SeaDeltaConnection(
			"writer",
			{
				clientId: "writer",
				remoteClientId: "remote",
				cursor: undefined,
				lastPosition: undefined,
				remoteClientSequenceNumber: 0,
				remoteSequenceNumbers: new Map(),
			},
			encoder.encode("writer"),
			document,
			adapter,
			{
				details: { capabilities: { interactive: true } },
				permission: [],
				scopes: [],
				user: { id: "writer" },
				mode: "write",
			},
			"write",
			[],
		);
		const responses: { resolve: () => void; reject: (error: Error) => void }[] = [];
		adapter.latestSnapshot = () =>
			new Promise((resolve, reject) => {
				responses.push({ resolve: () => resolve(undefined), reject });
			});
		try {
			await connection.open();
			const clock = useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				assert.equal(responses.length, 0);
				const latencies: number[] = [];
				connection.on("pong", (latency) => latencies.push(latency));
				let onceCalls = 0;
				connection.once("pong", () => {
					onceCalls++;
				});
				assert.equal(responses.length, 1);
				assert.deepEqual(latencies, []);
				responses[0]?.resolve();
				await setImmediate();
				assert.equal(latencies.length, 1);
				assert.ok(Number.isFinite(latencies[0]) && (latencies[0] ?? -1) >= 0);
				assert.equal(onceCalls, 1);
				clock.tick(60_000);
				assert.equal(responses.length, 2);
				responses[1]?.reject(new Error("probe failed"));
				await setImmediate();
				assert.equal(latencies.length, 1);
				clock.tick(60_000);
				assert.equal(responses.length, 3);
				connection.dispose();
				responses[2]?.resolve();
				await setImmediate();
				clock.tick(60_000);
				assert.equal(responses.length, 3);
				assert.equal(latencies.length, 1);
			} finally {
				clock.restore();
			}
		} finally {
			connection.dispose();
			for (const response of responses) response.resolve();
			adapter.disconnect();
			await adapter.reconnect();
			service.close();
		}
	});

	for (const failure of [
		"replacement",
		"late receipt",
		"lost echo receipt",
		"renomination",
		"invalid proposal",
		"invalid proposal with signal",
		"invalid proposal without listeners",
	]) {
		it(`scopes queued submissions and failures to the original session: ${failure}`, async () => {
			const service = await createMemoryService({ environment: "node" });
			let duringOpen: (() => void) | undefined;
			let rejectSend: ((error: Error) => void) | undefined;
			const adapter = new SeaSessionDriverClient(
				async (...args) => {
					const session = await service.open(...args);
					const close = session.close.bind(session);
					session.close = async () => {
						rejectSend?.(Object.assign(new Error("signal send closed"), { canRetry: true }));
						await close();
					};
					const getSnapshot = session.getSnapshot.bind(session);
					session.getSnapshot = async (reference) => {
						duringOpen?.();
						return getSnapshot(reference);
					};
					return session;
				},
				failure === "renomination" ? "seaSelected" : "clientSelected",
			);
			if (failure === "invalid proposal with signal") {
				const open = adapter.openSignals.bind(adapter);
				adapter.openSignals = async (member) => ({
					...(await open(member)),
					send: () =>
						new Promise<void>((_, reject) => {
							rejectSend = reject;
						}),
				});
			}
			if (failure === "replacement") {
				// Keep delivery from observing retirement before the old receipt arrives.
				Object.defineProperty(adapter, "openSignals", { value: undefined });
				adapter.subscribeProjected = async () => {
					let cancel!: () => void;
					const blocked = new Promise<never>((_, fail) => {
						cancel = () => fail(new Error("cancelled"));
					});
					return { next: async () => blocked, cancel };
				};
			}
			const document = await adapter.create();
			const id = bytesKey(document);
			const owner = new SeaDocumentService(
				{
					type: "fluid",
					id,
					url: `fluid://localhost/minimal/${id}`,
					tokens: {},
					endpoints: {},
				},
				async () => adapter,
				{},
			);
			const connection = await owner.connectToDeltaStream({
				details: { capabilities: { interactive: true } },
				permission: [],
				scopes: [],
				user: { id: "writer" },
				mode: "write",
			});
			let disconnects = 0;
			let reason: unknown;
			const listenerFree = failure.endsWith("without listeners");
			if (!listenerFree)
				connection.on("disconnect", (error) => {
					disconnects++;
					reason = error;
				});
			const echo = new Promise<void>(
				(resolve) =>
					!listenerFree &&
					connection.on("op", (_, messages) => {
						if (messages.some((message) => message.type === "op")) resolve();
					}),
			);
			let reject!: (reason: Error) => void;
			const receipt = new Promise<Uint8Array>((_, fail) => {
				reject = fail;
			});
			const submit = adapter.submitEvent.bind(adapter);
			let attempts = 0;
			adapter.submitEvent = async (...args) => {
				attempts++;
				if (failure === "replacement") {
					const previous = adapter.sessionId;
					const other = await adapter.create();
					await adapter.openSession(other, encoder.encode("replacement"));
					assert.deepEqual(adapter.sessionId, previous);
					return encodeU64(1n);
				}
				if (failure === "late receipt") return receipt;
				if (failure === "renomination") {
					assert.ok(adapter.canPublishSnapshot);
					const peer = new SeaSessionDriverClient(service.open, "clientSelected");
					try {
						await peer.openSession(document, encoder.encode("peer"));
						await setImmediate();
						assert.equal(adapter.canPublishSnapshot, false);
					} finally {
						peer.disconnect();
						await peer.reconnect();
					}
					await setImmediate();
					assert.ok(adapter.canPublishSnapshot);
					return encodeU64(1n);
				}
				const result = await submit(...args);
				if (attempts === 1) {
					await echo;
					throw new Error("receipt lost");
				}
				return result;
			};
			const message = (clientSequenceNumber: number, type = "op") => ({
				clientSequenceNumber,
				referenceSequenceNumber: connection.checkpointSequenceNumber,
				type,
				contents: {},
			});
			try {
				if (failure.startsWith("invalid proposal")) {
					const original = adapter.sessionId;
					if (failure.endsWith("signal")) {
						connection.once("disconnect", () => {
							throw new Error("listener failed");
						});
						connection.submitSignal("pending");
					}
					connection.submit([message(1, MessageType.Summarize)]);
					await setImmediate();
					if (listenerFree) {
						await assert.rejects(connection.waitForIdle(), /requires a snapshot handle/u);
					} else {
						assert.equal(disconnects, 1);
						assert.ok(reason instanceof Error && !("canRetry" in reason));
						assert.ok(
							(reason instanceof AggregateError ? reason.errors : [reason]).some(
								(cause: Error) => cause.message.includes("requires a snapshot handle"),
							),
						);
					}
					if (failure.endsWith("signal")) {
						await assert.rejects(connection.waitForIdle(), (error: unknown) => {
							assert.ok(error instanceof AggregateError);
							assert.match(error.errors[0].message, /requires a snapshot handle/u);
							assert.equal(error.errors[1].message, "listener failed");
							return true;
						});
					}
					if (listenerFree || failure.endsWith("signal")) {
						await connection.reconnect();
						assert.equal((await connection.recoverPending()).get(1)?.kind, "notCommitted");
						await connection.resubmitPending(() => [message(1)]);
						assert.equal(connection.pending.size, 0);
						return;
					}
					const other = await adapter.create();
					duringOpen = () => connection.dispose();
					await adapter.openSession(other, encoder.encode("replacement"));
					assert.ok(connection.disposed);
					assert.deepEqual(adapter.sessionId, original);
					return;
				}
				if (failure === "lost echo receipt") {
					connection.once("disconnect", () => {
						throw new Error("listener failed");
					});
				}
				connection.submit(
					failure === "lost echo receipt"
						? [message(1)]
						: [message(1), message(2, MessageType.Summarize)],
				);
				if (failure === "renomination") {
					assert.doesNotThrow(() => JSON.stringify([...connection.pending]));
					await assert.rejects(connection.waitForIdle(), /original nomination/u);
					assert.equal(attempts, 1);
					return;
				}
				await setImmediate();
				assert.equal(attempts, 1);
				if (failure === "late receipt") {
					const old = connection.waitForIdle();
					connection.disconnect();
					await connection.reconnect();
					reject(new Error("old failure"));
					await assert.rejects(old, /old failure/u);
					await connection.waitForIdle();
					assert.equal(disconnects, 1);
					assert.equal((await connection.recoverPending()).get(2)?.kind, "notCommitted");
				} else if (failure === "replacement") {
					await assert.rejects(connection.waitForIdle(), /original session/u);
					assert.ok(adapter.sessionId);
					assert.equal(disconnects, 1);
				} else {
					await assert.rejects(connection.waitForIdle(), (error: unknown) => {
						assert.ok(error instanceof AggregateError);
						assert.deepEqual(
							error.errors.map((cause: Error) => cause.message),
							["receipt lost", "listener failed"],
						);
						return true;
					});
					assert.equal(disconnects, 1);
					await connection.reconnect();
					assert.equal((await connection.recoverPending()).size, 0);
					connection.submit([message(2)]);
					await connection.waitForIdle();
					assert.equal(attempts, 2);
				}
			} finally {
				owner.dispose();
				await adapter.reconnect();
				service.close();
			}
		});
	}

	it("terminal recovery proves a prefix before transforming only the unaccepted suffix", async () => {
		const service = await createMemoryService({ environment: "node" });
		const adapter = new SeaSessionDriverClient(service.open, "readOnly");
		const document = await adapter.create();
		const previous = await service.open(document, {});
		let beforeJoin: bigint | undefined;
		for (let i = 0; i < 100; i++)
			beforeJoin = await previous.submit(beforeJoin, encoder.encode('{"type":"op"}'));
		await previous.close();
		const connection = new SeaDeltaConnection(
			"writer",
			{
				clientId: "writer",
				remoteClientId: "remote",
				cursor: undefined,
				lastPosition: undefined,
				remoteClientSequenceNumber: 0,
				remoteSequenceNumbers: new Map(),
			},
			encoder.encode("writer"),
			document,
			adapter,
			{
				details: { capabilities: { interactive: true } },
				permission: [],
				scopes: [],
				user: { id: "writer" },
				mode: "write",
			},
			"write",
			[],
		);
		try {
			await connection.open();
			const submit = adapter.submitEvent.bind(adapter);
			let loseReceipt = true;
			adapter.submitEvent = async (...args) => {
				const position = await submit(...args);
				if (loseReceipt && JSON.parse(decoder.decode(args[0])).clientSequenceNumber === 2) {
					loseReceipt = false;
					throw new Error("lost receipt");
				}
				return position;
			};
			connection.submit(
				[1, 2, 3, 4].map((sequence) => ({
					clientSequenceNumber: sequence,
					referenceSequenceNumber: connection.checkpointSequenceNumber,
					type: "op",
					contents: { delta: sequence },
				})),
			);
			await assert.rejects(connection.waitForIdle(), /lost receipt/);
			await assert.rejects(connection.recoverPending(), /fresh session/);
			await connection.reconnect();
			await assert.rejects(
				connection.resubmitPending(() => []),
				/proven suffix/,
			);
			const read = adapter.readProjected.bind(adapter);
			adapter.readProjected = async (after) => {
				assert.ok(after !== undefined);
				assert.equal(Buffer.from(after).readBigUInt64BE(), beforeJoin);
				const page = await read(after);
				return {
					...page,
					operations: page.operations.filter((operation) => operation.eventType !== "left"),
				};
			};
			await assert.rejects(connection.recoverPending(), /terminal leave/);
			adapter.readProjected = async (after) => {
				const page = await read(after);
				return {
					...page,
					operations: page.operations.filter(
						(operation) =>
							operation.eventType !== "application" || operation.localSequenceNumber !== 1n,
					),
				};
			};
			await assert.rejects(connection.recoverPending(), /submitted prefix/);
			let inspected = 0;
			adapter.readProjected = async (after) => {
				const terminal = await read(after);
				assert.equal(terminal.operations.length, 5);
				return {
					...terminal,
					operations: terminal.operations.map((operation) => ({
						...operation,
						get session() {
							inspected++;
							return operation.session;
						},
					})),
				};
			};
			const resolutions = await connection.recoverPending();
			assert.equal(inspected, 5, "inspect only the relevant history once");
			assert.equal(resolutions.get(3)?.kind, "notCommitted");
			assert.equal(resolutions.get(4)?.kind, "notCommitted");
			adapter.readProjected = read;
			await connection.resubmitPending((suffix) => {
				assert.deepEqual(
					suffix.map((pending) => pending.message.clientSequenceNumber),
					[3, 4],
				);
				return [
					{
						clientSequenceNumber: 1,
						referenceSequenceNumber: connection.checkpointSequenceNumber,
						type: "op",
						contents: { delta: 7 },
					},
				];
			});
			assert.ok(beforeJoin !== undefined);
			const applications = (await read(encodeU64(beforeJoin))).operations.filter(
				(operation) => operation.eventType === "application",
			);
			assert.deepEqual(
				applications.map(
					(operation) => JSON.parse(decoder.decode(operation.payload)).contents.delta,
				),
				[1, 2, 7],
			);
			assert.notDeepEqual(applications[1]?.session, applications[2]?.session);
			assert.notDeepEqual(applications[1]?.position, applications[2]?.position);
			assert.equal(connection.pending.size, 0);
		} finally {
			connection.dispose();
			adapter.disconnect();
			await adapter.reconnect();
			service.close();
		}
	});

	it("stale delta disposal cannot close a replacement session", async () => {
		const service = await createMemoryService({ environment: "node" });
		const adapter = new SeaSessionDriverClient(service.open, "readOnly");
		const document = await adapter.create();
		try {
			await adapter.openSession(document, encoder.encode("old"));
			const oldSession = adapter.sessionId;
			await adapter.announceMembership(encoder.encode('{"mode":"write"}'));
			await adapter.openSession(document, encoder.encode("new"));
			const newSession = adapter.sessionId;
			await adapter.announceMembership(encoder.encode('{"mode":"write"}'));
			adapter.disconnect(oldSession);
			assert.deepEqual(
				(await adapter.readProjected()).operations.map((operation) => operation.eventType),
				["joined", "left", "joined"],
			);
			adapter.disconnect(newSession);
			await adapter.reconnect();
			const payload = encoder.encode("archive after delta disposal");
			const blob = await adapter.uploadBlob(payload);
			assert.deepEqual(await adapter.fetchBlob(blob.digest), payload);
			await assert.rejects(
				adapter.announceMembership(encoder.encode('{"mode":"write"}')),
				/SEA session is not open/,
			);
			adapter.disconnect(newSession);
			assert.deepEqual(await adapter.fetchBlob(blob.digest), payload);
			await adapter.openSession(document, encoder.encode("reader"));
			assert.deepEqual(
				(await adapter.readProjected()).operations.map((operation) => operation.eventType),
				["joined", "left", "joined", "left"],
			);
			adapter.disconnect();
			await assert.rejects(adapter.fetchBlob(blob.digest), /SEA session is not open/);
		} finally {
			adapter.disconnect();
			await adapter.reconnect();
			service.close();
		}
	});

	it("document disposal drains a shared lazy archive opening and rejects later reads", async () => {
		const service = await createMemoryService({ environment: "node" });
		let releaseOpen = (): void => {};
		const blocked = new Promise<void>((resolve) => {
			releaseOpen = resolve;
		});
		let enteredOpen = (): void => {};
		const entered = new Promise<void>((resolve) => {
			enteredOpen = resolve;
		});
		let archiveOpens = 0;
		let archiveCloses = 0;
		let blockArchive = false;
		const adapter = new SeaSessionDriverClient(async (document, options) => {
			const archive = blockArchive;
			if (archive) {
				archiveOpens += 1;
				enteredOpen();
				await blocked;
			}
			const session = await service.open(document, options);
			if (archive) {
				const close = session.close.bind(session);
				session.close = () => {
					archiveCloses += 1;
					return close();
				};
			}
			return session;
		}, "readOnly");
		try {
			const document = await adapter.create();
			const payload = encoder.encode("lazy archive content");
			const blob = await adapter.uploadBlob(payload);
			const owner = encoder.encode("delta");
			await adapter.openSession(document, owner);
			adapter.disconnect(adapter.sessionId);
			blockArchive = true;
			const reads = Promise.all([
				adapter.fetchBlob(blob.digest),
				adapter.fetchBlob(blob.digest),
			]);
			await entered;
			assert.equal(archiveOpens, 1);
			adapter.disconnect();
			await assert.rejects(adapter.fetchBlob(blob.digest), /SEA session is not open/);
			assert.equal(archiveCloses, 0);
			releaseOpen();
			assert.deepEqual(await reads, [payload, payload]);
			await adapter.reconnect();
			assert.equal(archiveCloses, 1);
			assert.equal(archiveOpens, 1);
		} finally {
			releaseOpen();
			adapter.disconnect();
			await adapter.reconnect();
			service.close();
		}
	});

	it("reports the exact eight-byte reference on the active session", async () => {
		const service = await createMemoryService({ environment: "node" });
		const reported: bigint[] = [];
		const adapter = new SeaSessionDriverClient(async (document, options) => {
			const session = await service.open(document, options);
			return {
				...session,
				reportProgress: async (position) => {
					reported.push(position);
					await session.reportProgress(position);
				},
			};
		}, "readOnly");
		try {
			await adapter.create();
			const bytes = Uint8Array.of(0, 0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32, 0x10);
			await assert.rejects(adapter.reportProgress(bytes), /exactly eight bytes/);
			await adapter.reportProgress(bytes.subarray(1));
			assert.deepEqual(reported, [0xfedc_ba98_7654_3210n]);
		} finally {
			adapter.disconnect();
			await adapter.reconnect();
			service.close();
		}
	});

	it("neutral projection preserves the durable floor across membership close and reopen", async () => {
		const service = await createMemoryService({ environment: "node" });
		const writer = await service.open(undefined, {});
		const adapter = new SeaSessionDriverClient(service.open, "readOnly");
		try {
			const joined = await writer.announceMembership(encoder.encode('{"mode":"write"}'));
			await writer.submit(joined, encoder.encode('{"clientSequenceNumber":1}'));
			await writer.close();
			await adapter.openSession(writer.document, encoder.encode("second"));
			await adapter.announceMembership(encoder.encode('{"mode":"write"}'));
			const history = (await adapter.readProjected()).operations;
			assert.deepEqual(
				history.map((operation) => operation.eventType),
				["joined", "application", "left", "joined"],
			);
			assert.ok(history[1]?.minimumReference !== undefined);
			assert.deepEqual(history[3]?.minimumReference, history[1]?.position);
			assert.deepEqual(
				history.map((operation) => operation.minimumSequenceNumber),
				[0n, 1n, 2n, 2n],
			);
			assert.deepEqual(
				(await adapter.readProjected(history[1]?.position)).operations,
				history.slice(2),
			);
		} finally {
			adapter.disconnect();
			await adapter.reconnect();
			await writer.close();
			service.close();
		}
	});

	it("neutral session driver cancels startup history when initialization is invalid", async () => {
		const service = await createMemoryService({ environment: "node" });
		const client = await service.open(undefined, {});
		const document = client.document;
		await client.submit(
			undefined,
			encoder.encode(JSON.stringify({ seaFluid: "initialize", version: 2 })),
		);
		let cancelled = false;
		const adapter = new SeaSessionDriverClient(async (archive, options) => {
			const session = await service.open(archive, options);
			const read = session.read.bind(session);
			session.read = (...args) => {
				const stream = read(...args);
				const cancel = stream.cancel.bind(stream);
				stream.cancel = () => {
					cancelled = true;
					cancel();
				};
				return stream;
			};
			return session;
		}, "readOnly");
		try {
			await assert.rejects(
				adapter.openSession(document, encoder.encode("reader-session")),
				/invalid Fluid initialization event/,
			);
			assert.equal(cancelled, true, "failed startup must release its live history read");
		} finally {
			adapter.disconnect();
			await adapter.reconnect();
			await client.close();
			service.close();
		}
	});

	it("neutral session disposal drains reads and uploads while replacement defers later work", async () => {
		const service = await createMemoryService({ environment: "node" });
		let releaseRead = (): void => {};
		const blocked = new Promise<void>((resolve) => {
			releaseRead = resolve;
		});
		let enteredRead = (): void => {};
		const entered = new Promise<void>((resolve) => {
			enteredRead = resolve;
		});
		let releaseUpload = (): void => {};
		const blockedUpload = new Promise<void>((resolve) => {
			releaseUpload = resolve;
		});
		let enteredUpload = (): void => {};
		const uploading = new Promise<void>((resolve) => {
			enteredUpload = resolve;
		});
		let blockUploads = false;
		let opens = 0;
		let firstClosed = false;
		const adapter = new SeaSessionDriverClient(async (document, options) => {
			const session = await service.open(document, options);
			opens += 1;
			if (opens === 1) {
				const getBlobTrees = session.getBlobTrees.bind(session);
				const putBlob = session.putBlob.bind(session);
				const close = session.close.bind(session);
				session.putBlob = async (payload) => {
					if (blockUploads) {
						enteredUpload();
						await blockedUpload;
					}
					return putBlob(payload);
				};
				session.getBlobTrees = (roots, hint) => {
					const stream = getBlobTrees(roots, hint);
					return {
						cancel: () => stream.cancel(),
						next: async () => {
							enteredRead();
							await blocked;
							return stream.next();
						},
					};
				};
				session.close = () => {
					firstClosed = true;
					return close();
				};
			}
			return session;
		}, "clientSelected");
		const document = await adapter.create();
		const payload = encoder.encode("storage read across delta membership replacement");
		const blob = await adapter.uploadBlob(payload);
		const reading = adapter.fetchBlob(blob.digest);
		await entered;
		blockUploads = true;
		const writing = adapter.uploadBlob(payload);
		await uploading;
		adapter.disconnect();
		const replacement = adapter.openSession(document, encoder.encode("delta-session"));
		let laterCompleted = false;
		const later = adapter.fetchBlob(blob.digest).then((value) => {
			laterCompleted = true;
			return value;
		});
		const laterUpload = adapter.uploadBlob(payload);
		const results = Promise.allSettled([reading, writing, replacement, later, laterUpload]);
		try {
			await setImmediate();
			assert.equal(
				firstClosed,
				false,
				"disposal must not close a session with an admitted storage read",
			);
			assert.equal(laterCompleted, false, "new reads must wait for membership replacement");
			releaseRead();
			assert.deepEqual(await reading, payload);
			await setImmediate();
			assert.equal(
				firstClosed,
				false,
				"an admitted upload still pins the old session after reads finish",
			);
			assert.equal(opens, 1);
			releaseUpload();
			assert.deepEqual((await writing).digest, blob.digest);
			await replacement;
			assert.deepEqual(await later, payload);
			assert.deepEqual((await laterUpload).digest, blob.digest);
			assert.equal(firstClosed, true);
			assert.equal(opens, 2);
		} finally {
			releaseRead();
			releaseUpload();
			await results;
			adapter.disconnect();
			await adapter.reconnect();
			service.close();
		}
	});

	for (const failure of ["close", "retire", "listener", "relay EOF", "stale read"]) {
		it(`keeps membership cleanup isolated during ${failure}`, async () => {
			const service = await createMemoryService({ environment: "node" });
			const adapter = new SeaSessionDriverClient(service.open, "clientSelected");
			const id = bytesKey(await adapter.create());
			const owner = new SeaDocumentService(
				{
					type: "fluid",
					id,
					url: `fluid://localhost/minimal/${id}`,
					tokens: {},
					endpoints: {},
				},
				async () => adapter,
				{},
			);
			const connect = () =>
				owner.connectToDeltaStream({
					details: { capabilities: { interactive: true } },
					permission: [],
					scopes: [],
					user: { id: "writer" },
					mode: "write",
				});
			const open = adapter.openSignals.bind(adapter);
			let duringClose = (): void => {};
			adapter.openSignals = async (member) => {
				const signals = await open(member);
				return {
					...signals,
					close: async () => {
						await signals.close();
						duringClose();
					},
				};
			};
			try {
				const connection = await connect();
				if (failure === "relay EOF") {
					adapter.openSignals = async (member) => {
						const signals = await open(member);
						let initial = true;
						return {
							...signals,
							next: async () => {
								if (!initial) return undefined;
								initial = false;
								return signals.next();
							},
						};
					};
					await assert.rejects(connection.reconnect(), {
						message: "signal connection ended",
						canRetry: true,
					});
					assert.equal(adapter.sessionId, undefined);
				} else if (failure === "stale read") {
					const read = adapter.readProjected.bind(adapter);
					let release!: () => void;
					const gate = new Promise<void>((resolve) => {
						release = resolve;
					});
					adapter.readProjected = async () => {
						await gate;
						return { operations: [], cursor: new Uint8Array([42]) };
					};
					const pending = connection.synchronize();
					adapter.readProjected = read;
					const replacement = await connect();
					release();
					await assert.rejects(pending, /disposed/u);
					await assert.rejects(connection.synchronize(), /disposed/u);
					await replacement.synchronize();
				} else if (failure === "listener") {
					connection.on("disconnect", () => {
						throw new Error("listener failed");
					});
					assert.throws(() => owner.dispose(), /listener failed/u);
					await assert.rejects(adapter.latestSnapshot(), /not open/u);
				} else if (failure === "retire") {
					duringClose = () => connection.dispose();
					await assert.rejects(connection.reconnect(), /disposed/u);
					duringClose = () => {};
					const replacement = await connect();
					await assert.rejects(connection.restartSubscription(), /disposed/u);
					assert.equal(replacement.disposed, false);
				} else {
					duringClose = () => {
						throw new Error("close failed");
					};
					await assert.rejects(connection.reconnect(), /close failed/u);
					duringClose = () => {};
					await connection.reconnect();
					assert.ok(adapter.sessionId);
				}
			} finally {
				owner.dispose();
				await adapter.reconnect();
				service.close();
			}
		});
	}

	it("shares a failed client creation but retries the factory on the next loader attempt", async () => {
		const service = await createMemoryService({ environment: "node" });
		const adapter = new SeaSessionDriverClient(service.open, "clientSelected");
		const id = bytesKey(await adapter.create());
		let attempts = 0;
		const owner = new SeaDocumentService(
			{ type: "fluid", id, url: `fluid://localhost/minimal/${id}`, tokens: {}, endpoints: {} },
			async () => {
				if (++attempts === 1)
					throw Object.assign(new Error("offline"), { kind: "Unavailable" });
				return adapter;
			},
			{},
		);
		const connect = () =>
			owner.connectToDeltaStream({
				details: { capabilities: { interactive: true } },
				permission: [],
				scopes: [],
				user: { id: "writer" },
				mode: "write",
			});
		try {
			await Promise.all(
				[connect(), connect()].map(async (opening) =>
					assert.rejects(opening, { kind: "Unavailable", canRetry: true }),
				),
			);
			const connection = await connect();
			assert.equal(attempts, 2);
			connection.dispose();
		} finally {
			owner.dispose();
			await adapter.reconnect();
			service.close();
		}
	});

	for (const pause of ["factory", "reader"]) {
		it(`disposal stops in-flight and future explicit delta reconnects during ${pause}`, async () => {
			const service = await createMemoryService({ environment: "node" });
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let entered!: () => void;
			const pending = new Promise<void>((resolve) => {
				entered = resolve;
			});
			let paused = false;
			const adapter = new SeaSessionDriverClient(async (...args) => {
				if (paused) {
					entered();
					await gate;
				}
				return service.open(...args);
			}, "clientSelected");
			const id = bytesKey(await adapter.create());
			const owner = new SeaDocumentService(
				{
					type: "fluid",
					id,
					url: `fluid://localhost/minimal/${id}`,
					tokens: {},
					endpoints: {},
				},
				async () => adapter,
				{},
			);
			const connection = await owner.connectToDeltaStream({
				details: { capabilities: { interactive: true } },
				permission: [],
				scopes: [],
				user: { id: "writer" },
				mode: "write",
			});
			try {
				connection.disconnect();
				paused = pause === "factory";
				let cancelled = false;
				if (pause === "reader") {
					const subscribe = adapter.subscribeProjected.bind(adapter);
					adapter.subscribeProjected = async (...args) => {
						const reader = await subscribe(...args);
						entered();
						await gate;
						return {
							...reader,
							cancel: async () => {
								await reader.cancel();
								cancelled = true;
							},
						};
					};
				}
				const reconnect = connection.reconnect();
				await pending;
				assert.throws(
					() =>
						connection.submit([
							{
								clientSequenceNumber: 1,
								referenceSequenceNumber: 0,
								type: "op",
								contents: {},
							},
						]),
					/before membership is established/u,
				);
				assert.equal(connection.pending.size, 0);
				if (paused) owner.dispose();
				else connection.dispose();
				release();
				const expected = paused ? /document service disposed/u : /delta connection disposed/u;
				await assert.rejects(reconnect, expected);
				await assert.rejects(connection.reconnect(), expected);
				assert.equal(adapter.sessionId, undefined);
				if (paused) await assert.rejects(adapter.latestSnapshot(), /not open/u);
				else assert.equal(cancelled, true);
			} finally {
				release();
				connection.dispose();
				owner.dispose();
				await adapter.reconnect();
				service.close();
			}
		});
	}

	for (const pause of ["factory", "open"]) {
		it(`disposal rejects queued and pending storage connections during ${pause}`, async () => {
			const service = await createMemoryService({ environment: "node" });
			const seed = await service.open(undefined, {});
			const id = bytesKey(seed.document);
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let entered!: () => void;
			const pending = new Promise<void>((resolve) => {
				entered = resolve;
			});
			let opens = 0;
			const adapter = new SeaSessionDriverClient(async (...args) => {
				opens++;
				entered();
				await gate;
				return service.open(...args);
			}, "readOnly");
			const document = new SeaDocumentService(
				{
					type: "fluid",
					id,
					url: `fluid://localhost/minimal/${id}`,
					tokens: {},
					endpoints: {},
				},
				async () => {
					if (pause === "factory") {
						entered();
						await gate;
					}
					return adapter;
				},
				{},
			);
			try {
				const first = document.connectToStorage();
				const second = document.connectToDeltaStorage();
				await pending;
				document.dispose();
				release();
				await Promise.all(
					[first, second, document.connectToStorage()].map(async (attempt) =>
						assert.rejects(attempt, /document service disposed/u),
					),
				);
				await adapter.reconnect();
				assert.equal(adapter.sessionId, undefined);
				assert.equal(opens, pause === "factory" ? 0 : 1);
			} finally {
				release();
				document.dispose();
				await seed.close();
				service.close();
			}
		});
	}

	it("rejects coordination failures known at handoff even while the projected pump is resuming", async () => {
		const service = await createMemoryService({ environment: "node" });
		try {
			for (let offset = 0; offset < 20; offset++) {
				const delay = offset % 10;
				const overlap = offset >= 10;
				let firstSession = true;
				let release!: () => void;
				const stop = new Promise<void>((resolve) => {
					release = resolve;
				});
				const adapter = new SeaSessionDriverClient(async (...args) => {
					const session = await service.open(...args);
					return {
						...session,
						coordinateSnapshots: async (mode) => {
							const stream = await session.coordinateSnapshots(mode);
							if (!firstSession) return stream;
							firstSession = false;
							let first = true;
							return {
								cancel: () => stream.cancel(),
								next: async () => {
									if (first) {
										first = false;
										return stream.next();
									}
									await stop;
									for (let i = 0; i < delay; i++) await Promise.resolve();
									return undefined;
								},
							};
						},
					};
				}, "clientSelected");
				const subscribe = adapter.subscribeProjected.bind(adapter);
				let failedBeforeReplacement = false;
				adapter.subscribeProjected = async (...args) => {
					const reader = await subscribe(...args);
					const cancel = reader.cancel;
					reader.cancel = () => {
						failedBeforeReplacement = !adapter.canPublishSnapshot;
						return cancel();
					};
					release();
					return reader;
				};
				const id = bytesKey(await adapter.create());
				let healthy = false;
				const owner = new SeaDocumentService(
					{
						type: "fluid",
						id,
						url: `fluid://localhost/minimal/${id}`,
						tokens: {},
						endpoints: {},
					},
					async () => adapter,
					{
						onDeltaConnection: () => {
							healthy = adapter.canPublishSnapshot;
						},
					},
				);
				try {
					const connect = () =>
						owner.connectToDeltaStream({
							details: { capabilities: { interactive: true } },
							permission: [],
							scopes: [],
							user: { id: "writer" },
							mode: "write",
						});
					const opening = connect();
					const replacement = overlap ? connect() : undefined;
					await Promise.all([
						opening.then(
							() =>
								assert.ok(
									overlap ? !failedBeforeReplacement : healthy,
									`lost before handoff at offset ${offset}`,
								),
							(error: unknown) => assert.match(String(error), /snapshot registration ended/u),
						),
						replacement,
					]);
				} finally {
					owner.dispose();
					await adapter.reconnect();
				}
			}
		} finally {
			service.close();
		}
	});

	for (const cancelFails of ["never", "before", "after"]) {
		it(`a failed snapshot watcher wakes the membership subscription (cancel failure: ${cancelFails})`, async () => {
			const service = await createMemoryService({ environment: "node" });
			let fail!: (error: Error) => void;
			const failure = new Promise<never>((_, reject) => {
				fail = reject;
			});
			let cancellations = 0;
			let inject = true;
			const client = new SeaSessionDriverClient(async (...args) => {
				const session = await service.open(...args);
				return {
					...session,
					read: (...readArgs) => {
						const reader = session.read(...readArgs);
						return {
							...reader,
							cancel: () => {
								const second = ++cancellations === 2;
								if (second && cancelFails === "before") throw new Error("reader failed");
								reader.cancel();
								if (second && cancelFails === "after") throw new Error("reader failed");
							},
						};
					},
					coordinateSnapshots: async (mode) => {
						const stream = await session.coordinateSnapshots(mode);
						if (!inject) return stream;
						inject = false;
						let first = true;
						return {
							cancel: () => stream.cancel(),
							next: async () => {
								if (!first) return failure;
								first = false;
								return stream.next();
							},
						};
					},
				};
			}, "clientSelected");
			try {
				const document = await client.create();
				await client.openSession(document, new Uint8Array());
				const subscriptions = [
					await client.subscribeProjected(),
					await client.subscribeProjected(),
				];
				const waiting = subscriptions.map((subscription) => subscription.next());
				cancellations = 0;
				fail(Object.assign(new Error("lost snapshot coordination"), { kind: "Unavailable" }));
				const expected =
					cancelFails !== "never"
						? (error: unknown) => {
								assert.ok(error instanceof AggregateError);
								assert.equal("canRetry" in error, false);
								assert.deepEqual(
									error.errors.map((cause: Error) => cause.message),
									["SEA snapshot registration lost", "reader failed"],
								);
								return true;
							}
						: { canRetry: true };
				await Promise.all(waiting.map(async (read) => assert.rejects(read, expected)));
				assert.equal(cancellations, 2);
				await assert.rejects(client.subscribeProjected(), expected);
				await client.openSession(document, new Uint8Array());
				assert.equal(client.canPublishSnapshot, true);
			} finally {
				client.disconnect();
				await client.reconnect();
				service.close();
			}
		});
	}

	for (const stage of [
		"first read",
		"first read and close",
		"history",
		"history rejection",
		"signals rejection",
		"signals",
		"signals and close",
		"signals and permanent close",
		"subscription",
		"subscription and close",
	]) {
		it(`classifies coordination loss during ${stage}`, async () => {
			const permanent = stage.endsWith("rejection");
			const firstRead = stage.startsWith("first read");
			let failSignals = stage.startsWith("signals");
			const failClose = stage.endsWith("close");
			const permanentClose = stage.endsWith("permanent close");
			let loseCoordination!: () => void;
			const lost = new Promise<undefined>((resolve) => {
				loseCoordination = () => resolve(undefined);
			});
			let historyCancelled = false;
			const service = await createMemoryService({ environment: "node" });
			let inject = true;
			const adapter = new SeaSessionDriverClient(async (...args) => {
				const session = await service.open(...args);
				let registered = false;
				return {
					...session,
					read: (...args) => {
						if (!registered || !stage.startsWith("history")) return session.read(...args);
						let wake!: () => void;
						const cancelled = new Promise<undefined>((resolve) => {
							wake = () => resolve(undefined);
						});
						return {
							next: async () => {
								loseCoordination();
								if (permanent) throw new Error("permanent read failure");
								return cancelled;
							},
							cancel: () => {
								historyCancelled = true;
								wake();
							},
						};
					},
					close: async () => {
						await session.close();
						if (registered && permanentClose) throw new Error("session close failed");
						if (registered && failClose)
							throw Object.assign(new Error("offline"), { kind: "Closed" });
					},
					coordinateSnapshots: async (mode) => {
						const stream = await session.coordinateSnapshots(mode);
						if (!inject) return stream;
						registered = true;
						inject = false;
						let initial = true;
						return {
							cancel: () => stream.cancel(),
							next: () => {
								if (firstRead)
									return Promise.reject(
										Object.assign(new Error("offline"), { kind: "Unavailable" }),
									);
								if (!initial) return lost;
								initial = false;
								return stream.next();
							},
						};
					},
				};
			}, "clientSelected");
			const id = bytesKey(await adapter.create());
			const owner = new SeaDocumentService(
				{
					type: "fluid",
					id,
					url: `fluid://localhost/minimal/${id}`,
					tokens: {},
					endpoints: {},
				},
				async () => adapter,
				{},
			);
			const client = {
				details: { capabilities: { interactive: true } },
				permission: [],
				scopes: [],
				user: { id: "writer" },
				mode: "write" as const,
			};
			let closed = false;
			const subscribe = adapter.subscribeProjected.bind(adapter);
			adapter.subscribeProjected = async (...args) => {
				if (stage.startsWith("subscription")) {
					loseCoordination();
					await setImmediate();
				}
				return subscribe(...args);
			};
			const open = adapter.openSignals.bind(adapter);
			adapter.openSignals = async (member) => {
				const signals = await open(member);
				return {
					...signals,
					next: async () => {
						if (failSignals) {
							failSignals = false;
							loseCoordination();
							if (permanent) throw new Error("permanent read failure");
							await setImmediate();
							throw Object.assign(new Error("signals offline"), { kind: "Unavailable" });
						}
						return signals.next();
					},
					close: async () => {
						await signals.close();
						if (!firstRead && !closed && failClose) {
							closed = true;
							throw Object.assign(new Error("signals offline"), { kind: "Closed" });
						}
						closed = true;
					},
				};
			};
			try {
				await assert.rejects(owner.connectToDeltaStream(client), (error: unknown) => {
					assert.ok(error instanceof Error);
					assert.equal(
						error.message,
						failClose
							? "SEA session setup and close failed"
							: firstRead
								? "SEA snapshot registration lost"
								: "SEA snapshot registration ended",
					);
					assert.equal("canRetry" in error && error.canRetry === true, !permanentClose);
					return true;
				});
				assert.equal(historyCancelled, stage.startsWith("history"));
				assert.equal(closed, !firstRead && !stage.startsWith("history"));
				assert.equal(adapter.sessionId, undefined);
				const next = await owner.connectToDeltaStream(client);
				assert.ok(adapter.sessionId);
				next.dispose();
			} finally {
				owner.dispose();
				await adapter.reconnect();
				service.close();
			}
		});
	}

	it("detaches a superseded preopened reader before cancellation can throw", async () => {
		const service = await createMemoryService({ environment: "node" });
		let fail = false;
		let attempts = 0;
		const adapter = new SeaSessionDriverClient(async (...args) => {
			const session = await service.open(...args);
			return {
				...session,
				read: (...readArgs) => {
					const reader = session.read(...readArgs);
					return {
						...reader,
						cancel: () => {
							reader.cancel();
							if (fail) {
								attempts++;
								throw new Error("cancel failed");
							}
						},
					};
				},
			};
		}, "clientSelected");
		try {
			const document = await adapter.create();
			await adapter.openSession(document, new Uint8Array());
			await adapter.announceMembership(encoder.encode('{"mode":"write"}'));
			const { cursor } = await adapter.readProjected();
			fail = true;
			await assert.rejects(adapter.subscribeProjected(cursor), /cancel failed/u);
			adapter.disconnect();
			await adapter.reconnect();
			assert.equal(attempts, 1);
		} finally {
			adapter.disconnect();
			await adapter.reconnect();
			service.close();
		}
	});

	it("preserves a permanent history failure when cancellation also fails transiently", async () => {
		const service = await createMemoryService({ environment: "node" });
		const adapter = new SeaSessionDriverClient(
			async (...args) => ({
				...(await service.open(...args)),
				read: () => ({
					next: async () => {
						throw new Error("invalid history");
					},
					cancel: () => {
						throw Object.assign(new Error("cancelled"), { kind: "Closed" });
					},
				}),
			}),
			"clientSelected",
		);
		try {
			const document = await adapter.create();
			await assert.rejects(
				adapter.openSession(document, new Uint8Array()),
				(error: unknown) => {
					assert.ok(error instanceof AggregateError);
					assert.equal("canRetry" in error, false);
					assert.deepEqual(
						error.errors.map((cause: Error) => cause.message),
						["invalid history", "SEA connection close lost"],
					);
					return true;
				},
			);
		} finally {
			adapter.disconnect();
			await adapter.reconnect();
			service.close();
		}
	});

	for (const failFirst of [false, true]) {
		it(`overlapping delta opens preserve the first result before replacement (failure: ${failFirst})`, async () => {
			const service = await createMemoryService({ environment: "node" });
			const seed = await service.open(undefined, {});
			let releaseSignals = (): void => {};
			const blocked = new Promise<void>((resolve) => {
				releaseSignals = resolve;
			});
			let enteredSignals = (): void => {};
			const entered = new Promise<void>((resolve) => {
				enteredSignals = resolve;
			});
			let opens = 0;
			const adapter = new SeaSessionDriverClient(async (document, options) => {
				opens += 1;
				return service.open(document, options);
			}, "readOnly");
			const openSignals = adapter.openSignals.bind(adapter);
			let signalOpens = 0;
			const subscribe = adapter.subscribeProjected.bind(adapter);
			if (failFirst) {
				adapter.subscribeProjected = async (...args) =>
					signalOpens === 1
						? {
								next: async () => {
									await Promise.resolve();
									throw new Error("first reader failed");
								},
								cancel: () => {},
							}
						: subscribe(...args);
			}
			adapter.openSignals = async (member) => {
				if (++signalOpens === 1) {
					enteredSignals();
					await blocked;
				}
				return openSignals(member);
			};
			const id = Buffer.from(seed.document).toString("hex");
			const documentService = new SeaDocumentService(
				{
					type: "fluid",
					id,
					url: `fluid://localhost/minimal/${id}`,
					tokens: {},
					endpoints: {},
				},
				async () => adapter,
				{},
			);
			const pending: Promise<SeaDeltaConnection>[] = [];
			try {
				const client = {
					details: { capabilities: { interactive: true } },
					permission: [],
					scopes: [],
					user: { id: "writer" },
					mode: "write" as const,
				};
				const first = documentService.connectToDeltaStream(client);
				pending.push(first);
				await entered;
				const second = documentService.connectToDeltaStream(client);
				pending.push(second);
				const results = Promise.allSettled(pending);
				await setImmediate();
				assert.equal(
					opens,
					1,
					"a queued delta must not replace a session still opening signals",
				);
				assert.equal(signalOpens, 1);
				releaseSignals();
				assert.deepEqual(
					(await results).map((result) => result.status),
					[failFirst ? "rejected" : "fulfilled", "fulfilled"],
				);
				assert.equal(opens, 2);
				assert.equal(signalOpens, 2);
				const active = await second;
				if (failFirst) {
					await assert.rejects(first, /first reader failed/u);
				} else {
					const retired = await first;
					assert.equal(retired.disposed, true);
					await assert.rejects(retired.reconnect(), /disposed/u);
				}
				assert.equal(active.disposed, false);
				assert.ok(adapter.sessionId);
				assert.equal(opens, 2);
			} finally {
				releaseSignals();
				for (const result of await Promise.allSettled(pending)) {
					if (result.status === "fulfilled") result.value.dispose();
				}
				documentService.dispose();
				await adapter.reconnect();
				await seed.close();
				service.close();
			}
		});
	}

	it("projects startup history once and catches up through the new join", async () => {
		const service = await createMemoryService({ environment: "node" });
		const seed = await service.open(undefined, {});
		const id = bytesKey(seed.document);
		const last = await seed.submit(undefined, encoder.encode('{"type":"op"}'));
		const reads: (bigint | undefined)[] = [];
		const adapter = new SeaSessionDriverClient(async (document, options) => {
			assert.equal(options.skipOpeningLoad, true);
			const session = await service.open(document, options);
			return {
				...session,
				read: (after, stopAfter) => {
					reads.push(after);
					return session.read(after, stopAfter);
				},
			};
		}, "readOnly");
		const owner = new SeaDocumentService(
			{ type: "fluid", id, url: `fluid://localhost/minimal/${id}`, tokens: {}, endpoints: {} },
			async () => adapter,
			{},
		);
		try {
			await owner.connectToStorage();
			assert.deepEqual(reads, [undefined], "storage should not open a speculative reader");
			reads.length = 0;
			const delta = await owner.connectToDeltaStream({
				details: { capabilities: { interactive: true } },
				permission: [],
				scopes: [],
				user: { id: "writer" },
				mode: "write",
			});
			assert.deepEqual(
				delta.initialMessages.map((message) => message.type),
				[MessageType.Operation, MessageType.ClientJoin],
			);
			const join = adapter.positionForSequence(2);
			assert.ok(join !== undefined);
			assert.deepEqual(reads, [undefined, last, Buffer.from(join).readBigUInt64BE()]);
			reads.length = 0;
			await delta.reconnect();
			assert.equal(reads[0], Buffer.from(join).readBigUInt64BE());
			assert.ok(!reads.includes(undefined));
			assert.deepEqual(adapter.positionForSequence(2), join);
			assert.equal(delta.checkpointSequenceNumber, 4);
		} finally {
			owner.dispose();
			await adapter.reconnect();
			await seed.close();
			service.close();
		}
	});

	it("read-first document services retain independent memberships and shared writer identities", async () => {
		const service = await createMemoryService({ environment: "node" });
		const seed = await service.open(undefined, {});
		const payload = encoder.encode("shared archive content");
		const blob = await seed.putBlob(payload);
		const id = Buffer.from(seed.document).toString("hex");
		const adapters: SeaSessionDriverClient[] = [];
		const services = Array.from(
			{ length: 4 },
			() =>
				new SeaDocumentService(
					{
						type: "fluid",
						id,
						url: `fluid://localhost/minimal/${id}`,
						tokens: {},
						endpoints: {},
					},
					async () => {
						const adapter = new SeaSessionDriverClient(service.open, "readOnly");
						adapters.push(adapter);
						return adapter;
					},
					{},
				),
		);
		const connections: SeaDeltaConnection[] = [];
		try {
			for (const documentService of services) {
				connections.push(
					await documentService.connectToDeltaStream({
						details: { capabilities: { interactive: true } },
						permission: [],
						scopes: [],
						user: { id: "reader" },
						mode: connections.length < 2 ? "read" : "write",
					}),
				);
			}
			for (const adapter of adapters)
				assert.deepEqual(await adapter.fetchBlob(blob.bytes), payload);
			const expectedMembers = connections.slice(2).map((connection) => connection.clientId);
			const latest = connections.at(-1);
			assert.ok(latest);
			assert.deepEqual(
				latest.initialClients.map((member) => member.clientId).sort(),
				connections.map((connection) => connection.clientId).sort(),
			);
			assert.deepEqual(
				latest.initialMessages
					.filter((message) => message.type === MessageType.ClientJoin)
					.map((message) => (JSON.parse(message.data ?? "") as { clientId: string }).clientId),
				expectedMembers,
			);
			for (const documentService of services) {
				const history = await documentService.connectToDeltaStorage();
				const page = await history
					.fetchMessages(1, latest.checkpointSequenceNumber + 1)
					.read();
				assert.equal(page.done, false);
				if (!page.done) assert.deepEqual(page.value, latest.initialMessages);
			}
			const writer = connections[2];
			assert.ok(writer);
			const received: unknown[][] = connections.map(() => []);
			const completed = connections.map(
				(connection, index) =>
					new Promise<void>((resolve) => {
						connection.on("signal", (signal) => {
							assert.ok(!Array.isArray(signal));
							if (signal.clientId !== null) {
								const receivedSignals = received[index];
								assert.ok(receivedSignals);
								receivedSignals.push(signal);
								if (signal.content === "broadcast") resolve();
							}
						});
					}),
			);
			writer.submitSignal("broadcast");
			await Promise.all(completed);
			for (const messages of received)
				assert.deepEqual(messages, [{ clientId: writer.clientId, content: "broadcast" }]);
			const targeted = new Promise<void>((resolve) =>
				latest.on("signal", (signal) => {
					assert.ok(!Array.isArray(signal));
					if (signal.content === "target") {
						assert.equal(signal.targetClientId, latest.clientId);
						resolve();
					}
				}),
			);
			writer.submitSignal("target", latest.clientId);
			await targeted;
			assert.deepEqual(
				received.map((messages) => messages.length),
				[1, 1, 1, 2],
			);
			assert.equal(
				(await writer.synchronize()).length,
				0,
				"signals do not enter sequenced history",
			);
			const missed: unknown[] = [];
			writer.on("op", (_document, messages) =>
				missed.push(...messages.filter((message) => message.type === MessageType.Operation)),
			);
			writer.disconnect();
			latest.submit([
				{
					clientSequenceNumber: 1,
					referenceSequenceNumber: latest.checkpointSequenceNumber,
					type: MessageType.Operation,
					contents: "offline peer edit",
				},
			]);
			await latest.waitForIdle();
			const previousClientId = writer.clientId;
			await writer.reconnect();
			assert.notEqual(writer.clientId, previousClientId);
			assert.equal(missed.length, 1, "reconnect must deliver an edit missed while offline");
			assert.equal(
				(await writer.synchronize()).length,
				0,
				"catch-up must not duplicate delivery",
			);
			const reader = connections[0];
			assert.ok(reader);
			const left = new Promise<string>((resolve) => {
				latest.on("signal", (signal) => {
					assert.ok(!Array.isArray(signal));
					const content = JSON.parse(signal.content as string) as {
						type: string;
						content: string;
					};
					if (content.type === MessageType.ClientLeave) resolve(content.content);
				});
			});
			reader.disconnect();
			assert.equal(await left, reader.clientId);
			const joined = new Promise<string>((resolve) => {
				latest.on("signal", (signal) => {
					assert.ok(!Array.isArray(signal));
					const content = JSON.parse(signal.content as string) as {
						type: string;
						content: { clientId: string };
					};
					if (content.type === MessageType.ClientJoin) resolve(content.content.clientId);
				});
			});
			await reader.reconnect();
			assert.equal(await joined, reader.clientId);
		} finally {
			for (const connection of connections) connection.dispose();
			for (const documentService of services) documentService.dispose();
			await Promise.all(adapters.map(async (adapter) => adapter.reconnect()));
			await seed.close();
			service.close();
		}
	});

	describe("summary storage", () => {
		let service: Awaited<ReturnType<typeof createMemoryService>>;
		let client: SeaSessionDriverClient;
		let storage: SeaDocumentStorage;
		let session: NodeSession;
		beforeEach(async () => {
			service = await createMemoryService({ environment: "node" });
			client = new SeaSessionDriverClient(service.open, "clientSelected");
			await client.create();
			session = await client.withNodeSession(async (current) => current);
			storage = new SeaDocumentStorage(client);

			// Exercise real directory storage but acknowledge proposals without a delta stream.
			const snapshots = new Map<string, DriverSnapshot>();
			let latest: DriverSnapshot | undefined;
			client.latestSnapshot = async () => latest;
			client.snapshot = async (id) => snapshots.get(bytesKey(id));
			client.positionForSequence = (sequence) => encodeU64(BigInt(sequence));
			client.publishSnapshotRoot = async (parent, position, root) => {
				if (!sameOptionalBytes(parent, latest?.id))
					throw new Error("snapshot parent conflict");
				const id = position ?? encodeU64(1n);
				if (snapshots.has(bytesKey(id))) throw new Error("snapshot position conflict");
				await client.fetchNode(root);
				latest = { id, publishedRoot: root, projected: false };
				snapshots.set(bytesKey(id), latest);
				return id;
			};
			client.stageSnapshotRoot = client.publishSnapshotRoot;
		});

		afterEach(async () => {
			client.disconnect();
			await client.reconnect();
			service.close();
		});

		it("driver creation disposes its client when initial summary upload fails", async () => {
			let disconnected = false;
			const disconnect = client.disconnect.bind(client);
			client.disconnect = (owner) => {
				disconnected = true;
				disconnect(owner);
			};
			client.withNodeSession = async () => {
				disconnected = false;
				throw new Error("injected summary upload failure");
			};
			const driver = new SeaDriver(async () => client);
			await assert.rejects(
				driver.createContainer(tree({ leaf: blob("initial") }), {
					type: "fluid",
					id: "new",
					url: "fluid://sea/documents/new",
					tokens: {},
					endpoints: {},
				}),
				/injected summary upload failure/u,
			);
			assert.equal(disconnected, true);
		});

		it("summary blob uploads overlap with bounded refill and publish only after completion", async () => {
			const upload = session.putBlob;
			const pending: (() => void)[] = [];
			let started = 0;
			let active = 0;
			let peak = 0;
			session.putBlob = async (payload) => {
				started++;
				active++;
				peak = Math.max(peak, active);
				await new Promise<void>((resolve) => pending.push(resolve));
				const result = await upload(payload);
				active--;
				return result;
			};
			const result = storage.uploadInitialSummary(
				tree(
					Object.fromEntries(
						Array.from({ length: 24 }, (_, index) => [
							`blob-${index}`,
							blob(`content-${index}`),
						]),
					),
				),
			);
			await setImmediate();
			assert.equal(started, 8, "uploads must overlap before any receipt returns");
			assert.equal(await client.latestSnapshot(), undefined);
			const completeLast = pending.pop();
			assert.ok(completeLast);
			completeLast();
			await setImmediate();
			assert.equal(
				started,
				9,
				"one completed upload must refill without waiting for its peers",
			);
			while (pending.length > 0) {
				const complete = pending.shift();
				assert.ok(complete);
				complete();
				await setImmediate();
				assert.ok(active <= 8);
			}
			await result;
			assert.equal(started, 25, "24 application blobs and one names blob");
			assert.equal(peak, 8);
			assert.ok(await client.latestSnapshot());
			const snapshot = await storage.getSnapshotTree();
			assert.ok(snapshot);
			assert.equal(Object.keys(snapshot.blobs).length, 24);
		});

		it("summary upload failure drains admitted blobs without scheduling or publishing a suffix", async () => {
			const upload = session.putBlob;
			let completed = 0;
			const pending: { complete: () => void; fail: (error: Error) => void }[] = [];
			session.putBlob = async (payload) => {
				await new Promise<void>((complete, fail) => pending.push({ complete, fail }));
				completed++;
				return upload(payload);
			};
			let settled = false;
			const failure = new Error("blob upload failed");
			const result = storage.uploadInitialSummary(
				tree(
					Object.fromEntries(
						Array.from({ length: 24 }, (_, index) => [
							`branch-${index}`,
							tree({ leaf: blob(`content-${index}`) }),
						]),
					),
				),
			);
			const rejected = assert.rejects(result, (error) => {
				settled = true;
				assert.equal(error, failure);
				return true;
			});
			await setImmediate();
			assert.equal(pending.length, 8);
			const [first, ...others] = pending;
			assert.ok(first);
			first.fail(failure);
			await setImmediate();
			assert.equal(
				settled,
				false,
				"failure must wait for admitted uploads before callers dispose resources",
			);
			assert.equal(pending.length, 8, "no suffix upload may start after observed failure");
			for (const pendingUpload of others) pendingUpload.complete();
			await rejected;
			assert.equal(pending.length, 8);
			assert.equal(completed, 7);
			assert.equal(await client.latestSnapshot(), undefined);
		});

		it("incremental summaries reuse tree and blob handles and include attachments", async () => {
			const retainedAttachment = await storage.createBlob(
				encoder.encode("retained attachment").buffer,
			);
			const firstHandle = await storage.uploadSummaryWithContext(
				tree({
					stable: tree({
						leaf: blob("stable leaf"),
						nested: tree({ child: blob("stable child") }),
					}),
					single: blob("single blob"),
					retainedAttachment: {
						type: SummaryType.Attachment,
						id: retainedAttachment.id,
					},
				}),
				summaryContext(),
			);
			const directAttachment = await storage.createBlob(encoder.encode("attachment").buffer);
			const uploaded: string[] = [];
			const put = session.putBlob;
			session.putBlob = async (bytes) => {
				uploaded.push(decoder.decode(bytes));
				return put(bytes);
			};
			const secondHandle = await storage.uploadSummaryWithContext(
				tree({
					copiedTree: {
						type: SummaryType.Handle,
						handleType: SummaryType.Tree,
						handle: "/stable",
					},
					copiedBlob: {
						type: SummaryType.Handle,
						handleType: SummaryType.Blob,
						handle: "/single",
					},
					copiedAttachment: {
						type: SummaryType.Handle,
						handleType: SummaryType.Attachment,
						handle: "/retainedAttachment",
					},
					directAttachment: {
						type: SummaryType.Attachment,
						id: directAttachment.id,
					},
					changed: blob("changed blob"),
				}),
				summaryContext(firstHandle),
			);
			assert.equal(uploaded.length, 2, "only root names and changed content");
			assert.ok(uploaded.includes("changed blob"));
			const [firstVersion] = await storage.getVersions(firstHandle, 1);
			assert(firstVersion !== undefined);
			const firstSnapshot = await storage.getSnapshotTree(firstVersion);
			const secondSnapshot = await storage.getSnapshotTree();
			assert(firstSnapshot !== null);
			assert(secondSnapshot !== null);
			const copiedTree = secondSnapshot.trees.copiedTree;
			const stableTree = firstSnapshot.trees.stable;
			assert(copiedTree !== undefined);
			assert(stableTree !== undefined);
			const copiedNestedTree = copiedTree.trees.nested;
			const stableNestedTree = stableTree.trees.nested;
			assert(copiedNestedTree !== undefined);
			assert(stableNestedTree !== undefined);
			const changedBlob = secondSnapshot.blobs.changed;
			assert(changedBlob !== undefined);
			assert.equal(secondSnapshot.id, secondHandle);
			assert.equal(copiedTree.blobs.leaf, stableTree.blobs.leaf);
			assert.equal(copiedNestedTree.blobs.child, stableNestedTree.blobs.child);
			assert.equal(secondSnapshot.blobs.copiedBlob, firstSnapshot.blobs.single);
			assert.equal(
				secondSnapshot.blobs.copiedAttachment,
				firstSnapshot.blobs.retainedAttachment,
			);
			assert.equal(secondSnapshot.blobs.directAttachment, directAttachment.id);
			assert.equal(
				decoder.decode(new Uint8Array(await storage.readBlob(changedBlob))),
				"changed blob",
			);
		});

		it("merges disjoint protocol paths through tree handles before admitting uploads", async () => {
			const parent = await storage.uploadSummaryWithContext(
				tree({
					extra: tree({ nested: tree({ x: blob("x") }) }),
					attributes: tree({ y: blob("y") }),
				}),
				summaryContext(),
			);
			const handle = (path: string) =>
				({ type: SummaryType.Handle, handleType: SummaryType.Tree, handle: path }) as const;
			const app = tree({ ".protocol": handle("/extra") });
			const put = session.putBlob;
			let uploads = 0;
			session.putBlob = async (bytes) => {
				uploads++;
				return put(bytes);
			};
			await assert.rejects(
				storage.uploadSummaryWithContext(
					tree({ ".app": app, ".protocol": tree({ nested: tree({ x: blob("conflict") }) }) }),
					summaryContext(parent),
				),
				/colliding/u,
			);
			assert.equal(uploads, 0);
			await storage.uploadSummaryWithContext(
				tree({
					".app": app,
					".protocol": tree({ nested: handle("/attributes"), z: blob("z") }),
				}),
				summaryContext(parent),
			);
			const merged = (await storage.getSnapshotTree())?.trees[".protocol"];
			assert.ok(merged?.blobs.z);
			assert.deepEqual(Object.keys(merged.trees.nested?.blobs ?? {}).sort(), ["x", "y"]);
		});

		it("summary handles require a parent and attachments must identify an uploaded blob", async () => {
			await assert.rejects(
				storage.uploadSummaryWithContext(
					tree({
						reused: {
							type: SummaryType.Handle,
							handleType: SummaryType.Blob,
							handle: "/missing",
						},
					}),
					summaryContext(),
				),
				/acknowledged parent snapshot/u,
			);
			const parent = await storage.uploadSummaryWithContext(
				tree({ present: blob("present") }),
				summaryContext(),
			);
			await assert.rejects(
				storage.uploadSummaryWithContext(
					tree({
						reused: {
							type: SummaryType.Handle,
							handleType: SummaryType.Blob,
							handle: "/missing",
						},
					}),
					summaryContext(parent),
				),
				/does not resolve/u,
			);
			await assert.rejects(
				storage.uploadSummaryWithContext(
					tree({
						missing: { type: SummaryType.Attachment, id: "00".repeat(32) },
					}),
					summaryContext(parent),
				),
				/summary blob unavailable/u,
			);
		});

		it("incremental summary publication rejects a stale acknowledged parent", async () => {
			const parent = await storage.uploadSummaryWithContext(
				tree({ stable: blob("parent") }),
				summaryContext(),
			);
			const winner = await storage.uploadSummaryWithContext(
				tree({ stable: blob("winner") }),
				summaryContext(parent),
			);
			await assert.rejects(
				storage.uploadSummaryWithContext(
					tree({
						stable: {
							type: SummaryType.Handle,
							handleType: SummaryType.Blob,
							handle: "/stable",
						},
					}),
					summaryContext(parent),
				),
				/parent conflict/u,
			);
			assert.equal((await storage.getVersions(null, 1))[0]?.id, winner);
		});
	});

	function tree(children: ISummaryTree["tree"]): ISummaryTree {
		return { type: SummaryType.Tree, tree: children };
	}

	function blob(content: string) {
		return { type: SummaryType.Blob, content } as const;
	}

	function summaryContext(ackHandle?: string): ISummaryContext {
		return {
			proposalHandle: undefined,
			ackHandle,
			referenceSequenceNumber:
				ackHandle === undefined ? 3 : Number(BigInt(`0x${ackHandle}`)) + 3,
		};
	}

	function bytesKey(bytes: Uint8Array): string {
		return Buffer.from(bytes).toString("hex");
	}

	function sameOptionalBytes(
		left: Uint8Array | undefined,
		right: Uint8Array | undefined,
	): boolean {
		return left === undefined || right === undefined
			? left === right
			: Buffer.from(left).equals(Buffer.from(right));
	}

	function encodeU64(value: bigint): Uint8Array {
		const bytes = new Uint8Array(8);
		new DataView(bytes.buffer).setBigUint64(0, value);
		return bytes;
	}
});
