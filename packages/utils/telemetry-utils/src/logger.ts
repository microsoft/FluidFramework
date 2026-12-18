/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { performanceNow } from "@fluid-internal/client-utils";
import {
	type ITelemetryBaseEvent,
	type ITelemetryBaseLogger,
	LogLevel,
	type Tagged,
	type TelemetryBaseEventPropertyType,
} from "@fluidframework/core-interfaces";

import { loggerIsMonitoringContext, mixinMonitoringContext } from "./config.js";
import {
	extractLogSafeErrorProperties,
	generateStack,
	isILoggingError,
	isTaggedTelemetryPropertyValue,
} from "./errorLogging.js";
import type {
	ITelemetryEventExt,
	ITelemetryLoggerExt,
	ITelemetryPropertiesExt,
	TelemetryLoggerExt,
	TelemetryEventPropertyTypeExt,
} from "./telemetryTypes.js";
import type {
	ITelemetryErrorEventExt,
	ITelemetryGenericEventExt,
	ITelemetryPerformanceEventExt,
	TelemetryEventCategory,
} from "./telemetryTypesUndeprecated.js";

/**
 * Type erase a {@link TelemetryLoggerExt} to an {@link ITelemetryLoggerExt}.
 * @internal
 */
export function toITelemetryLoggerExt(logger: TelemetryLoggerExt): ITelemetryLoggerExt {
	return logger as unknown as ITelemetryLoggerExt;
}

/**
 * Un-type-erase the {@link ITelemetryLoggerExt}.
 * @remarks
 * This is the extraction helper as documented by {@link @fluidframework/core-interfaces#BrandedType}.
 *
 * @typeParam options - options for the extraction, currently only supports making
 * the output possibly undefined (when `PossiblyUndefined: true`), which is useful
 * for cases where we want to allow passing `undefined` through.
 *
 * @privateRemarks `ITelemetryLoggerExt` is not currently a branded type, but will
 * be when the breaking change is made. At that time, use of this helper will be
 * required.
 *
 * @internal
 */
export function extractTelemetryLoggerExt<
	options extends {
		PossiblyUndefined?: true;
	} = // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- empty object without PossiblyUndefined is the correct type
	{},
>(
	input:
		| ITelemetryLoggerExt
		| TelemetryLoggerExt
		| (options["PossiblyUndefined"] extends true ? undefined : never),
): TelemetryLoggerExt | (options["PossiblyUndefined"] extends true ? undefined : never) {
	return input as unknown as TelemetryLoggerExt;
}

/**
 * Broad classifications to be applied to individual properties as they're prepared to be logged to telemetry.
 *
 * @privateRemarks Please do not modify existing entries, to maintain backwards compatibility.
 *
 * TODO: This enum provides critical application facing information that all applications need to use to
 * ensure their telemetry is compliant.
 * Having it be internal seems like it may cause problems for that use.
 * Additionally {@link Tagged} supporting one tag at a time for any given data is pretty limiting,
 * see the notes below on {@link UserData} and {@link SandboxGuestData}.
 * @internal
 */
export enum TelemetryDataTag {
	/**
	 * Data containing terms or IDs from code packages that may have been dynamically loaded
	 *
	 * @remarks
	 * For identifiers or other metadata derived from a DDS's schema (e.g. SharedTree schema
	 * identifiers), use {@link TelemetryDataTag.SchemaArtifact} instead.
	 */
	CodeArtifact = "CodeArtifact",
	/**
	 * Data containing identifiers or other metadata from a DDS's schema (e.g. SharedTree schema
	 * identifiers) that may have been dynamically defined by application code.
	 * @remarks
	 * Note: Whether schema artifacts contain user data or not depends on the application.
	 * Thus it is up to the application to ensure their telemetry logging policies handle this tag correctly.
	 */
	SchemaArtifact = "SchemaArtifact",
	/**
	 * Personal data of a variety of classifications that pertains to the user.
	 * @remarks
	 * This is the strictest classification:
	 * since we lack the ability to tag data as containing multiple categories,
	 * combinations of other tags which which don't have a way to be clearly expressed
	 * may fall back to `UserData` for tagging purposes.
	 */
	UserData = "UserData",
	/**
	 * Data from a SharedTree's sandboxed guest environment.
	 * @remarks
	 * If using SharedTree's sandboxing feature as a security boundary,
	 * all data logged under this tag should be treated as originating from the guest environment.
	 * If the guest environment is used as a security boundary, and compromised,
	 * the data may be untrusted (and possibly contain anything the sandbox has access to)
	 * and should be treated accordingly.
	 *
	 * Due to limitations of our current tagging system,
	 * only one tag can be applied to a given property at a time.
	 * Therefore, if a property might contain `UserData` or even just `SchemaArtifact` or some other category,
	 * even when a sandbox is not compromised, it should be tagged as `UserData`.
	 *
	 * It is not ok to simply tag such cases as `SandboxGuestData` nor their other categories,
	 * since depending on how the sandbox is used,
	 * either case could lead to logging of data which should not be logged.
	 *
	 * For example, an application might be using the Sandbox feature, but not as a security boundary,
	 * and thus be ok logging data under the `SandboxGuestData` tag,
	 * but might be filtering out some other tags like `SchemaArtifact`.
	 * Or another application might be using the Sandbox feature as a strict security boundary,
	 * and thus must log no data under the `SandboxGuestData` tag:
	 * in such cases logging schema data from the sandbox as `SchemaArtifact` results in misclassification of telemetry data.
	 * We must avoid causing such applications to inadvertently misclassify telemetry data.
	 *
	 * This tag should only be used on the Host for values received from the Guest:
	 * it is unnecessary for data inside the guest.
	 */
	SandboxGuestData = "SandboxGuestData",
}

/**
 * @legacy
 * @beta
 */
