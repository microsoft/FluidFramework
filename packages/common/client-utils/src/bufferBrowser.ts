/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import * as base64js from "base64-js";

import { assert, debugAssert } from "@fluidframework/core-utils/internal";

import type {
	IsoBufferConstructor,
	IsoBufferEncoding,
	IsoBuffer as IsoBufferInterface,
} from "./buffer.js";

export type {
	IsoBufferConstructor,
	IsoBufferEncoding,
} from "./buffer.js";
/**
 * Minimal `Buffer` interface for our usages in the browser or Node.js environments.
 *
 * @internal
 *
 * @privateRemarks
 * This type is exported specifically from here to respect combo type+value of same name rules.
 */
export type IsoBuffer<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> =
	IsoBufferInterface<TArrayBuffer>;

/**
 * Converts a `Uint8Array` to a string of the provided encoding
 * Useful when the array might be an {@link (IsoBuffer:type)}.
 *
 * @param arr - The array to convert.
 * @param encoding - Optional target encoding; only "utf8" and "base64" are
 * supported, with "utf8" being default.
 * @returns The converted string.
 *
 * @internal
 */
export function Uint8ArrayToString(arr: Uint8Array, encoding?: IsoBufferEncoding): string {
	switch (encoding) {
		case "base64": {
			return base64js.fromByteArray(arr);
		}
		case "utf8":
		// eslint-disable-next-line unicorn/text-encoding-identifier-case -- this value is supported, just discouraged
		case "utf-8":
		case undefined: {
			return new TextDecoder().decode(arr);
		}
		default: {
			throw new Error("invalid/unsupported encoding");
		}
	}
}

/**
 * Converts a {@link https://en.wikipedia.org/wiki/Base64 | base64} or
 * {@link https://en.wikipedia.org/wiki/UTF-8 | utf-8} string to array buffer.
 *
 * @param encoding - The input string's encoding.
 *
 * @internal
 */
export const stringToBuffer = (input: string, encoding: IsoBufferEncoding): ArrayBuffer =>
	stringToUint8Array(input, encoding).buffer;

/**
 * Convert binary blob to string format
 *
 * @param blob - the binary blob
 * @param encoding - output string's encoding
 * @returns the blob in string format
 * @throws If `blob` is neither a `Uint8Array` nor an `ArrayBufferLike`.
 *
 * @internal
 */
export const bufferToString = (
	blob: ArrayBufferLike | Uint8Array,
	encoding: IsoBufferEncoding,
): string => {
	if (blob instanceof Uint8Array) {
		return Uint8ArrayToString(blob, encoding);
	}
	assertArrayBufferLike(blob);
	return Uint8ArrayToString(new Uint8Array(blob), encoding);
};

/**
 * Checks that an input narrowed to `ArrayBufferLike` is buffer-like at runtime.
 * Callers handle typed array views separately to respect their offset and length.
 */
function assertArrayBufferLike(obj: ArrayBufferLike): void {
	const maybe = obj as (Partial<ArrayBufferLike> & Partial<Uint8Array>) | undefined;
	assert(
		obj instanceof ArrayBuffer ||
			(typeof maybe === "object" &&
				maybe !== null &&
				typeof maybe.byteLength === "number" &&
				typeof maybe.slice === "function" &&
				maybe.byteOffset === undefined &&
				maybe.buffer === undefined),
		0xe8b /* Expected an ArrayBufferLike. */,
	);
}

/**
 * Minimal implementation of `Buffer` for our usages in the browser environment.
 *
 * @internal
 */
