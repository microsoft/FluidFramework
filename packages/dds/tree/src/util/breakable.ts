/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { assert } from "@fluidframework/core-utils/internal";
import { usageError, type TelemetryLoggerExt } from "@fluidframework/telemetry-utils/internal";

/**
 * An object which can enter a "broken" state where trying to use it is a UsageError.
 * @remarks
 * Use {@link WithBreakable} to apply this to another object.
 *
 * A common pattern is to pass a single breaker to all code which shares mutable state and thus could be put into an invalidate state together.
 * Thus a breaker often represents a scope for or dependency on mutable state which also forms a scope for fault isolation.
 * As such a scope can have issues (if it couldn't it would need a breaker), an optional {@link Breakable.logger} is included which can be used to log telemetry within this scope.
 * @sealed
 */
export class Breakable {
	private brokenBy?: Error;

	/**
	 * Whether an error has put this object into a broken state.
	 */
	public get isBroken(): boolean {
		return this.brokenBy !== undefined;
	}

	public constructor(
		/**
		 * A name for a given breakable scope.
		 * @remarks
		 * This is useful for documenting the semantics of a given Breakable and when inspecting things in the debugger, but is currently otherwise unused.
		 */
		private readonly name: string,
		/**
		 * Optional logger for telemetry.
		 * @remarks
		 * When provided, subsystems that have access to a Breakable can use this logger to emit telemetry
		 * without requiring additional plumbing of a logger which also corresponds to the same scope/context of this Breakable.
		 *
		 * Currently, Breakable itself does not eagerly log breakages into the logger, but we may want to change that in the future.
		 * Instead it is assumed that fatal errors will result in exceptions logged through other means,
		 * and the logger here is exposed for users of breaker to log telemetry as desired (for example reporting non-fatal errors or other telemetry).
		 */
		public readonly logger?: TelemetryLoggerExt,
	) {}

	/**
	 * Throws if this object is in the broken state.
	 * @remarks
	 * Can use {@link throwIfBroken} to apply this to a method.
	 */
	public use(
		message: (brokenBy: Error) => string = (brokenBy) =>
			`Invalid use of ${this.name} after it was put into an invalid state by another error.\nOriginal Error:\n${brokenBy}`,
	): void {
		const originalError = this.brokenBy;
		if (originalError !== undefined) {
			const error = usageError(0xecd /* Cannot use the tree after an earlier failure. */, () =>
				message(originalError),
			);

			// This "cause" field is added in ES2022, but using it even without that built in support, it is still helpful.
			// See https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error/cause
			// TODO: remove this cast when targeting ES2022 lib or later.
			(error as { cause?: unknown }).cause =
				(this.brokenBy as { cause?: unknown }).cause ?? this.brokenBy;

			throw error;
		}
	}

	/**
	 * Puts this object into the broken state, and throws an error.
	 *
	 * @throws If already broken by a different error, throws a UsageError, otherwise throws `brokenBy`.
	 */
	public break(brokenBy: Error): never {
		// If already broken by this error, let it bubble up without rethrowing a modified version.
		// This prevents internal errors like asserts getting rethrown as different errors when wrapped with multiple call to `{@link Breakable.run}` or `{@link breakingMethod}`.
		if (this.brokenBy !== brokenBy) {
			this.use();
			this.brokenBy = brokenBy;
		}
		throw brokenBy;
	}

	/**
	 * {@link Breakable.break}, except tolerates `unknown` to be more easily used by catch blocks.
	 * @privateRemarks
	 * If there is a use-case, this should be made public.
	 */
	private rethrowCaught(brokenBy: unknown): never {
		if (brokenBy instanceof Error) {
			this.break(brokenBy);
		}
		this.break(
			new Error(`Non-error thrown breaking ${this.name}. Thrown value: "${brokenBy}"`),
		);
	}

	/**
	 * Runs code which should break the object if it throws.
	 * @remarks
	 * Like {@link Breakable.use}, this also throws if already broken.
	 * Any exceptions this catches are re-thrown.
	 * Can use {@link breakingMethod} to apply this to a method.
	 *
	 * If `breaker` returns a Promise, the breakable is also broken if that Promise rejects, and the broken state is rechecked when it resolves:
	 * if the breakable was put into a broken state during the async operation (by some other code path), the resolved value is discarded and the returned Promise rejects with a {@link @fluidframework/telemetry-utils#UsageError}.
	 *
	 * This does not serialize concurrent runs: a synchronous run invoked while an async run is in flight will execute immediately, and is only blocked if the breakable is already broken.
	 * Detection of an async result uses `instanceof Promise`, so custom Promise-like objects and Promises from other realms will be treated as synchronous results.
	 */
	public run<TResult>(breaker: () => TResult): TResult {
		this.use();
		try {
			const result = breaker();
			if (result instanceof Promise) {
				return result.then(
					(value: Awaited<TResult>) => {
						// If broken while process was running: this will throw instead of returning the value.
						this.use(
							(brokenBy) =>
								`${this.name} was put into a broken state during an async operation.\nOriginal Error:\n${brokenBy}`,
						);
						return value;
					},
					(error: unknown) => this.rethrowCaught(error),
				) as TResult;
			}
			return result;
		} catch (error: unknown) {
			this.rethrowCaught(error);
		}
	}

	/**
	 * Clears the existing broken state.
	 * @remarks
	 * This is rarely safe to to: it is only ok when all objects using this breaker are known to not have been left in an invalid state.
	 * This is pretty much only safe in tests which just were checking a specific error was thrown, and which know that error closepath is actually exception safe.
	 */
	public clearError(): void {
		assert(this.brokenBy !== undefined, 0x9b6 /* No error to clear */);
		this.brokenBy = undefined;
	}
}

