/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

const text = "hello world";
const base64 = "aGVsbG8gd29ybGQ=";

/** Encoding behavior that the Node.js and browser helpers must agree on. */
export const base64EncodingCases = [
	{
		name: "encodes UTF-8 as base64",
		method: "fromUtf8ToBase64",
		input: text,
		expected: base64,
	},
	{
		name: "decodes base64 as UTF-8",
		method: "fromBase64ToUtf8",
		input: base64,
		expected: text,
	},
	{
		name: "converts base64 with toUtf8",
		method: "toUtf8",
		input: base64,
		encoding: "base64",
		expected: text,
	},
	{
		name: "preserves UTF-8 input",
		method: "toUtf8",
		input: text,
		encoding: "utf8",
		expected: text,
	},
	{
		name: "accepts the hyphenated UTF-8 alias",
		method: "toUtf8",
		input: text,
		// eslint-disable-next-line unicorn/text-encoding-identifier-case -- Verify the supported alias.
		encoding: "utf-8",
		expected: text,
	},
	{
		// Browser decoding must tolerate whitespace and trailing data after padding, like Node's Buffer.
		name: "tolerates malformed base64",
		method: "fromBase64ToUtf8",
		input: "Y Q=ignored",
		expected: "a",
	},
	{
		// Both platforms replace a lone UTF-16 surrogate with U+FFFD, whose UTF-8 bytes encode as "77+9".
		name: "replaces an unpaired surrogate",
		method: "fromUtf8ToBase64",
		input: "\uD800",
		expected: "77+9",
	},
] as const;
