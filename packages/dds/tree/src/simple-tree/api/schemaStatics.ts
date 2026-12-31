/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { IFluidHandle } from "@fluidframework/core-interfaces";

import { unknownSchema, type ImplicitAllowedTypes } from "../core/index.js";
import {
	FieldKind,
	getDefaultProvider,
	createFieldSchema,
	type FieldProps,
	type DefaultProvider,
	type FieldPropsAlpha,
	type FieldSchema,
	type FieldSchemaAlpha,
} from "../fieldSchema.js";
import type { LeafSchema, StringSchema } from "../leafNodeSchema.js";
import {
	stringSchema,
	numberSchema,
	booleanSchema,
	nullSchema,
	handleSchema,
} from "../leafNodeSchema.js";

import { defaultIdentifierProvider } from "./identifierDefaultProvider.js";
import { normalizeUnknownAllowedTypes } from "./unknownTypes.js";
import type { System_Unsafe, FieldSchemaAlphaUnsafe } from "./typesUnsafe.js";

/**
 * Stateless APIs exposed via {@link SchemaFactory} as both instance properties and as statics.
 *
 * @see {@link SchemaStaticsBeta} for additional beta APIs
 * @see {@link SchemaStaticsAlpha} for additional alpha APIs
 *
 * @privateRemarks
 * We have no way to make linkable members which exist both as statics and instance properties since API-Extractor does not support this.
 * As a workaround, we have this type as a third place which can be linked.
 *
 * @system @sealed @public
 */
export interface SchemaStatics {
	/**
	 * {@link TreeNodeSchema} for holding a JavaScript `string`.
	 *
	 * @remarks
	 * Strings containing unpaired UTF-16 surrogate pair code units may not be handled correctly.
	 *
	 * These limitations come from the use of UTF-8 encoding of the strings, which requires them to be valid unicode.
	 * JavaScript does not make this requirement for its strings so not all possible JavaScript strings are supported.
	 * @privateRemarks
	 * TODO:
	 * We should be much more clear about what happens if you use problematic values.
	 * We should validate and/or normalize them when inserting content.
	 */
	readonly string: LeafSchema<"string", string>;

	/**
	 * {@link TreeNodeSchema} for holding a JavaScript `number`.
	 *
	 * @remarks
	 * The number is a {@link https://en.wikipedia.org/wiki/Double-precision_floating-point_format | double-precision 64-bit binary format IEEE 754} value, however there are some exceptions:
	 *
	 * - `NaN`, and the infinities are converted to `null` (and may therefore only be used where `null` is allowed by the schema).
	 *
	 * - `-0` may be converted to `0` in some cases.
	 *
	 * These limitations match the limitations of JSON.
	 * @privateRemarks
	 * TODO:
	 * We should be much more clear about what happens if you use problematic values.
	 * We should validate and/or normalize them when inserting content.
	 */
	readonly number: LeafSchema<"number", number>;

	/**
	 * {@link TreeNodeSchema} for holding a boolean.
	 */
	readonly boolean: LeafSchema<"boolean", boolean>;

	/**
	 * {@link TreeNodeSchema} for JavaScript `null`.
	 *
	 * @remarks
	 * There are good {@link https://www.npmjs.com/package/%40rushstack/eslint-plugin#rushstackno-new-null | reasons to avoid using null} in JavaScript, however sometimes it is desired.
	 * This {@link TreeNodeSchema} node provides the option to include nulls in trees when desired.
	 * Unless directly inter-operating with existing data using null, consider other approaches, like wrapping the value in an optional field, or using a more specifically named empty object node.
	 */
	// eslint-disable-next-line @rushstack/no-new-null
	readonly null: LeafSchema<"null", null>;

	/**
	 * {@link TreeNodeSchema} for holding an {@link @fluidframework/core-interfaces#(IFluidHandle:interface)}.
	 */
	readonly handle: LeafSchema<"handle", IFluidHandle>;

	/**
	 * {@link AllowedTypes} for holding any of the leaf types.
	 */
	readonly leaves: readonly [
		SchemaStatics["string"],
		SchemaStatics["number"],
		SchemaStatics["boolean"],
		SchemaStatics["null"],
		SchemaStatics["handle"],
	];

	/**
	 * Make a field optional instead of the default, which is required.
	 *
	 * @param t - The types allowed under the field.
	 * @param props - Optional properties to associate with the field.
	 *
	 * @typeParam TCustomMetadata - Custom metadata properties to associate with the field.
	 * See {@link FieldSchemaMetadata.custom}.
	 */
	readonly optional: <const T extends ImplicitAllowedTypes, const TCustomMetadata = unknown>(
		t: T,
		props?: Omit<FieldProps<TCustomMetadata>, "defaultProvider">,
	) => FieldSchema<FieldKind.Optional, T, TCustomMetadata>;