export type TelemetryEventPropertyTypes = ITelemetryPropertiesExt[string];

/**
 * @legacy
 * @beta
 */
export type ITelemetryLoggerPropertyBag = Record<
	string,
	TelemetryEventPropertyTypes | (() => TelemetryEventPropertyTypes)
>;

/**
 * @legacy
 * @beta
 *
 * @privateRemarks
 * This is exposed to support {@link createChildLogger} properties parameter.
 */
export interface ITelemetryLoggerPropertyBags {
	all?: ITelemetryLoggerPropertyBag;
	error?: ITelemetryLoggerPropertyBag;
}

/**
 * Attempts to parse number from string.
 * If it fails, it will return the original string.
 *
 * @remarks
 * Used to make telemetry data typed (and support math operations, like comparison),
 * in places where we do expect numbers (like contentsize/duration property in http header).
 *
 * @internal
 */
// eslint-disable-next-line @rushstack/no-new-null
export function numberFromString(str: string | null | undefined): string | number | undefined {
	if (str === undefined || str === null) {
		return undefined;
	}
	const num = Number(str);
	return Number.isNaN(num) ? str : num;
}

// TODO: add docs
// eslint-disable-next-line jsdoc/require-description
/**
 * @internal
 */
export function formatTick(tick: number): number {
	return Math.floor(tick);
}

/**
 * String used to concatenate the namespace of parent loggers and their child loggers.
 * @internal
 */
export const eventNamespaceSeparator = ":";

/**
 * TelemetryLogger class contains various helper telemetry methods,
 * encoding in one place schemas for various types of Fluid telemetry events.
 * Creates sub-logger that appends properties to all events
 */
export abstract class TelemetryLogger implements TelemetryLoggerExt {
	/**
	 * {@inheritDoc eventNamespaceSeparator}
	 */
	public static readonly eventNamespaceSeparator = eventNamespaceSeparator;

	public static sanitizePkgName(name: string): string {
		return name.replace("@", "").replace("/", "-");
	}

	/**
	 * Take an unknown error object and add the appropriate info from it to the event. Message and stack will be copied
	 * over from the error object, along with other telemetry properties if it's an ILoggingError.
	 * @param event - Event being logged
	 * @param error - Error to extract info from
	 * @param fetchStack - Whether to fetch the current callstack if error.stack is undefined
	 */
	public static prepareErrorObject(
		event: ITelemetryBaseEvent,
		error: unknown,
		fetchStack: boolean,
	): void {
		const { message, errorType, stack } = extractLogSafeErrorProperties(
			error,
			true /* sanitizeStack */,
		);
		// First, copy over error message, stack, and errorType directly (overwrite if present on event)
		event.stack = stack;
		event.error = message; // Note that the error message goes on the 'error' field
		event.errorType = errorType;

		if (isILoggingError(error)) {
			// Add any other telemetry properties from the LoggingError
			const telemetryProp = error.getTelemetryProperties();
			for (const key of Object.keys(telemetryProp)) {
				if (event[key] !== undefined) {
					// Don't overwrite existing properties on the event
					continue;
				}
				event[key] = telemetryProp[key];
			}
		}

		// Collect stack if we were not able to extract it from error
		if (event.stack === undefined && fetchStack) {
			event.stack = generateStack();
		}
	}

	public constructor(
		protected readonly namespace?: string,
		protected readonly properties?: ITelemetryLoggerPropertyBags,
	) {}

	/**
	 * Send an event with the logger
	 *
	 * @param event - the event to send
	 * @param logLevel - the level of the log to filter out logs based on.
	 */
	public abstract send(event: ITelemetryBaseEvent, logLevel?: LogLevel): void;

	/**
	 * Send a telemetry event with the logger
	 *
	 * @param event - the event to send
	 * @param error - optional error object to log
	 * @param logLevel - optional level of the log. If the event's category is `error`,
	 * the logLevel will be upgraded to {@link @fluidframework/core-interfaces#LogLevelConst.essential | LogLevel.essential}.
	 */
	public sendTelemetryEvent(
		event: ITelemetryGenericEventExt,
		error?: unknown,
		logLevel?: typeof LogLevel.verbose | typeof LogLevel.info,
	): void {
		this.sendTelemetryEventCore(
			convertToBaseEvent(event, "generic"),
			error,
			event.category === "error" ? LogLevel.essential : (logLevel ?? LogLevel.essential),
		);
	}

	/**
	 * Send a telemetry event with the logger
	 *
	 * @param newEvent - the event to send, which has already been converted to a base event that this function may modify.
	 * @param error - optional error object to log
	 * @param logLevel - level of the log.
	 */
	private sendTelemetryEventCore(
		newEvent: ITelemetryBaseEvent,
		error: unknown,
		logLevel: LogLevel,
	): void {
		if (error !== undefined) {
			TelemetryLogger.prepareErrorObject(newEvent, error, false);
		}

		// Will include Nan & Infinity, but probably we do not care
		if (typeof newEvent.duration === "number") {
			newEvent.duration = formatTick(newEvent.duration);
		}

		this.sendOwnedEvent(newEvent, logLevel);
	}

	/**
	 * Send an event which no other code will use after this call, so it may be modified rather than copied.
	 *
	 * @remarks
	 * By default, this just calls {@link TelemetryLogger.send}.
	 * The loggers in this package override it to add their properties to the event itself,
	 * which avoids copying the event at every logger it flows through.
	 *
	 * @param event - the event to send, which this function may modify.
	 * @param logLevel - the level of the log.
	 */
	protected sendOwnedEvent(event: ITelemetryBaseEvent, logLevel: LogLevel): void {
		this.send(event, logLevel);
	}