// eslint-disable-next-line @typescript-eslint/no-shadow -- Preserve the public constructor name at runtime.
export const IsoBuffer: IsoBufferConstructor = class IsoBuffer<
		TArrayBuffer extends ArrayBufferLike = ArrayBufferLike,
	>
	extends Uint8Array<TArrayBuffer>
	implements IsoBufferInterface<TArrayBuffer>
{
	public constructor(
		value: number | ArrayLike<number> | TArrayBuffer,
		byteOffset?: number,
		length?: number,
	) {
		super(value as TArrayBuffer, byteOffset, length);
	}

	public toString(encoding?: IsoBufferEncoding): string {
		return Uint8ArrayToString(this, encoding);
	}

	public static from(
		value: string,
		encoding?: IsoBufferEncoding,
	): IsoBufferInterface<ArrayBuffer>;
	public static from(value: Uint8Array): IsoBufferInterface<ArrayBuffer>;
	public static from<TFArrayBuffer extends ArrayBufferLike>(
		value: TFArrayBuffer,
		byteOffset?: number,
		length?: number,
	): IsoBufferInterface<TFArrayBuffer>;
	public static from<TFArrayBuffer extends ArrayBufferLike>(
		value: string | Uint8Array | TFArrayBuffer,
		encodingOrOffset?: IsoBufferEncoding | number,
		length?: number,
	): IsoBufferInterface<ArrayBufferLike> {
		if (typeof value === "string") {
			const view = stringToUint8Array(
				value,
				encodingOrOffset as IsoBufferEncoding | undefined,
			);
			return new IsoBuffer(view.buffer, view.byteOffset, view.byteLength);
		}
		if (value instanceof Uint8Array) {
			// Extra arguments should not be provided for IsoBuffer.from's Uint8Array overload.
			debugAssert(
				() =>
					encodingOrOffset === undefined ||
					"Extra arguments are not allowed for Uint8Array input.",
			);
			debugAssert(
				() => length === undefined || "Extra arguments are not allowed for Uint8Array input.",
			);

			// Copy only the view's visible elements, matching Buffer.from(view).
			return new IsoBuffer(value);
		}
		assertArrayBufferLike(value);
		return IsoBuffer.fromArrayBuffer(value, encodingOrOffset as number | undefined, length);
	}

	/**
	 * Creates a view as specified by {@link IsoBufferConstructor.(from:3)}.
	 * @throws RangeError if the requested range lies outside the buffer.
	 */
	private static fromArrayBuffer<TFArrayBuffer extends ArrayBufferLike>(
		arrayBuffer: TFArrayBuffer,
		byteOffset?: number,
		byteLength?: number,
	): IsoBufferInterface<TFArrayBuffer> {
		const offset = byteOffset ?? 0;
		const validLength = byteLength ?? arrayBuffer.byteLength - offset;
		if (
			offset < 0 ||
			offset > arrayBuffer.byteLength ||
			validLength < 0 ||
			validLength + offset > arrayBuffer.byteLength
		) {
			throw new RangeError("Invalid range specified.");
		}
		return new IsoBuffer(arrayBuffer, offset, validLength);
	}

	public static isBuffer(obj: unknown): obj is IsoBuffer {
		return obj instanceof IsoBuffer;
	}
} satisfies IsoBufferConstructor;

/**
 * Converts `str` using the specified `encoding` (default: `"utf8"`), as in
 * {@link IsoBufferConstructor.(from:1) | IsoBuffer.from(string, encoding)}.
 * The returned `Uint8Array` spans its entire newly allocated `ArrayBuffer`.
 */
export function stringToUint8Array(
	str: string,
	encoding?: IsoBufferEncoding,
): Uint8Array<ArrayBuffer> {
	switch (encoding) {
		case "base64": {
			const sanitizedString = sanitizeBase64(str);
			// base64-js will always return a Uint8Array<ArrayBuffer>, but typing has not
			// been updated to reflect that yet. Cast to the correct type here.
			return base64js.toByteArray(sanitizedString) as Uint8Array<ArrayBuffer>;
		}
		case "utf8":
		// eslint-disable-next-line unicorn/text-encoding-identifier-case -- this value is supported, just discouraged
		case "utf-8":
		case undefined: {
			return new TextEncoder().encode(str);
		}
		default: {
			throw new Error("invalid/unsupported encoding");
		}
	}
}

/**
 * Sanitizes a base64 string before passing it to {@link https://www.npmjs.com/package/base64-js | base64-js}.
 * Unlike Node.js `Buffer`, the library does not ignore trailing data after padding or tolerate missing padding,
 * and it replaces invalid characters with `"A"` instead of skipping them.
 */
function sanitizeBase64(str: string): string {
	let sanitizedStr = str;
	// Remove everything after padding - Node buffer ignores everything
	// after any padding whereas base64-js does not
	sanitizedStr = sanitizedStr.split("=")[0];

	// Remove invalid characters - Node buffer strips invalid characters
	// whereas base64-js replaces them with "A"
	sanitizedStr = sanitizedStr.replace(/[^\w+-/]/g, "");

	// Check for missing padding - Node buffer tolerates missing padding
	// whereas base64-js does not
	if (sanitizedStr.length % 4 !== 0) {
		const paddingArray = ["", "===", "==", "="];
		sanitizedStr += paddingArray[sanitizedStr.length % 4];
	}
	return sanitizedStr;
}
