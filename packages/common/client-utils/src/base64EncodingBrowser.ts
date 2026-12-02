/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// Keep these helpers consistent with base64EncodingNode.ts for supported inputs.
// Convert via Uint8Array so browser callers need not bundle the IsoBuffer class.
// See "Isomorphic Code" in the package README.md for how the implementation is selected.
import type { IsoBufferEncoding } from "./buffer.js";
import { toUint8Array, Uint8ArrayToString } from "./bufferBrowser.js";

/**
 * Converts the provided {@link https://en.wikipedia.org/wiki/Base64 | base64}-encoded string
 * to {@link https://en.wikipedia.org/wiki/UTF-8 | utf-8}.
 *
 * @internal
 */
export const fromBase64ToUtf8 = (input: string): string =>
	new TextDecoder().decode(toUint8Array(input, "base64"));

/**
 * Converts the provided {@link https://en.wikipedia.org/wiki/UTF-8 | utf-8}-encoded string
 * to {@link https://en.wikipedia.org/wiki/Base64 | base64}.
 *
 * @internal
 */
export const fromUtf8ToBase64 = (input: string): string =>
	Uint8ArrayToString(toUint8Array(input, "utf8"), "base64");

/**
 * Convenience function to convert unknown encoding to utf8 that avoids
 * buffer copies/encode ops when no conversion is needed.
 * @param input - The source string to convert.
 * @param encoding - The source string's encoding.
 *
 * @internal
 */
export const toUtf8 = (input: string, encoding: IsoBufferEncoding): string => {
	switch (encoding) {
		case "utf8":
		// eslint-disable-next-line unicorn/text-encoding-identifier-case -- this value is supported, just discouraged
		case "utf-8": {
			return input;
		}
		default: {
			return new TextDecoder().decode(toUint8Array(input, encoding));
		}
	}
};