	/**
	 * Send an event which no other code will use after this call to the given logger.
	 *
	 * @param logger - the logger to send the event to.
	 * @param event - the event to send, which the logger may modify.
	 * @param logLevel - the level of the log.
	 */
	protected static sendOwnedEventTo(
		logger: ITelemetryBaseLogger,
		event: ITelemetryBaseEvent,
		logLevel: LogLevel,
	): void {
		if (logger instanceof TelemetryLogger) {
			logger.sendOwnedEvent(event, logLevel);
		} else {
			logger.send(event, logLevel);
		}
	}

	/**
	 * Send an error telemetry event with the logger
	 *
	 * @param event - the event to send
	 * @param error - optional error object to log
	 */
	public sendErrorEvent(event: ITelemetryErrorEventExt, error?: unknown): void {
		this.sendTelemetryEventCore(
			convertToBaseEvent(
				{
					// ensure the error field has some value,
					// this can and will be overridden by event, or error
					error: event.eventName,
					...event,
					category: "error",
				},
				"error",
			),
			error,
			LogLevel.essential,
		);
	}

	/**
	 * Send a performance telemetry event with the logger
	 *
	 * @param event - Event to send
	 * @param error - optional error object to log
	 * @param logLevel - optional level of the log. If the event's category is `error`,
	 * the logLevel will be upgraded to {@link @fluidframework/core-interfaces#LogLevelConst.essential | LogLevel.essential}.
	 */
	public sendPerformanceEvent(
		event: ITelemetryPerformanceEventExt,
		error?: unknown,
		logLevel?: typeof LogLevel.verbose | typeof LogLevel.info,
	): void {
		this.sendTelemetryEventCore(
			convertToBaseEvent(event, "performance"),
			error,
			event.category === "error" ? LogLevel.essential : (logLevel ?? LogLevel.essential),
		);
	}

	/**
	 * Prepares an event to be sent by this logger, by adding this logger's namespace and properties to it.
	 *
	 * @param event - the event to prepare.
	 * @param owned - whether no other code will use the event after this call, so it can be modified rather than copied.
	 * @returns The event if it is owned, otherwise a copy of it.
	 */
	protected prepareEvent(event: ITelemetryBaseEvent, owned = false): ITelemetryBaseEvent {
		const includeErrorProps = event.category === "error" || event.error !== undefined;
		const newEvent = owned ? event : copyEvent(event);
		if (this.namespace !== undefined) {
			newEvent.eventName = `${this.namespace}${TelemetryLogger.eventNamespaceSeparator}${newEvent.eventName}`;
		}
		return this.extendProperties(newEvent, includeErrorProps);
	}

	private extendProperties<
		T extends ITelemetryLoggerPropertyBag = ITelemetryLoggerPropertyBag,
	>(toExtend: T, includeErrorProps: boolean): T {
		if (this.properties) {
			extendWithPropertyBag(toExtend, this.properties.all);
			if (includeErrorProps) {
				extendWithPropertyBag(toExtend, this.properties.error);
			}
		}
		return toExtend;
	}
}

function toEitherTelemetryLoggerExt(
	logger: TelemetryLoggerExt,
): TelemetryLoggerExt & ITelemetryLoggerExt {
	return logger as TelemetryLoggerExt & ITelemetryLoggerExt;
}

/**
 * Create a child logger based on the provided props object.
 *
 * @remarks
 * Passing in no props object (i.e. undefined) will return a logger that is effectively a no-op.
 *
 * @param props - logger is the base logger the child will log to after it's processing, namespace will be prefixed to all event names, properties are default properties that will be applied events.
 *
 * @internal
 *
 * @privateRemarks
 * Return type is both TelemetryLoggerExt and ITelemetryLoggerExt to allow for
 * easier internal usage without needing to type erase or un-type-erase the
 * logger.
 *
 * If always creating a child logger for direct external exposure, consider
 * using {@link createChildLogger} from /legacy API instead, which returns
 * exactly an {@link ITelemetryLoggerExt}.
 */
export function createChildLogger(props?: {
	logger?: ITelemetryBaseLogger | undefined;
	namespace?: string;
	properties?: ITelemetryLoggerPropertyBags;
}): TelemetryLoggerExt & ITelemetryLoggerExt {
	return toEitherTelemetryLoggerExt(
		ChildLogger.create(props?.logger, props?.namespace, props?.properties),
	);
}

/**
 * ChildLogger class contains various helper telemetry methods,
 * encoding in one place schemas for various types of Fluid telemetry events.
 * Creates sub-logger that appends properties to all events.
 */
export class ChildLogger extends TelemetryLogger {
	/**
	 * Create child logger
	 * @param baseLogger - Base logger to use to output events. If undefined, proper child logger
	 * is created, but it does not send telemetry events anywhere.
	 * @param namespace - Telemetry event name prefix to add to all events
	 * @param properties - Base properties to add to all events
	 */
	public static create(
		baseLogger: ITelemetryBaseLogger | undefined,
		namespace: string | undefined,
		properties?: ITelemetryLoggerPropertyBags,
	): TelemetryLogger {
		// if we are creating a child of a child, rather than nest, which will increase
		// the callstack overhead, just generate a new logger that includes everything from the previous
		if (baseLogger instanceof ChildLogger) {
			const combinedProperties: ITelemetryLoggerPropertyBags = {};
			const baseProperties = baseLogger.properties;
			const all = mergePropertyBags(baseProperties?.all, properties?.all);
			if (all !== undefined) {
				combinedProperties.all = all;
			}
			const error = mergePropertyBags(baseProperties?.error, properties?.error);
			if (error !== undefined) {
				combinedProperties.error = error;
			}

			const combinedNamespace =
				baseLogger.namespace === undefined
					? namespace
					: namespace === undefined
						? baseLogger.namespace
						: `${baseLogger.namespace}${TelemetryLogger.eventNamespaceSeparator}${namespace}`;

			const child = new ChildLogger(
				baseLogger.baseLogger,
				combinedNamespace,
				combinedProperties,
			);

			if (!loggerIsMonitoringContext(child) && loggerIsMonitoringContext(baseLogger)) {
				mixinMonitoringContext(child, baseLogger.config);
			}
			return child;
		}

		return new ChildLogger(baseLogger ?? { send(): void {} }, namespace, properties);
	}