	/**
	 * Make a field explicitly required.
	 *
	 * @param t - The types allowed under the field.
	 * @param props - Optional properties to associate with the field.
	 *
	 * @remarks
	 * Fields are required by default, but this API can be used to make the required nature explicit in the schema,
	 * and allows associating custom {@link FieldProps | properties} with the field.
	 *
	 * @typeParam TCustomMetadata - Custom metadata properties to associate with the field.
	 * See {@link FieldSchemaMetadata.custom}.
	 */
	readonly required: <const T extends ImplicitAllowedTypes, const TCustomMetadata = unknown>(
		t: T,
		props?: Omit<FieldProps<TCustomMetadata>, "defaultProvider">,
	) => FieldSchema<FieldKind.Required, T, TCustomMetadata>;

	/**
	 * {@link SchemaStatics.optional} except tweaked to work better for recursive types.
	 * Use with {@link ValidateRecursiveSchema} for improved type safety.
	 * @remarks
	 * This version of {@link SchemaStatics.optional} has fewer type constraints to work around TypeScript limitations, see {@link Unenforced}.
	 * See {@link ValidateRecursiveSchema} for additional information about using recursive schema.
	 */
	readonly optionalRecursive: <
		const T extends System_Unsafe.ImplicitAllowedTypesUnsafe,
		const TCustomMetadata = unknown,
	>(
		t: T,
		props?: Omit<FieldProps<TCustomMetadata>, "defaultProvider">,
	) => System_Unsafe.FieldSchemaUnsafe<FieldKind.Optional, T, TCustomMetadata>;

	/**
	 * {@link SchemaStatics.required} except tweaked to work better for recursive types.
	 * Use with {@link ValidateRecursiveSchema} for improved type safety.
	 * @remarks
	 * This version of {@link SchemaStatics.required} has fewer type constraints to work around TypeScript limitations, see {@link Unenforced}.
	 * See {@link ValidateRecursiveSchema} for additional information about using recursive schema.
	 */
	readonly requiredRecursive: <
		const T extends System_Unsafe.ImplicitAllowedTypesUnsafe,
		const TCustomMetadata = unknown,
	>(
		t: T,
		props?: Omit<FieldProps<TCustomMetadata>, "defaultProvider">,
	) => System_Unsafe.FieldSchemaUnsafe<FieldKind.Required, T, TCustomMetadata>;
}

const defaultOptionalProvider: DefaultProvider = getDefaultProvider(() => []);

/**
 * Implementation of {@link SchemaStatics}.
 * @remarks
 * Entries can use more specific types than {@link SchemaStatics} requires to be more useful for non-public consumers.
 * Additional non-public members are in {@link schemaStatics}.
 */
export const schemaStaticsStable = {
	string: stringSchema,
	number: numberSchema,
	boolean: booleanSchema,
	null: nullSchema,
	handle: handleSchema,
	leaves: [stringSchema, numberSchema, booleanSchema, nullSchema, handleSchema],

	optional: <const T extends ImplicitAllowedTypes, const TCustomMetadata = unknown>(
		t: T,
		props?: Omit<FieldPropsAlpha<TCustomMetadata>, "defaultProvider">,
	): FieldSchemaAlpha<
		FieldKind.Optional,
		T,
		TCustomMetadata,
		FieldPropsAlpha<TCustomMetadata>
	> => {
		return createFieldSchema(FieldKind.Optional, normalizeUnknownAllowedTypes(t), {
			defaultProvider: defaultOptionalProvider,
			...props,
		});
	},

	required: <const T extends ImplicitAllowedTypes, const TCustomMetadata = unknown>(
		t: T,
		props?: Omit<FieldPropsAlpha<TCustomMetadata>, "defaultProvider">,
	): FieldSchemaAlpha<
		FieldKind.Required,
		T,
		TCustomMetadata,
		FieldPropsAlpha<TCustomMetadata>
	> => {
		return createFieldSchema(FieldKind.Required, normalizeUnknownAllowedTypes(t), {
			defaultProvider: undefined,
			...props,
		});
	},

	optionalRecursive: <
		const T extends System_Unsafe.ImplicitAllowedTypesUnsafe,
		const TCustomMetadata = unknown,
	>(
		t: T,
		props?: Omit<FieldPropsAlpha<TCustomMetadata>, "defaultProvider">,
	): FieldSchemaAlphaUnsafe<
		FieldKind.Optional,
		T,
		TCustomMetadata,
		FieldPropsAlpha<TCustomMetadata>
	> => {
		return createFieldSchemaUnsafe(FieldKind.Optional, t, {
			defaultProvider: defaultOptionalProvider,
			...props,
		});
	},

	requiredRecursive: <
		const T extends System_Unsafe.ImplicitAllowedTypesUnsafe,
		const TCustomMetadata = unknown,
	>(
		t: T,
		props?: Omit<FieldPropsAlpha<TCustomMetadata>, "defaultProvider">,
	): FieldSchemaAlphaUnsafe<
		FieldKind.Required,
		T,
		TCustomMetadata,
		FieldPropsAlpha<TCustomMetadata>
	> => {
		return createFieldSchemaUnsafe(FieldKind.Required, t, {
			defaultProvider: undefined,
			...props,
		});
	},
} as const satisfies SchemaStatics;

