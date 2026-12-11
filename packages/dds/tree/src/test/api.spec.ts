/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";

import {
	asAlpha,
	SchemaFactoryAlpha,
	type TreeViewAlpha,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../entrypoints/alpha.js";
import {
	asBeta,
	SchemaFactoryBeta,
	type TreeViewBeta,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../entrypoints/beta.js";
import {
	SchemaFactory,
	TreeViewConfiguration,
	type ImplicitFieldSchema,
	type TreeView,
	// eslint-disable-next-line import-x/no-internal-modules
} from "../entrypoints/public.js";
import {
	type ImplicitAllowedTypes,
	type TreeArrayNode,
	type TreeArrayNodeAlpha,
	type TreeMapNode,
	type TreeMapNodeAlpha,
	typeSchemaSymbol,
} from "../simple-tree/index.js";
import type { areSafelyAssignable, requireAssignableTo, requireTrue } from "../util/index.js";

import { describeHydration } from "./simple-tree/index.js";
import { getView } from "./utils.js";

describe("API conversions", () => {
	describe("SchemaFactory", () => {
		const constructors: readonly (new (
			scopeOrOptions: ConstructorParameters<typeof SchemaFactory>[0],
		) => SchemaFactory)[] = [SchemaFactory, SchemaFactoryBeta, SchemaFactoryAlpha];
		for (const Constructor of constructors) {
			for (const scope of ["com.example", undefined]) {
				it(`${Constructor.name} supports both conversions with scope ${scope}`, () => {
					const factory = new Constructor(scope);
					const beta = asBeta(factory);
					const alpha = asAlpha(factory);

					assert.equal(beta, factory);
					assert.equal(alpha, factory);
					assert.equal(asAlpha(beta), factory);
					assert.equal(asBeta(alpha), factory);
					assert.equal(asAlpha(alpha), alpha);
					assert.equal(asBeta(beta), beta);
					assert(factory instanceof SchemaFactory);
					assert(factory instanceof SchemaFactoryBeta);
					assert(factory instanceof SchemaFactoryAlpha);
					assert.equal(factory.scope, scope);

					const types = beta.types([factory.string, factory.number]);
					class Item extends factory.object("Item", { value: types }) {}
					assert.equal(new Item({ value: "text" }).value, "text");
					assert.equal(new Item({ value: 3 }).value, 3);
					class Defaulted extends alpha.objectAlpha("Defaulted", {
						count: alpha.withDefault(factory.required(factory.number), 0),
					}) {}
					assert.equal(new Defaulted({}).count, 0);
					assert.equal(new Defaulted({ count: 2 }).count, 2);

					const array = factory.array(factory.number);
					const map = factory.map(factory.string);
					assert.equal(beta.array(factory.number), array);
					assert.equal(alpha.array(factory.number), array);
					assert.equal(beta.map(factory.string), map);
					assert.equal(alpha.map(factory.string), map);
					assert.equal(beta.record(factory.number), alpha.record(factory.number));
					assert.equal(
						factory.arrayRecursive("RecursiveArray", factory.number).implicitlyConstructable,
						false,
					);
					assert.equal(
						factory.mapRecursive("RecursiveMap", factory.number).implicitlyConstructable,
						false,
					);
					assert.equal(
						beta.recordRecursive("RecursiveRecord", factory.number).implicitlyConstructable,
						false,
					);

					const scopedBeta = beta.scopedFactory("child");
					const scopedAlpha = alpha.scopedFactory("child");
					for (const child of [scopedBeta, scopedAlpha]) {
						assert(child instanceof SchemaFactoryAlpha);
						assert.equal(asAlpha(child), child);
						assert.equal(asBeta(child), child);
						assert.equal(child.scope, scope === undefined ? "child" : `${scope}.child`);
					}
				});

				it(`${Constructor.name} preserves factory options across conversions with scope ${scope}`, () => {
					const options = Object.freeze({
						scope,
						objectOptions: Object.freeze({ allowUnknownOptionalFields: false }),
					});
					const factory = new Constructor(options);
					const alpha = asAlpha(factory);
					const beta = asBeta(factory);
					assert.equal(alpha, factory);
					assert.equal(beta, factory);
					assert.equal(alpha.settings.objectOptions, options.objectOptions);
					assert.equal(beta.settings.objectOptions, options.objectOptions);

					for (const current of [
						alpha,
						asAlpha(factory.scopedFactory("public")),
						asAlpha(beta.scopedFactory("beta")),
						alpha.scopedFactory("alpha"),
					]) {
						const Schema = current.objectAlpha("Item", {});
						assert.equal(Schema.allowUnknownOptionalFields, false);
					}

					const child = alpha.scopedFactory("metadata", {
						objectOptions: {
							metadata: { description: "child" },
							persistedMetadata: { child: true },
						},
					});
					const Child = child.objectAlpha("Item", {});
					assert.equal(Child.allowUnknownOptionalFields, false);
					assert.equal(Child.metadata.description, "child");
					assert.deepEqual(Child.persistedMetadata, { child: true });
				});

				it(`${Constructor.name} preserves recursive map prototypes with scope ${scope}`, () => {
					const factory = new Constructor(scope);
					class RecursiveMap extends factory.mapRecursive("RecursiveMap", [
						factory.number,
						() => RecursiveMap,
					]) {}
					const map = new RecursiveMap({ value: 1 });

					assert.equal(RecursiveMap.implicitlyConstructable, false);
					assert.equal(Object.getPrototypeOf(map), RecursiveMap.prototype);
					assert(map instanceof RecursiveMap);
					assert.equal(map instanceof Map, false);
					Object.preventExtensions(map);
					assert.equal(Object.getPrototypeOf(map), RecursiveMap.prototype);
					assert.equal(map.get("value"), 1);
				});
			}
		}

		it("preserves literal scopes, names, and allowed-type inference", () => {
			const factory = new SchemaFactory<"com.example", "Item" | "child">("com.example");
			const beta = asBeta(factory);
			const alpha = asAlpha(factory);
			type _beta = requireTrue<
				areSafelyAssignable<typeof beta, SchemaFactoryBeta<"com.example", "Item" | "child">>
			>;
			type _alpha = requireTrue<
				areSafelyAssignable<typeof alpha, SchemaFactoryAlpha<"com.example", "Item" | "child">>
			>;

			const types = beta.types([factory.string, factory.number]);
			class Item extends factory.object("Item", { value: types }) {}
			const item = new Item({ value: "text" });
			type _value = requireTrue<areSafelyAssignable<typeof item.value, string | number>>;
			type _identifier = requireTrue<
				areSafelyAssignable<typeof Item.identifier, "com.example.Item">
			>;
			const child = asAlpha(beta.scopedFactory("child"));
			type _child = requireTrue<
				areSafelyAssignable<typeof child, SchemaFactoryAlpha<"com.example.child">>
			>;

			// @ts-expect-error Conversions must preserve the allowed schema names.
			beta.object("Other", {});
			// @ts-expect-error Conversions must preserve the allowed schema names.
			alpha.objectAlpha("Other", {});
			// @ts-expect-error Beta APIs must not expose alpha-only methods.
			const hiddenAlpha = beta.withDefault;
			// @ts-expect-error The public factory type must not expose beta-only methods.
			const hiddenBeta = factory.types;
			// @ts-expect-error Instance conversions do not support factory constructors.
			const convertedConstructor = asBeta(SchemaFactory);
			// @ts-expect-error Instance conversions do not support factory constructors.
			const convertedAlphaConstructor = asAlpha(SchemaFactory);
			// @ts-expect-error Schema constructors are not views or factories.
			const convertedSchema = asBeta(Item);

			const unscoped = asAlpha(new SchemaFactory<undefined, 1 | 2>(undefined));
			const unscopedBeta = asBeta(unscoped);
			type _unscoped = requireTrue<
				areSafelyAssignable<typeof unscoped, SchemaFactoryAlpha<undefined, 1 | 2>>
			>;
			type _unscopedBeta = requireTrue<
				areSafelyAssignable<typeof unscopedBeta, SchemaFactoryBeta<undefined, 1 | 2>>
			>;
			class NumericName extends unscoped.objectAlpha(1, {}) {}
			assert.equal(NumericName.identifier, "1");
		});

		it("preserves type parameters in generic callers", () => {
			function convert<TScope extends string | undefined, TName extends string | number>(
				input: SchemaFactory<TScope, TName>,
			): [SchemaFactoryBeta<TScope, TName>, SchemaFactoryAlpha<TScope, TName>] {
				return [asBeta(input), asAlpha(input)];
			}
			const factory = new SchemaFactory<"com.example", "Item">("com.example");
			const [beta, alpha] = convert(factory);
			assert.equal(beta, factory);
			assert.equal(alpha, factory);
		});

		for (const moduleName of ["schemaFactory", "schemaFactoryBeta", "schemaFactoryAlpha"]) {
			it(`constructs factories after importing ${moduleName} in isolation`, () => {
				const moduleUrl = new URL(`../simple-tree/api/${moduleName}.js`, import.meta.url);
				const factoryModuleUrl = new URL(
					"../simple-tree/api/schemaFactory.js",
					import.meta.url,
				);
				execFileSync(
					process.execPath,
					[
						"--input-type=module",
						"--eval",
						`
						import { strict as assert } from "node:assert";
						await import(process.argv[1]);
						const module = await import(process.argv[2]);
						for (const Factory of [module.SchemaFactory, module.SchemaFactoryBeta, module.SchemaFactoryAlpha]) {
							const factory = new Factory("com.example");
							assert.equal(factory.constructor.name, "SchemaFactoryAlpha");
							assert.equal(typeof factory.types, "function");
							assert.equal(typeof factory.withDefault, "function");
						}
						`,
						moduleUrl.href,
						factoryModuleUrl.href,
					],
					{ timeout: 10_000 },
				);
			});
		}
	});

	it("preserves specialized converter functions and callback inference", () => {
		const factory = new SchemaFactory("com.example");
		const schema = factory.object("Root", { value: factory.number });
		const config = new TreeViewConfiguration({ schema });
		const view = getView(config);
		const betaConverter = asBeta<typeof schema>;
		const alphaConverter = asAlpha<typeof schema>;
		const beta = betaConverter(view);
		const alpha = alphaConverter(view);
		type _beta = requireTrue<areSafelyAssignable<typeof beta, TreeViewBeta<typeof schema>>>;
		type _alpha = requireTrue<areSafelyAssignable<typeof alpha, TreeViewAlpha<typeof schema>>>;
		assert.equal(beta, view);
		assert.equal(alpha, view);
		assert.equal(alphaConverter(config), config);

		const convertedViews = [view].map(asBeta);
		type _views = requireTrue<
			areSafelyAssignable<typeof convertedViews, TreeViewBeta<typeof schema>[]>
		>;
		assert.equal(convertedViews[0], view);

		function convertView<TSchema extends ImplicitFieldSchema>(
			input: TreeView<TSchema>,
		): TreeViewBeta<TSchema> {
			return asBeta(input);
		}
		assert.equal(convertView(view), view);
		view.dispose();

		const MapSchema = factory.map("Map", factory.number);
		const map = new MapSchema({ first: 1 });
		const convertedMaps = [map].map(asAlpha);
		assert.equal(convertedMaps[0], map);
		convertedMaps[0].clear();
		assert.equal(map.size, 0);

		const scopedFactory = new SchemaFactory<"com.example", "Item">("com.example");
		const convertedFactories = [scopedFactory].map(asBeta);
		type _factories = requireTrue<
			areSafelyAssignable<
				typeof convertedFactories,
				SchemaFactoryBeta<"com.example", "Item">[]
			>
		>;
		assert.equal(convertedFactories[0], scopedFactory);
	});

	it("preserves existing view, configuration, array, and map conversions", () => {
		const factory = new SchemaFactory("com.example");
		const schema = factory.object("Root", { value: factory.number });
		const config = new TreeViewConfiguration({ schema });
		assert.equal(asAlpha(config), config);
		assert.equal(asAlpha(config).root.allowedTypeSet.has(schema), true);

		const view = getView(config);
		const beta = asBeta(view);
		const alpha = asAlpha(view);
		type _beta = requireTrue<areSafelyAssignable<typeof beta, TreeViewBeta<typeof schema>>>;
		type _alpha = requireTrue<areSafelyAssignable<typeof alpha, TreeViewAlpha<typeof schema>>>;
		assert.equal(beta, view);
		assert.equal(alpha, view);
		view.dispose();

		const ArraySchema = factory.array("Array", factory.number);
		const array = new ArraySchema([1, 2]);
		assert.equal(asAlpha(array), array);
		assert.equal(asAlpha(array).at(-1), 2);

		const MapSchema = factory.map("Map", factory.number);
		const map = new MapSchema({ first: 1 });
		assert.equal(asAlpha(map), map);
		asAlpha(map).clear();
		assert.equal(map.size, 0);
	});
});

const sf = new SchemaFactory("api-conversion");

class Numbers extends sf.array("Numbers", sf.number) {
	public label = "numbers";
	public first(): number | undefined {
		return this[0];
	}
}

class NumberMap extends sf.map("NumberMap", sf.number) {
	public label = "numbers";
	public first(): number | undefined {
		return this.get("first");
	}
}

describe("asAlpha", () => {
	describeHydration("ArrayNode", (init) => {
		it("preserves customized array types and types the alpha methods", () => {
			const node = init(Numbers, [1]);
			const alpha = asAlpha(node);
			assert.equal(alpha, node);
			assert.equal(alpha.label, "numbers");
			assert.equal(alpha.first(), 1);
			type _node = requireAssignableTo<typeof alpha, Numbers>;
			const twice = asAlpha(alpha);
			type _repeated = requireTrue<areSafelyAssignable<typeof twice, typeof alpha>>;
			assert.equal(twice, node);
			type _schema = requireTrue<
				areSafelyAssignable<
					(typeof alpha)[typeof typeSchemaSymbol],
					(typeof node)[typeof typeSchemaSymbol]
				>
			>;

			alpha.insertAtEnd(2);
			alpha.unshift(0);
			const mapped = alpha.map((value) => value + 1);
			const removed = alpha.splice(1, 1, 3);
			const last = alpha.pop();
			type _mapped = requireTrue<areSafelyAssignable<typeof mapped, number[]>>;
			type _removed = requireTrue<areSafelyAssignable<typeof removed, number[]>>;
			type _last = requireTrue<areSafelyAssignable<typeof last, number | undefined>>;
			// The conversion must not introduce a permissive overload alongside the original write API.
			type _stableWrite = requireTrue<
				areSafelyAssignable<typeof alpha.insertAtEnd, typeof node.insertAtEnd>
			>;
			type _alphaWrite = requireTrue<
				areSafelyAssignable<
					Parameters<typeof alpha.unshift>,
					Parameters<typeof node.insertAtStart>
				>
			>;
			assert.deepEqual(mapped, [1, 2, 3]);
			assert.deepEqual(removed, [1]);
			assert.equal(last, 2);
			assert.deepEqual([...node], [0, 3]);
		});

		it("preserves types for structurally named arrays", () => {
			const array = asAlpha(init(sf.array(sf.number), [1]));
			array.unshift(2);
			const first = array.at(0);
			type _first = requireTrue<areSafelyAssignable<typeof first, number | undefined>>;
			assert.equal(first, 2);
		});

		it("distinguishes readable nodes from insertable object data", () => {
			class Item extends sf.object("Item", { value: sf.number }) {}
			class Items extends sf.array("Items", Item) {}
			const array = asAlpha(init(Items, []));

			// Plain objects are valid inputs, but reads must return schema-based node instances.
			array.unshift({ value: 1 });
			const removed = array.pop();
			type _removed = requireTrue<areSafelyAssignable<typeof removed, Item | undefined>>;
			assert(removed instanceof Item);
			assert.equal(removed.value, 1);

			// Compile-only calls: an intersection must not hide an incorrectly typed alpha write method.
			function _rejectInvalidContent(): void {
				// @ts-expect-error The item's value must be numeric.
				array.unshift({ value: "invalid" });
			}
		});

		it("preserves recursive array read and insertion types", () => {
			class RecursiveArray extends sf.arrayRecursive("RecursiveArray", [
				sf.number,
				() => RecursiveArray,
			]) {}
			const array = asAlpha(init(RecursiveArray, []));
			array.unshift(1, new RecursiveArray([]));
			const last = array.pop();
			type _last = requireTrue<
				areSafelyAssignable<typeof last, number | RecursiveArray | undefined>
			>;
			assert(last instanceof RecursiveArray);
		});
	});

	describeHydration("MapNode", (init) => {
		it("preserves customized map types and types the alpha methods", () => {
			const node = init(NumberMap, { first: 1 });
			const alpha = asAlpha(node);
			assert.equal(alpha, node);
			assert.equal(alpha.label, "numbers");
			assert.equal(alpha.first(), 1);
			type _node = requireAssignableTo<typeof alpha, NumberMap>;
			const twice = asAlpha(alpha);
			type _repeated = requireTrue<areSafelyAssignable<typeof twice, typeof alpha>>;
			assert.equal(twice, node);
			type _schema = requireTrue<
				areSafelyAssignable<
					(typeof alpha)[typeof typeSchemaSymbol],
					(typeof node)[typeof typeSchemaSymbol]
				>
			>;

			alpha.set("second", 2);
			const read = alpha.get("second");
			const inserted = alpha.getOrInsert("third", 3);
			const computed = alpha.getOrInsertComputed("fourth", (key) => key.length);
			type _read = requireTrue<areSafelyAssignable<typeof read, number | undefined>>;
			type _inserted = requireTrue<areSafelyAssignable<typeof inserted, number>>;
			type _computed = requireTrue<areSafelyAssignable<typeof computed, number>>;
			type _stableWrite = requireTrue<areSafelyAssignable<typeof alpha.set, typeof node.set>>;
			type _alphaWrite = requireTrue<
				areSafelyAssignable<Parameters<typeof alpha.getOrInsert>, [string, number]>
			>;
			assert.equal(read, 2);
			assert.equal(inserted, 3);
			assert.equal(computed, 6);
			alpha.clear();
			assert.equal(node.size, 0);
		});

		it("preserves types for structurally named maps", () => {
			const map = asAlpha(init(sf.map(sf.number), { first: 1 }));
			const entry = map.getOrInsert("second", 2);
			type _entry = requireTrue<areSafelyAssignable<typeof entry, number>>;
			assert.equal(entry, 2);
		});

		it("distinguishes readable nodes from insertable object data", () => {
			class Item extends sf.object("Item", { value: sf.number }) {}
			class ItemMap extends sf.map("ItemMap", Item) {}
			const map = asAlpha(init(ItemMap, {}));

			// Plain objects are valid inputs, but reads must return schema-based node instances.
			const inserted = map.getOrInsert("first", { value: 2 });
			const computed = map.getOrInsertComputed("second", () => ({ value: 3 }));
			type _inserted = requireTrue<areSafelyAssignable<typeof inserted, Item>>;
			type _computed = requireTrue<areSafelyAssignable<typeof computed, Item>>;
			assert(inserted instanceof Item);
			assert(computed instanceof Item);
			assert.equal(inserted.value, 2);
			assert.equal(computed.value, 3);

			// Compile-only calls: an intersection must not hide an incorrectly typed alpha write method.
			function _rejectInvalidContent(): void {
				// @ts-expect-error The item's value must be numeric.
				map.getOrInsert("invalid", { value: "invalid" });
				// @ts-expect-error A computed fallback must also match the schema.
				map.getOrInsertComputed("invalid", () => ({ value: "invalid" }));
				// @ts-expect-error Unlike set, getOrInsert does not accept undefined.
				map.getOrInsert("invalid", undefined);
			}
		});

		it("preserves recursive map read and insertion types", () => {
			class RecursiveMap extends sf.mapRecursive("RecursiveMap", [
				sf.number,
				() => RecursiveMap,
			]) {}
			const map = asAlpha(init(RecursiveMap, {}));
			const entry = map.getOrInsert("first", new RecursiveMap({}));
			type _entry = requireTrue<areSafelyAssignable<typeof entry, number | RecursiveMap>>;
			assert(entry instanceof RecursiveMap);
		});

		it("preserves null as a map value rather than treating it as a missing entry", () => {
			const map = asAlpha(init(sf.map([sf.number, sf.null]), { first: null }));
			// Only undefined is removed when deriving the fallback type from set's parameter.
			const existing = map.getOrInsert("first", 1);
			const inserted = map.getOrInsert("second", null);
			type _existing = requireTrue<areSafelyAssignable<typeof existing, number | null>>;
			type _inserted = requireTrue<areSafelyAssignable<typeof inserted, number | null>>;
			assert.equal(existing, null);
			assert.equal(inserted, null);
		});
	});

	it("supports generic collection callers and explicit type arguments", () => {
		function arrayAlpha<T extends ImplicitAllowedTypes>(
			node: TreeArrayNode<T>,
		): TreeArrayNodeAlpha<T> {
			return asAlpha(node);
		}
		function mapAlpha<T extends ImplicitAllowedTypes>(
			node: TreeMapNode<T>,
		): TreeMapNodeAlpha<T> {
			return asAlpha(node);
		}

		const array = new Numbers([]);
		const map = new NumberMap({});
		arrayAlpha<typeof sf.number>(array).unshift(1);
		assert.equal(mapAlpha<typeof sf.number>(map).getOrInsert("first", 1), 1);
		asAlpha<typeof sf.number>(array).unshift(2);
		assert.equal(asAlpha<typeof sf.number>(map).getOrInsert("second", 2), 2);
		// TypeScript does not infer later type parameters after an explicit earlier argument.
		// Supplying both arguments preserves the customized node type in that call form.
		assert.equal(asAlpha<typeof sf.number, Numbers>(array).first(), 2);
		assert.equal(asAlpha<typeof sf.number, NumberMap>(map).first(), 1);
	});

	it("keeps union array writes safe", () => {
		class Strings extends sf.array("Strings", sf.string) {}

		function checkArray(node: Numbers | Strings): void {
			const alpha = asAlpha(node);
			const last = alpha.pop();
			type _last = requireTrue<areSafelyAssignable<typeof last, number | string | undefined>>;
			assert.equal(last, undefined);
			// Narrowing the node must also narrow its alpha insertion methods.
			if (alpha instanceof Numbers) {
				alpha.unshift(1);
			} else {
				alpha.unshift("first");
			}
			function _rejectWrongBranch(): void {
				// @ts-expect-error A number cannot be inserted if the input might be a string array.
				alpha.unshift(1);
			}
		}

		checkArray(new Numbers([]));
		checkArray(new Strings([]));
	});

	it("keeps union map writes safe", () => {
		class StringMap extends sf.map("StringMap", sf.string) {}

		function checkMap(node: NumberMap | StringMap): void {
			const alpha = asAlpha(node);
			const entry = alpha.get("first");
			type _entry = requireTrue<
				areSafelyAssignable<typeof entry, number | string | undefined>
			>;
			assert.equal(entry, undefined);
			if (alpha instanceof NumberMap) {
				const inserted = alpha.getOrInsert("first", 1);
				type _inserted = requireTrue<areSafelyAssignable<typeof inserted, number>>;
				assert.equal(inserted, 1);
			} else {
				const inserted = alpha.getOrInsert("first", "value");
				type _inserted = requireTrue<areSafelyAssignable<typeof inserted, string>>;
				assert.equal(inserted, "value");
			}
			function _rejectWrongBranch(): void {
				// @ts-expect-error A number cannot be inserted if the input might be a string map.
				alpha.getOrInsert("first", 1);
			}
		}

		checkMap(new NumberMap({}));
		checkMap(new StringMap({}));
	});
});