	private constructor(
		protected readonly baseLogger: ITelemetryBaseLogger,
		namespace: string | undefined,
		properties: ITelemetryLoggerPropertyBags | undefined,
	) {
		super(namespace, properties);

		// propagate the monitoring context
		if (loggerIsMonitoringContext(baseLogger)) {
			mixinMonitoringContext(this, baseLogger.config);
		}
	}

	/**
	 * The implementation of {@link ChildLogger.send} in this class, used to detect whether it has been replaced.
	 */
	// eslint-disable-next-line @typescript-eslint/unbound-method -- Only compared by identity, never called.
	private static readonly classSend = ChildLogger.prototype.send;

	public get minLogLevel(): LogLevel | undefined {
		return this.baseLogger.minLogLevel;
	}

	private shouldFilterOutEvent(event: ITelemetryBaseEvent, logLevel?: LogLevel): boolean {
		const eventLogLevel = logLevel ?? LogLevel.essential;
		const configLogLevel = this.baseLogger.minLogLevel ?? LogLevel.info;
		// Filter out in case event log level is below what is wanted in config.
		return eventLogLevel < configLogLevel;
	}

	/**
	 * Send an event with the logger
	 *
	 * @param event - the event to send
	 * @param logLevel - the level of the log
	 */
	public send(event: ITelemetryBaseEvent, logLevel?: LogLevel): void {
		this.sendCore(event, logLevel, false);
	}

	protected override sendOwnedEvent(event: ITelemetryBaseEvent, logLevel: LogLevel): void {
		// If send has been replaced, for example by a test spy, it must still see the event.
		if (this.send === ChildLogger.classSend) {
			this.sendCore(event, logLevel, true);
		} else {
			this.send(event, logLevel);
		}
	}

	private sendCore(
		event: ITelemetryBaseEvent,
		logLevel: LogLevel | undefined,
		owned: boolean,
	): void {
		if (this.shouldFilterOutEvent(event, logLevel)) {
			return;
		}
		// The prepared event is either owned or a new copy, so no other code uses it after this call.
		TelemetryLogger.sendOwnedEventTo(
			this.baseLogger,
			this.prepareEvent(event, owned),
			logLevel ?? LogLevel.essential,
		);
	}
}

/**
 * Input properties for {@link createMultiSinkLogger}.
 *
 * @internal
 */
export interface MultiSinkLoggerProperties {
	/**
	 * Will be prefixed to all event names.
	 */
	namespace?: string;

	/**
	 * Default properties that will be applied to all events flowing through this logger.
	 */
	properties?: ITelemetryLoggerPropertyBags;

	/**
	 * The base loggers that this logger will forward the logs to, after it processes them.
	 */
	loggers?: (ITelemetryBaseLogger | undefined)[];

	/**
	 * Loggers which only read events while they are being sent, never modifying them or keeping references to them.
	 *
	 * @remarks
	 * Events are sent to these loggers before {@link MultiSinkLoggerProperties.loggers}.
	 * This lets the last logger modify the event rather than copy it, as no other logger can observe the changes.
	 */
	readonlyLoggers?: (ITelemetryBaseLogger | undefined)[];

	/**
	 * If true, the logger will attempt to copy the custom properties (if they are of a known type, i.e. one from this package) of all the base loggers passed to it, to apply them itself to logs that flow through.
	 */
	tryInheritProperties?: true;
}

/**
 * Create a logger which logs to multiple other loggers based on the provided props object.
 *
 * @internal
 */
export function createMultiSinkLogger(props: MultiSinkLoggerProperties): TelemetryLoggerExt {
	return new MultiSinkLogger(
		props.namespace,
		props.properties,
		props.loggers?.filter((l): l is ITelemetryBaseLogger => l !== undefined),
		props.tryInheritProperties,
		props.readonlyLoggers?.filter((l): l is ITelemetryBaseLogger => l !== undefined),
	);
}

/**
 * Multi-sink logger
 * Takes multiple ITelemetryBaseLogger objects (sinks) and logs all events into each sink
 */
export class MultiSinkLogger extends TelemetryLogger {
	protected loggers: ITelemetryBaseLogger[];
	// This is minimum of minLlogLevel of all loggers.
	private _minLogLevelOfAllLoggers: LogLevel;
	/**
	 * The number of loggers at the start of {@link MultiSinkLogger.loggers} which never modify or retain events.
	 */
	private readonly readonlyLoggerCount: number;

	/**
	 * Create multiple sink logger (i.e. logger that sends events to multiple sinks)
	 * @param namespace - Telemetry event name prefix to add to all events
	 * @param properties - Base properties to add to all events
	 * @param loggers - The list of loggers to use as sinks
	 * @param tryInheritProperties - Will attempted to copy those loggers properties to this loggers if they are of a known type e.g. one from this package
	 * @param readonlyLoggers - Sinks which never modify or retain events, to send events to before `loggers`
	 */
	public constructor(
		namespace?: string,
		properties?: ITelemetryLoggerPropertyBags,
		sinks: ITelemetryBaseLogger[] = [],
		tryInheritProperties?: true,
		readonlyLoggers: ITelemetryBaseLogger[] = [],
	) {
		const loggers = readonlyLoggers.length === 0 ? sinks : [...readonlyLoggers, ...sinks];
		let realProperties = properties === undefined ? undefined : { ...properties };
		if (tryInheritProperties === true) {
			const merge = (realProperties ??= {});
			loggers
				.filter((l): l is this => l instanceof TelemetryLogger)
				.map((l) => l.properties ?? {})
				// eslint-disable-next-line unicorn/no-array-for-each
				.forEach((cv) => {
					// eslint-disable-next-line unicorn/no-array-for-each
					Object.keys(cv).forEach((k) => {
						// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
						merge[k] = { ...cv[k], ...merge?.[k] };
					});
				});
		}

		super(namespace, realProperties);
		this.loggers = loggers;
		this.readonlyLoggerCount = readonlyLoggers.length;
		this._minLogLevelOfAllLoggers = LogLevel.info;
		this.calculateMinLogLevel();
	}