/**
 * Unstable extensions to {@link schemaStaticsStable}.
 */
export const schemaStatics = {
	...schemaStaticsStable,
	unknown: unknownSchema,
	identifier: <const TCustomMetadata = unknown>(
		props?: Omit<FieldProps<TCustomMetadata>, "defaultProvider">,
	): FieldSchemaAlpha<
		FieldKind.Identifier,
		StringSchema,
		TCustomMetadata,
		FieldPropsAlpha<TCustomMetadata>
	> => {
		return createFieldSchema(FieldKind.Identifier, stringSchema, {
			defaultProvider: defaultIdentifierProvider,
			...props,
		});
	},
} as const;

const schemaStaticsPublic: SchemaStatics = schemaStatics;

/**
 * Create a class with `Statics` as both static properties and member properties.
 * @privateRemarks
 * An attempt was made to let this take in a base class so it could be used again on SchemaFactoryAlpha.
 * This was unsuccessful, mostly due to issues with trying to manipulate constructor types.
 */
function classWithStatics<Statics extends object>(
	statics: Statics,
): Statics & (new () => Statics) {
	// eslint-disable-next-line @typescript-eslint/no-extraneous-class
	class WithStatics {}

	Object.assign(WithStatics.prototype, statics);
	Object.assign(WithStatics, statics);
	return WithStatics as Statics & (new () => Statics);
}

/**
 * Base class for SchemaFactory, exposes {@link SchemaStatics} as both static properties and member properties.
 * @remarks
 * Do not use this directly, use {@link SchemaFactory} instead.
 * @privateRemarks
 * Exported only as a workaround for {@link https://github.com/microsoft/TypeScript/issues/59550} and {@link https://github.com/microsoft/rushstack/issues/4429}.
 * @system @public
 */
export const SchemaFactory_base = classWithStatics(schemaStaticsPublic);

/**
 * {@link Unenforced} version of {@link createFieldSchema}.
 */
function createFieldSchemaUnsafe<
	Kind extends FieldKind,
	Types extends System_Unsafe.ImplicitAllowedTypesUnsafe,
	TCustomMetadata = unknown,
>(kind: Kind, allowedTypes: Types): FieldSchemaAlphaUnsafe<Kind, Types, TCustomMetadata>;
function createFieldSchemaUnsafe<
	Kind extends FieldKind,
	Types extends System_Unsafe.ImplicitAllowedTypesUnsafe,
	TCustomMetadata = unknown,
	TProps extends FieldProps<TCustomMetadata> = FieldProps<TCustomMetadata>,
>(
	kind: Kind,
	allowedTypes: Types,
	props: TProps,
): FieldSchemaAlphaUnsafe<Kind, Types, TCustomMetadata, TProps>;
function createFieldSchemaUnsafe<
	Kind extends FieldKind,
	Types extends System_Unsafe.ImplicitAllowedTypesUnsafe,
	TCustomMetadata = unknown,
>(
	kind: Kind,
	allowedTypes: Types,
	props?: FieldProps<TCustomMetadata>,
): FieldSchemaAlphaUnsafe<
	Kind,
	Types,
	TCustomMetadata,
	FieldProps<TCustomMetadata> | undefined
> {
	// At runtime, we still want this to be a FieldSchema instance, but we can't satisfy its extends clause, so just return it as an FieldSchemaUnsafe
	const schema =
		props === undefined
			? createFieldSchema(kind, allowedTypes as ImplicitAllowedTypes & Types)
			: createFieldSchema(kind, allowedTypes as ImplicitAllowedTypes & Types, props);
	return schema as FieldSchemaAlphaUnsafe<
		Kind,
		Types,
		TCustomMetadata,
		FieldProps<TCustomMetadata> | undefined
	>;
}