/**
 * Marks an object as being able to be in a broken state (unknown/unspecified/broken state due to unhandled exception).
 * @remarks
 * See decorators {@link breakingMethod} and {@link throwIfBroken} for ease of use.
 */
export interface WithBreakable {
	/**
	 * The breaker for this object.
	 * @remarks
	 * If this `breaker` is in the broken state, the `WithBreakable` should be considered in a broken state.
	 */
	readonly breaker: Breakable;
}

/**
 * Decorator for methods which should break the object when they throw.
 * @remarks
 * This also throws if already broken like {@link throwIfBroken}.
 * See {@link Breakable.run} for details.
 *
 * This should be used on methods which modify data that could result in an unsupported/broken state if an exception is thrown while modifying.
 * It is ok for breakingMethods to call each-other.
 * @privateRemarks
 * Explicitly capturing the full `Target` type is necessary to make this work with generic methods with unknown numbers of type parameters.
 */
export function breakingMethod<
	Target extends ((...args: any[]) => unknown) & ((this: This, ...args: Args) => Return),
	This extends WithBreakable,
	Args extends never[],
	Return,
>(target: Target, context?: ClassMethodDecoratorContext<This, Target>): Target {
	function replacementMethod(this: This, ...args: Args): Return {
		if (this.breaker === undefined) {
			// This case is necessary for when wrapping methods which are invoked inside the constructor of the base class before `breaker` is set.
			// Since the constructor throwing does not return an object, failing to put it into a broken state is not too bad.
			// However when more than just the constructed object should be broken, this can result in missing a break.
			return target.call(this, ...args);
		}
		return this.breaker.run(() => {
			return target.call(this, ...args);
		});
	}
	markBreaker(replacementMethod);
	nameFunctionFrom(replacementMethod, target);
	return replacementMethod as Target;
}

/**
 * Decorator for methods which should throw if the object is in a broken state.
 * @remarks
 * This should be used on methods which read data that could be invalid when the object is broken.
 * @privateRemarks
 * Explicitly capturing the full `Target` type is necessary to make this work with generic methods with unknown numbers of type parameters.
 */
export function throwIfBroken<
	Target extends ((...args: any[]) => unknown) & ((this: This, ...args: Args) => Return),
	This extends WithBreakable,
	Args extends never[],
	Return,
>(target: Target, context: ClassMethodDecoratorContext<This, Target>): Target {
	function replacementMethod(this: This, ...args: Args): Return {
		this.breaker.use();
		return target.call(this, ...args);
	}
	markBreaker(replacementMethod);
	nameFunctionFrom(replacementMethod, target);
	return replacementMethod as Target;
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
type PossiblyNamedFunction = Function & { displayName?: undefined | string };

// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
function nameFunctionFrom(toName: Function, nameFrom: Function): void {
	(toName as PossiblyNamedFunction).displayName =
		(nameFrom as PossiblyNamedFunction).displayName ?? nameFrom.name;
}

const isBreakerSymbol: unique symbol = Symbol("isBreaker");

// Accepting any function like value is desired and safe here as this does not call the provided function.
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
function markBreaker(f: Function): void {
	(f as unknown as Record<typeof isBreakerSymbol, true>)[isBreakerSymbol] = true;
}

// Accepting any function like value is desired and safe here as this does not call the provided function.
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
function isBreaker(f: Function): boolean {
	return isBreakerSymbol in (f as unknown as Record<typeof isBreakerSymbol, true>);
}

/**
 * Decorator for classes which should break when their methods throw.
 * @remarks
 * Applies {@link breakingMethod} to all methods declared directly by class or its base classes.
 * Does not include those on derived classes.
 * Does not include getters or setters, or value properties.
 * Methods already marked as {@link breakingMethod} or {@link throwIfBroken} are unaffected.
 */
export function breakingClass<Target extends abstract new (...args: any[]) => WithBreakable>(
	target: Target,
	context: ClassDecoratorContext<Target>,
): Target {
	// This could extend target, but doing so adds an extra step in the prototype chain and makes the instances just show up as "DecoratedBreakable" in the debugger.
	const DecoratedBreakable = target;

	// Keep track of what keys we have seen (and already wrapped if needed).
	// Used to avoid rewrapping already wrapped properties.
	// Preloaded with "constructor" to avoid wrapping the constructor as there is no need to set the broken flag when the constructor throws and does not return an object.
	// Avoiding wrapping the constructor also avoids messing up the displayed name in the debugger.
	const doNotWrap: Set<string | symbol> = new Set(["constructor"]);

	let prototype: object | null = target.prototype as object;
	while (prototype !== null) {
		for (const key of Reflect.ownKeys(prototype)) {
			if (!doNotWrap.has(key)) {
				doNotWrap.add(key);
				const descriptor = Reflect.getOwnPropertyDescriptor(prototype, key);
				// Method
				if (
					descriptor !== undefined &&
					typeof descriptor.value === "function" &&
					!isBreaker(descriptor.value)
				) {
					// This does not affect the original class, see https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Object/getOwnPropertyDescriptor
					const method = descriptor.value as (...args: unknown[]) => unknown;
					descriptor.value = breakingMethod(method);
					Object.defineProperty(DecoratedBreakable.prototype, key, descriptor);
				}
			}
		}
		prototype = Reflect.getPrototypeOf(prototype);
	}

	return DecoratedBreakable;
}