	public get minLogLevel(): LogLevel {
		return this._minLogLevelOfAllLoggers;
	}

	private calculateMinLogLevel(): void {
		if (this.loggers.length > 0) {
			const logLevels: LogLevel[] = [];
			for (const logger of this.loggers) {
				logLevels.push(logger.minLogLevel ?? LogLevel.info);
			}
			this._minLogLevelOfAllLoggers = Math.min(...logLevels) as LogLevel;
		}
	}

	/**
	 * Add logger to send all events to
	 * @param logger - Logger to add
	 */
	public addLogger(logger?: ITelemetryBaseLogger): void {
		if (logger !== undefined && logger !== null) {
			this.loggers.push(logger);
			// Update in case the logLevel of added logger is less than the current.
			this.calculateMinLogLevel();
		}
	}

	/**
	 * Send an event to the loggers
	 *
	 * @param event - the event to send to all the registered logger
	 * @param logLevel - the level of the log
	 */
	public send(event: ITelemetryBaseEvent, logLevel?: LogLevel): void {
		this.sendToLoggers(this.prepareEvent(event), logLevel);
	}

	/**
	 * The implementation of {@link MultiSinkLogger.send} in this class, used to detect whether it has been replaced.
	 */
	// eslint-disable-next-line @typescript-eslint/unbound-method -- Only compared by identity, never called.
	private static readonly classSend = MultiSinkLogger.prototype.send;

	protected override sendOwnedEvent(event: ITelemetryBaseEvent, logLevel: LogLevel): void {
		// If send has been overridden or replaced, for example by a test spy, it must still see the event.
		if (this.send === MultiSinkLogger.classSend) {
			this.sendToLoggers(this.prepareEvent(event, true), logLevel);
		} else {
			this.send(event, logLevel);
		}
	}

	/**
	 * Sends an event which this logger owns to all of its loggers.
	 */
	private sendToLoggers(newEvent: ITelemetryBaseEvent, logLevel: LogLevel | undefined): void {
		const loggers = this.loggers;
		const level = logLevel ?? LogLevel.essential;
		const last = loggers.length - 1;
		// Each logger is sent the same event, so the loggers before the last do not own it.
		for (let i = 0; i < last; i++) {
			loggers[i]?.send(newEvent, level);
		}
		const lastLogger = loggers[last];
		if (lastLogger === undefined) {
			return;
		}
		// If every earlier logger neither modifies nor retains the event, nothing can observe the last logger's changes to it.
		if (last <= this.readonlyLoggerCount) {
			TelemetryLogger.sendOwnedEventTo(lastLogger, newEvent, level);
		} else {
			lastLogger.send(newEvent, level);
		}
	}
}

/**
 * Describes what events {@link PerformanceEvent} should log.
 *
 * @remarks
 * By default, all events are logged, but the client can override this behavior.
 *
 * For example, there is rarely a need to record a start event, as we're really after
 * success / failure tracking, including duration (on success).
 *
 * @internal
 */
export interface IPerformanceEventMarkers {
	start?: true;
	end?: true;
	cancel?: "generic" | "error"; // tells whether to issue "generic" or "error" category cancel event
	/**
	 * If specified, _end events whose duration is greater than this threshold are logged as essential.
	 */
	endEventEssentialDurationThresholdMs?: number;
}

/**
 * Helper class to log performance events.
 *
 * @internal
 */
export class PerformanceEvent {
	/**
	 * Creates an instance of {@link PerformanceEvent} and starts measurements
	 * @param logger - the logger to be used for publishing events
	 * @param event - the logging event details which will be published with the performance measurements
	 * @param markers - See {@link IPerformanceEventMarkers}
	 * @param recordHeapSize - whether or not to also record memory performance
	 * @param emitLogs - should this instance emit logs. If set to false, logs will not be emitted to the logger,
	 * but measurements will still be performed and any specified markers will be generated.
	 * @param logLevel - optional {@link LogLevel} for events emitted by this performance event.
	 * If unspecified, {@link @fluidframework/core-interfaces#LogLevelConst.essential | LogLevel.essential} will be used.
	 * @returns An instance of {@link PerformanceEvent}
	 */
	public static start(
		logger: TelemetryLoggerExt | ITelemetryLoggerExt,
		event: ITelemetryGenericEventExt,
		markers?: IPerformanceEventMarkers,
		emitLogs: boolean = true,
		logLevel?: typeof LogLevel.verbose | typeof LogLevel.info,
	): PerformanceEvent {
		return new PerformanceEvent(
			extractTelemetryLoggerExt(logger),
			event,
			markers,
			emitLogs,
			logLevel,
		);
	}

