/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { IsoBufferEncoding } from "./buffer.js";
// This file is a browser-specific implementation of the base64 encoding functions.
// Aside from the below import statement, this file should be identical to the
// base64EncodingNode.ts.
//
// (See 'Isomorphic Code' section in the package README.md.)
import { stringToUint8Array, Uint8ArrayToString } from "./bufferBrowser.js";

/**
 * Converts the provided {@link https://en.wikipedia.org/wiki/Base64 | base64}-encoded string
 * to {@link https://en.wikipedia.org/wiki/UTF-8 | utf-8}.
 *
 * @internal
 */
export const fromBase64ToUtf8 = (input: string): string =>
	Uint8ArrayToString(stringToUint8Array(input, "base64"), "utf8");

/**
 * Converts the provided {@link https://en.wikipedia.org/wiki/UTF-8 | utf-8}-encoded string
 * to {@link https://en.wikipedia.org/wiki/Base64 | base64}.
 *
 * @internal
 */
export const fromUtf8ToBase64 = (input: string): string =>
	Uint8ArrayToString(stringToUint8Array(input, "utf8"), "base64");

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
			return Uint8ArrayToString(stringToUint8Array(input, encoding));
		}
	}
};
