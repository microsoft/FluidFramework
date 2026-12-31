/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import * as Type from "typebox/type";
import type { Static, TSchema } from "typebox";

import type { EncodedSchemaChange } from "../feature-libraries/index.js";
import { JsonCompatibleReadOnlySchema, memoizeSchemaFactory } from "../util/index.js";

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
export function EncodedSharedTreeInnerChange<TEncodedSchema extends TSchema>(
	encodedSchemaSchema: TEncodedSchema,
) {
	return Type.Object({
		schema: Type.Optional(encodedSchemaSchema),
		data: Type.Optional(JsonCompatibleReadOnlySchema),
	});
}

export type EncodedSharedTreeInnerChange<
	TEncodedSchema extends TSchema = typeof EncodedSchemaChange,
> = Static<ReturnType<typeof EncodedSharedTreeInnerChange<TEncodedSchema>>>;

export const EncodedSharedTreeChange = memoizeSchemaFactory(
	<TEncodedSchema extends TSchema>(encodedSchemaSchema: TEncodedSchema) =>
		Type.Array(EncodedSharedTreeInnerChange(encodedSchemaSchema)),
);

export type EncodedSharedTreeChange<
	TEncodedSchema extends TSchema = typeof EncodedSchemaChange,
> = Static<ReturnType<typeof EncodedSharedTreeChange<TEncodedSchema>>>;