	/**
	 * Measure a synchronous task
	 * @param logger - the logger to be used for publishing events
	 * @param event - the logging event details which will be published with the performance measurements
	 * @param callback - the task to be executed and measured
	 * @param markers - See {@link IPerformanceEventMarkers}
	 * @param sampleThreshold - events with the same name and category will be sent to the logger
	 * only when we hit this many executions of the task. If unspecified, all events will be sent.
	 * @param logLevel - optional {@link LogLevel} for events emitted by this performance event.
	 * If unspecified, {@link @fluidframework/core-interfaces#LogLevelConst.essential | LogLevel.essential} will be used.
	 * @returns The results of the executed task
	 *
	 * @remarks Note that if the "same" event (category + eventName) would be emitted by different
	 * tasks (`callback`), `sampleThreshold` is still applied only based on the event's category + eventName,
	 * so executing either of the tasks will increase the internal counter and they
	 * effectively "share" the sampling rate for the event.
	 */
	public static timedExec<T>(
		logger: TelemetryLoggerExt,
		event: ITelemetryGenericEventExt,
		callback: (event: PerformanceEvent) => T,
		markers?: IPerformanceEventMarkers,
		sampleThreshold: number = 1,
		logLevel?: typeof LogLevel.verbose | typeof LogLevel.info,
	): T {
		const perfEvent = PerformanceEvent.start(
			logger,
			event,
			markers,
			PerformanceEvent.#shouldReport(event, sampleThreshold),
			logLevel,
		);
		try {
			const ret = callback(perfEvent);
			perfEvent.#autoEnd();
			return ret;
		} catch (error) {
			perfEvent.cancel(undefined, error);
			throw error;
		}
	}

	/**
	 * Measure an asynchronous task
	 * @param logger - the logger to be used for publishing events
	 * @param event - the logging event details which will be published with the performance measurements
	 * @param callback - the task to be executed and measured
	 * @param markers - See {@link IPerformanceEventMarkers}
	 * @param recordHeapSize - whether or not to also record memory performance
	 * @param sampleThreshold - events with the same name and category will be sent to the logger
	 * only when we hit this many executions of the task. If unspecified, all events will be sent.
	 * @param logLevel - optional {@link LogLevel} for events emitted by this performance event.
	 * If unspecified, {@link @fluidframework/core-interfaces#LogLevelConst.essential | LogLevel.essential} will be used.
	 * @returns The results of the executed task
	 *
	 * @remarks Note that if the "same" event (category + eventName) would be emitted by different
	 * tasks (`callback`), `sampleThreshold` is still applied only based on the event's category + eventName,
	 * so executing either of the tasks will increase the internal counter and they
	 * effectively "share" the sampling rate for the event.
	 */
	public static async timedExecAsync<T>(
		logger: TelemetryLoggerExt | ITelemetryLoggerExt,
		event: ITelemetryGenericEventExt,
		callback: (event: PerformanceEvent) => Promise<T>,
		markers?: IPerformanceEventMarkers,
		sampleThreshold: number = 1,
		logLevel?: typeof LogLevel.verbose | typeof LogLevel.info,
	): Promise<T> {
		const perfEvent = PerformanceEvent.start(
			logger,
			event,
			markers,
			PerformanceEvent.#shouldReport(event, sampleThreshold),
			logLevel,
		);
		try {
			const ret = await callback(perfEvent);
			perfEvent.#autoEnd();
			return ret;
		} catch (error) {
			perfEvent.cancel(undefined, error);
			throw error;
		}
	}

	public get duration(): number {
		return performanceNow() - this.startTime;
	}

	private event: ITelemetryGenericEventExt | undefined;
	private readonly startTime = performanceNow();
	private startMark: string | undefined;

	private constructor(
		private readonly logger: TelemetryLoggerExt,
		event: ITelemetryGenericEventExt,
		private readonly markers: IPerformanceEventMarkers = { end: true, cancel: "generic" },
		private readonly emitLogs: boolean = true,
		private readonly logLevel: typeof LogLevel.verbose | typeof LogLevel.info | undefined,
	) {
		this.event = { ...event };
		if (this.markers.start) {
			this.reportEvent("start");
		}

		try {
			if (
				typeof window === "object" &&
				window?.performance?.mark !== undefined &&
				window?.performance?.mark !== null
			) {
				const startMark = `${event.eventName}-start`;
				window.performance.mark(startMark);
				this.startMark = startMark;
			}
		} catch {
			// Diagnostic performance marking and measurement failures must not change the operation's outcome.
		}
	}

	public reportProgress(
		props?: ITelemetryPropertiesExt,
		eventNameSuffix: string = "update",
	): void {
		this.reportEvent(eventNameSuffix, props);
	}

	#autoEnd(): void {
		// Event might have been cancelled or ended in the callback
		if (this.event && this.markers.end) {
			this.reportEvent("end");
		}
		this.performanceEndMark();

