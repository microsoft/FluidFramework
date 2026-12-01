/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import path from "node:path";

import {
	ApiClass,
	ApiInterface,
	type ApiItem,
	ApiItemKind,
	ApiModel,
	type ApiTypeAlias,
	ReleaseTag,
} from "@microsoft/api-extractor-model";
import { expect } from "chai";

import {
	type ApiItemTransformationConfiguration,
	getApiItemTransformationConfigurationWithDefaults,
} from "../../configuration/index.js";
import { getInheritedMembers } from "../InheritedMembers.js";
import { getFilteredMembers } from "../index.js";

describe("getInheritedMembers with API Extractor declarations", () => {
	/**
	 * Loads the API Extractor report for the inheritance edge cases and its top-level declarations.
	 *
	 * @remarks
	 * These tests depend on which references API Extractor emits for ambiguous names and symbols.
	 * Building the references by hand would assume the very behavior the fixture needs to exercise.
	 */
	function loadFixture(): { model: ApiModel; items: readonly ApiItem[] } {
		const model = new ApiModel();
		const report = path.resolve(
			import.meta.dirname,
			"../../../../src/test/test-data/extracted-inheritance/test-inheritance.api.json",
		);
		const testPackage = model.loadPackage(report);
		return { model, items: testPackage.entryPoints[0].members };
	}

	it("does not mistake a same-named interface for the instance returned by a constructor value", () => {
		const { model, items } = loadFixture();
		const derived = items.find(
			(item): item is ApiClass =>
				item instanceof ApiClass && item.name === "TestClassExtendingConstructorValue",
		);
		if (derived === undefined) {
			throw new Error("Missing TestClassExtendingConstructorValue fixture.");
		}

		// A class extends the constructor value, but this report points to the unrelated interface of the same name.
		// Returning no members is preferable to publishing the interface's properties as class members.
		const reference = derived.extendsType?.excerpt.spannedTokens[0].canonicalReference;
		expect(reference?.toString()).to.equal(
			"test-inheritance!TestConstructorTypeAndValue:interface",
		);
		const config = getApiItemTransformationConfigurationWithDefaults({ apiModel: model });
		expect(getInheritedMembers(derived, config).size).to.equal(0);
	});

	it("includes a merged interface's own members and bases, with their original owners and type arguments", () => {
		const { model, items } = loadFixture();
		const derived = items.find(
			(item): item is ApiClass =>
				item instanceof ApiClass && item.name === "TestClassExtendingMergedClass",
		);
		const augment = items.find(
			(item): item is ApiInterface =>
				item instanceof ApiInterface && item.name === "TestClassWithMergedInterface",
		);
		if (derived === undefined || augment === undefined) {
			throw new Error("Missing merged class/interface fixture.");
		}
		const config = getApiItemTransformationConfigurationWithDefaults({ apiModel: model });
		const result = getInheritedMembers(derived, config);

		// The derived class supplies `number` once. It must reach both the merged interface's T
		// and that interface's base's T[], without moving either member to the class for linking.
		expect([...result.keys()].map((item) => item.name)).to.have.members([
			"classProperty",
			"mergedInterfaceProperty",
			"inheritedArrayProperty",
		]);
		const [mergedProperty] = augment.findMembersByName("mergedInterfaceProperty");
		expect(
			[...result].find(([member]) => member === mergedProperty)?.[1].excerpt.text,
		).to.equal("number");
		const inheritedProperty = [...result].find(
			([member]) => member.name === "inheritedArrayProperty",
		);
		expect(inheritedProperty?.[0].parent?.displayName).to.equal("TestMergedInterfaceBase");
		expect(inheritedProperty?.[1].excerpt.text).to.equal("number[]");

		// A filtered interface must not leak its own members or inherited members through its class sibling.
		const filtered = getInheritedMembers(derived, {
			...config,
			exclude: (item) => item === augment,
		});
		expect([...filtered.keys()].map((item) => item.name)).to.deep.equal(["classProperty"]);
	});

	for (const excludeInterfaceProperty of [false, true]) {
		it(`prefers the class property when the matching interface property is ${excludeInterfaceProperty ? "excluded" : "visible"}`, () => {
			const { model, items } = loadFixture();
			const base = items.find(
				(item): item is ApiClass =>
					item instanceof ApiClass && item.name === "TestClassWithMergedInterface",
			);
			const augment = base
				?.getMergedSiblings()
				.find((item): item is ApiInterface => item instanceof ApiInterface);
			const derived = items.find(
				(item): item is ApiClass =>
					item instanceof ApiClass && item.name === "TestClassExtendingMergedClass",
			);
			if (base === undefined || augment === undefined || derived === undefined) {
				throw new Error("Missing merged class/interface fixture.");
			}
			const [classProperty] = base.findMembersByName("classProperty");
			const [interfaceProperty] = augment.findMembersByName("classProperty");
			const [interfaceOnly] = augment.findMembersByName("mergedInterfaceProperty");

			// The report gives both declarations the same reference. Check object identity to distinguish
			// keeping the class declaration from merely deduplicating rows with the same property name.
			expect(classProperty.canonicalReference.toString()).to.equal(
				interfaceProperty.canonicalReference.toString(),
			);
			const config = getApiItemTransformationConfigurationWithDefaults({
				apiModel: model,
				includeInheritedMembers: true,
				exclude: (item) => excludeInterfaceProperty && item === interfaceProperty,
			});
			for (const type of [base, derived]) {
				const { members } = getFilteredMembers(type, config);
				const matches = members.filter((member) => member.displayName === "classProperty");
				expect(matches, type.name).to.have.length(1);
				expect(matches[0], type.name).to.equal(classProperty);
				expect(members, type.name).to.include(interfaceOnly);
			}
		});
	}

	it("retains well-known and declared symbol members with canonical declaration links", () => {
		const { model, items } = loadFixture();
		const derived = items.find(
			(item): item is ApiInterface =>
				item instanceof ApiInterface && item.name === "TestInterfaceInheritingSymbolKeys",
		);
		const base = items.find(
			(item) =>
				item.kind === ApiItemKind.Interface &&
				item.displayName === "TestInterfaceWithSymbolKeys",
		);
		if (derived === undefined || base === undefined) {
			throw new Error("Missing computed-member fixture.");
		}
		const result = getInheritedMembers(
			derived,
			getApiItemTransformationConfigurationWithDefaults({ apiModel: model }),
		);

		// The report identifies both built-in symbols and the package's own symbol. Matching names
		// alone would not ensure that the returned members still belong to the canonical base declaration.
		expect([...result.keys()]).to.have.members(base.members);
		expect([...result.keys()].map((item) => item.name)).to.have.members([
			"[Symbol.iterator]",
			"[Symbol.toStringTag]",
			"[testInheritedMemberKey]",
		]);
	});

	describe("merged members from multiple declarations", () => {
		/**
		 * Loads the merged store declarations and their consumer from the extracted model.
		 */
		function getStoreFixture(): {
			store: ApiClass;
			augment: ApiInterface;
			derived: ApiClass;
			items: readonly ApiItem[];
			config: ApiItemTransformationConfiguration;
		} {
			const { model, items } = loadFixture();
			const store = items.find(
				(item): item is ApiClass =>
					item instanceof ApiClass && item.name === "TestMergedStore",
			);
			const augment = store
				?.getMergedSiblings()
				.find((item): item is ApiInterface => item instanceof ApiInterface);
			const derived = items.find(
				(item): item is ApiClass =>
					item instanceof ApiClass && item.name === "TestMergedStoreSubclass",
			);
			if (!store || !augment || !derived) {
				throw new Error("Missing TestMergedStore declarations.");
			}
			const config = getApiItemTransformationConfigurationWithDefaults({ apiModel: model });
			return { store, augment, derived, items, config };
		}

		it("retains overloads from both owners even when API Extractor gives them the same canonical reference", () => {
			const { store, augment, derived, config } = getStoreFixture();
			const [fromClass] = store.findMembersByName("read");
			const [fromInterface] = augment.findMembersByName("read");

			// Each declaration owns its first overload. Neither the name nor the per-owner index distinguishes them.
			expect(fromClass.canonicalReference.toString()).to.equal(
				fromInterface.canonicalReference.toString(),
			);
			for (const excluded of [undefined, fromClass, fromInterface]) {
				const members = getInheritedMembers(derived, {
					...config,
					exclude: (item) => item === excluded,
				});
				const overloads = [...members.keys()].filter((member) => member.name === "read");
				expect(overloads).to.have.members(
					[fromClass, fromInterface].filter((member) => member !== excluded),
				);
			}
		});

		it("binds explicit and defaulted arguments against the merged generic signature", () => {
			const { derived, items, config } = getStoreFixture();
			const aliases = items.filter(
				(item): item is ApiTypeAlias => item.kind === ApiItemKind.TypeAlias,
			);
			const defaults = aliases.find((item) => item.name === "TestStoreWithDefaults");
			const explicit = aliases.find((item) => item.name === "TestStoreWithExplicitArguments");
			if (!defaults || !explicit) {
				throw new Error("Missing generic store aliases.");
			}

			// The class declares only T. Its merged interface supplies both T's default and an additional U.
			for (const [type, key, payload] of [
				[derived, "number", "boolean"],
				[defaults, "number", "string"],
				[explicit, "string", "number"],
			] as const) {
				const members = getInheritedMembers(type, config);
				for (const [name, expected] of [
					["key", key],
					["payload", payload],
				]) {
					const actual = [...members].find(([member]) => member.name === name)?.[1];
					expect(actual?.excerpt.text, `${type.name}.${name}`).to.equal(expected);
					expect(actual?.asDeclared).to.equal(false);
				}
			}
		});

		it("does not revive a base property narrowed by an excluded merged interface", () => {
			const { store, augment, derived, config } = getStoreFixture();
			const [override] = augment.findMembersByName("value");
			for (const type of [store, derived]) {
				const visible = [...getInheritedMembers(type, config).keys()];
				expect(visible).to.include(override);
				const filtered = [
					...getInheritedMembers(type, {
						...config,
						exclude: (item) => item === augment,
					}).keys(),
				];
				expect(filtered.map((member) => member.name))
					.to.include("unrelated")
					.and.not.include("value")
					.and.not.include("payload");
			}
		});
	});

	for (const name of ["TestQualifiedKeyOverride", "TestAliasedKeyOverride"]) {
		it(`recognizes the inherited symbol redeclared by ${name}`, () => {
			const { model, items } = loadFixture();
			const derived = items.find(
				(item): item is ApiInterface => item instanceof ApiInterface && item.name === name,
			);
			if (!derived) {
				throw new Error(`Missing ${name} declaration.`);
			}
			const config = getApiItemTransformationConfigurationWithDefaults({
				apiModel: model,
				includeInheritedMembers: true,
				minimumReleaseLevel: ReleaseTag.Public,
			});

			// Both key expressions denote the same unique symbol. The original property's wider type
			// must not reappear as a second row even if the token names a different variable.
			expect(getFilteredMembers(derived, config).members).to.deep.equal(derived.members);
		});
	}
});