		// To prevent the event from being reported again later
		this.event = undefined;
	}

	public end(props?: ITelemetryPropertiesExt): void {
		this.reportEvent("end", props);
		this.performanceEndMark();

		// To prevent the event from being reported again later
		this.event = undefined;
	}

	private performanceEndMark(): void {
		const startMark = this.startMark;
		this.startMark = undefined;
		if (startMark !== undefined && this.event) {
			try {
				const endMark = `${this.event.eventName}-end`;
				window.performance.mark(endMark);
				window.performance.measure(`${this.event.eventName}`, startMark, endMark);
			} catch {
				// Diagnostic performance marking and measurement failures must not change the operation's outcome.
			}
		}
	}

	public cancel(props?: ITelemetryPropertiesExt, error?: unknown): void {
		if (this.markers.cancel !== undefined) {
			this.reportEvent("cancel", { category: this.markers.cancel, ...props }, error);
		}

		// To prevent the event from being reported again later
		this.event = undefined;
	}

	/**
	 * Report the event, if it hasn't already been reported.
	 */
	public reportEvent(
		eventNameSuffix: string,
		props?: ITelemetryPropertiesExt,
		error?: unknown,
	): void {
		// If the caller invokes cancel or end directly inside the callback for timedExec[Async],
		// then it's possible to come back through reportEvent twice.  Only the first time counts.
		if (!this.event) {
			return;
		}

		if (!this.emitLogs) {
			return;
		}

		const event: ITelemetryPerformanceEventExt = { ...this.event, ...props };
		event.eventName = `${event.eventName}_${eventNameSuffix}`;
		if (eventNameSuffix !== "start") {
			event.duration = this.duration;
		}

		this.logger.sendPerformanceEvent(event, error, this.getLogLevel(eventNameSuffix, event));
	}

	/**
	 * Get the LogLevel for performance events.
	 * @param eventNameSuffix - The suffix of the event name.
	 * @param event - The telemetry performance event.
	 * @returns The log level for the event.
	 *
	 */
	private getLogLevel(
		eventNameSuffix: string,
		event: ITelemetryPerformanceEventExt,
	): typeof LogLevel.verbose | typeof LogLevel.info | undefined {
		if (eventNameSuffix === "cancel") {
			// 	When undefined is returned, the LogLevel will be set to LogLevel.essential. See ChildLogger.send
			return undefined;
		}

		if (
			eventNameSuffix === "end" &&
			event.duration !== undefined &&
			this.markers.endEventEssentialDurationThresholdMs !== undefined &&
			event.duration > this.markers.endEventEssentialDurationThresholdMs
		) {
			// When undefined is returned, the LogLevel will be set to LogLevel.essential. See ChildLogger.send
			return undefined;
		}

		return this.logLevel;
	}

	static readonly #eventHits = new Map<string, number>();
	static #shouldReport(event: ITelemetryGenericEventExt, sampleThreshold: number): boolean {
		const eventKey = `.${event.category}.${event.eventName}`;
		const hitCount = PerformanceEvent.#eventHits.get(eventKey) ?? 0;
		PerformanceEvent.#eventHits.set(eventKey, hitCount >= sampleThreshold ? 1 : hitCount + 1);
		return hitCount % sampleThreshold === 0;
	}
}

/**
 * Takes in an event object, and converts all of its values to a basePropertyType.
 * In the case of an invalid property type, the value will be converted to an error string.
 * @param event - Event with fields you want to stringify.
 * @param defaultCategory - Category to use if the event does not specify one.
 */
function convertToBaseEvent(
	event: ITelemetryGenericEventExt | ITelemetryPerformanceEventExt | ITelemetryEventExt,
	defaultCategory: TelemetryEventCategory,
): ITelemetryBaseEvent {
	const newEvent: ITelemetryBaseEvent = {
		category: event.category ?? defaultCategory,
		eventName: event.eventName,
	};
	for (const key of Object.keys(event)) {
		// Assigning "__proto__" would set the prototype of the new event rather than add a property to it,
		// and the new event may be sent to loggers as is.
		if (key !== "category" && key !== "eventName" && key !== "__proto__") {
			newEvent[key] = convertToBasePropertyType(event[key]);
		}
	}
	return newEvent;
}

/**
 * Creates a shallow copy of the own enumerable properties of the given event.
 *
 * @remarks
 * This is equivalent to `{ ...event }`, but is significantly faster for events with many properties.
 * Such events are typically in V8's dictionary mode, for which object spread takes a slow generic path.
 */
function copyEvent(event: ITelemetryBaseEvent): ITelemetryBaseEvent {
	const copy = {} as unknown as ITelemetryBaseEvent;
	for (const key of Object.keys(event)) {
		if (key === "__proto__") {
			// Plain assignment would invoke the Object.prototype.__proto__ setter rather than create a property.
			Object.defineProperty(copy, key, {
				value: event[key],
				writable: true,
				enumerable: true,
				configurable: true,
			});
		} else {
			copy[key] = event[key];
		}
	}
	for (const symbol of Object.getOwnPropertySymbols(event)) {
		if (Object.prototype.propertyIsEnumerable.call(event, symbol)) {
			(copy as unknown as Record<symbol, unknown>)[symbol] = (
				event as unknown as Record<symbol, unknown>
			)[symbol];
		}
	}
	return copy;
}

/**
 * Merges two property bags into a new one, where the properties of the second take precedence.
 * @remarks
 * The result is always a new object, so it does not change if the caller later modifies either of the bags it was merged from.
 * @returns The merged property bag, or undefined if both are undefined.
 */
function mergePropertyBags(
	first: ITelemetryLoggerPropertyBag | undefined,
	second: ITelemetryLoggerPropertyBag | undefined,
): ITelemetryLoggerPropertyBag | undefined {
	if (first === undefined) {
		return second === undefined ? undefined : { ...second };
	}
	return second === undefined ? { ...first } : { ...first, ...second };
}

/**
 * Adds the properties from the given property bag to the event, for keys that are not already defined on the event.
 * Function values are treated as getters and invoked to get the value; undefined values are skipped.
 */
function extendWithPropertyBag(
	event: ITelemetryLoggerPropertyBag,
	properties: ITelemetryLoggerPropertyBag | undefined,
): void {
	if (properties === undefined) {
		return;
	}
	for (const key of Object.keys(properties)) {
		const getterOrValue = properties[key];
		if (event[key] !== undefined) {
			continue;
		}
		// If this throws, hopefully it is handled elsewhere
		const value = typeof getterOrValue === "function" ? getterOrValue() : getterOrValue;
		if (value !== undefined) {
			event[key] = value;
		}
	}
}

/**
 * Takes in value, and does one of 4 things.
 * if value is of primitive type - returns the original value.
 * If the value is a flat array or object - returns a stringified version of the array/object.
 * If the value is an object of type Tagged<TelemetryBaseEventPropertyType> - returns the object
 * with its values recursively converted to base property Type.
 * If none of these cases are reached - returns an error string
 * @param x - value passed in to convert to a base property type
 */
export function convertToBasePropertyType(
	x: TelemetryEventPropertyTypeExt | Tagged<TelemetryEventPropertyTypeExt>,
): TelemetryBaseEventPropertyType | Tagged<TelemetryBaseEventPropertyType> {
	return isTaggedTelemetryPropertyValue(x)
		? {
				value: convertToBasePropertyTypeUntagged(x.value),
				tag: x.tag,
			}
		: convertToBasePropertyTypeUntagged(x);
}

function convertToBasePropertyTypeUntagged(
	x: TelemetryEventPropertyTypeExt,
): TelemetryBaseEventPropertyType {
	switch (typeof x) {
		case "string":
		case "number":
		case "boolean":
		case "undefined": {
			return x;
		}
		case "object": {
			// We assume this is an array or flat object based on the input types
			return JSON.stringify(x);
		}
		default: {
			// should never reach this case based on the input types
			console.error(
				`convertToBasePropertyTypeUntagged: INVALID PROPERTY (typed as ${typeof x})`,
			);
			return `INVALID PROPERTY (typed as ${typeof x})`;
		}
	}
}

/**
 * Tags all given `values` with the same `tag`.
 *
 * @param tag - The tag with which all `values` will be annotated.
 * @param values - The values to be tagged.
 *
 * @remarks
 * It supports properties of type {@link @fluidframework/core-interfaces#TelemetryBaseEventPropertyType},
 * as well as callbacks that return that type.
 *
 * @example Sample usage
 * ```typescript
 * {
 * 	// ...Other properties being added to a telemetry event
 * 	...tagData("someTag", {foo: 1, bar: 2}),
 * 	// ...
 * }
 * ```
 * This will result in `foo` and `bar` added to the event with their values tagged.
 *
 * @internal
 */
export const tagData = <
	T extends TelemetryDataTag,
	V extends Record<
		string,
		TelemetryBaseEventPropertyType | (() => TelemetryBaseEventPropertyType)
	>,
>(
	tag: T,
	values: V,
): {
	[P in keyof V]:
		| (V[P] extends () => TelemetryBaseEventPropertyType
				? () => {
						value: ReturnType<V[P]>;
						tag: T;
					}
				: {
						value: Exclude<V[P], undefined>;
						tag: T;
					})
		| (V[P] extends undefined ? undefined : never);
} =>
	// eslint-disable-next-line @typescript-eslint/no-unsafe-return
	Object.entries(values)
		.filter((e) => e[1] !== undefined)
		// eslint-disable-next-line unicorn/no-array-reduce
		.reduce((pv, cv) => {
			const [key, value] = cv;
			// The ternary form is less legible in this case.
			// eslint-disable-next-line unicorn/prefer-ternary
			if (typeof value === "function") {
				pv[key] = () => {
					return { tag, value: value() };
				};
			} else {
				pv[key] = { tag, value };
			}
			return pv;
		}, {}) as ReturnType<typeof tagData>;

/**
 * Tags all provided `values` as {@link TelemetryDataTag.CodeArtifact}.
 *
 * @param values - The values to be tagged.
 *
 * @remarks
 * It supports properties of type {@link @fluidframework/core-interfaces#TelemetryBaseEventPropertyType},
 * as well as callbacks that return that type.
 *
 * Note: for identifiers or other metadata derived from a DDS's schema (e.g. SharedTree schema
 * identifiers), use {@link tagSchemaArtifacts} instead.
 *
 * @example Sample usage
 * ```typescript
 * {
 * 	// ...Other properties being added to a telemetry event
 * 	...tagCodeArtifacts("someTag", {foo: 1, bar: 2}),
 * 	// ...
 * }
 * ```
 * This will result in `foo` and `bar` added to the event with their values tagged as {@link TelemetryDataTag.CodeArtifact}.
 *
 * @see {@link tagData}
 *
 * @internal
 */
export const tagCodeArtifacts = <
	T extends Record<
		string,
		TelemetryBaseEventPropertyType | (() => TelemetryBaseEventPropertyType)
	>,
>(
	values: T,
): {
	[P in keyof T]:
		| (T[P] extends () => TelemetryBaseEventPropertyType
				? () => {
						value: ReturnType<T[P]>;
						tag: TelemetryDataTag.CodeArtifact;
					}
				: {
						value: Exclude<T[P], undefined>;
						tag: TelemetryDataTag.CodeArtifact;
					})
		| (T[P] extends undefined ? undefined : never);
} => tagData<TelemetryDataTag.CodeArtifact, T>(TelemetryDataTag.CodeArtifact, values);

/**
 * Tags all provided `values` as {@link TelemetryDataTag.SchemaArtifact}.
 *
 * @param values - The values to be tagged.
 *
 * @remarks
 * It supports properties of type {@link @fluidframework/core-interfaces#TelemetryBaseEventPropertyType},
 * as well as callbacks that return that type.
 *
 * @example Sample usage
 * ```typescript
 * {
 * 	// ...Other properties being added to a telemetry event
 * 	...tagSchemaArtifacts({ nodeType: node.type }),
 * 	// ...
 * }
 * ```
 * This will result in `foo` and `bar` added to the event with their values tagged as {@link TelemetryDataTag.SchemaArtifact}.
 *
 * @see {@link tagData}
 *
 * @internal
 */
export const tagSchemaArtifacts = <
	T extends Record<
		string,
		TelemetryBaseEventPropertyType | (() => TelemetryBaseEventPropertyType)
	>,
>(
	values: T,
): {
	[P in keyof T]:
		| (T[P] extends () => TelemetryBaseEventPropertyType
				? () => {
						value: ReturnType<T[P]>;
						tag: TelemetryDataTag.SchemaArtifact;
					}
				: {
						value: Exclude<T[P], undefined>;
						tag: TelemetryDataTag.SchemaArtifact;
					})
		| (T[P] extends undefined ? undefined : never);
} => tagData<TelemetryDataTag.SchemaArtifact, T>(TelemetryDataTag.SchemaArtifact, values);
