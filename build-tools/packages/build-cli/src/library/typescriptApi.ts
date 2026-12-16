/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type {
	ExportDeclaration,
	ExportedDeclarations,
	JSDoc,
	SourceFile,
	Symbol,
} from "ts-morph";
import { Node, SyntaxKind } from "ts-morph";

import type { CommandLogger } from "../logging.js";
import type { ReleaseLevel } from "./releaseLevel.js";
import { isReleaseLevel } from "./releaseLevel.js";

interface ExportRecord {
	name: string;
	isTypeOnly: boolean;
}
interface ExportRecords {
	"@public": ExportRecord[];
	"@beta": ExportRecord[];
	"@alpha": ExportRecord[];
	"@internal": ExportRecord[];
	"@legacy @public": ExportRecord[];
	"@legacy @beta": ExportRecord[];
	"@legacy @alpha": ExportRecord[];
	/**
	 * Entries here represent exports with unrecognized tags.
	 * These may be errors or just concerns depending on context.
	 * ExportedDeclarations provides context for the origin of
	 * such cases.
	 */
	unknown: Map<
		string,
		{ exportedDecl: ExportedDeclarations; exportDecl?: ExportDeclaration; isTypeOnly: boolean }
	>;
}

export type RecognizedApiTagSets = Exclude<keyof ExportRecords, "unknown">;

/**
 * Classifies exports while preserving type-only modifiers across re-export paths.
 */
class TypeOnlyExportChecker {
	private readonly exportSymbols: Map<string, Symbol>;
	private readonly exportsBySourceFile: Map<SourceFile, Map<string, Symbol>>;

	/**
	 * Captures the main module's exports and initializes the per-module symbol cache.
	 */
	public constructor(private readonly mainSourceFile: SourceFile) {
		this.exportSymbols = new Map(
			mainSourceFile.getExportSymbols().map((symbol) => [symbol.getName(), symbol]),
		);
		this.exportsBySourceFile = new Map([[mainSourceFile, this.exportSymbols]]);
	}

	/**
	 * Gets an exported symbol, caching each module's export map on first access.
	 */
	private getExportSymbol(sourceFile: SourceFile, name: string): Symbol | undefined {
		let symbols = this.exportsBySourceFile.get(sourceFile);
		if (symbols === undefined) {
			symbols = new Map(
				sourceFile.getExportSymbols().map((symbol) => [symbol.getName(), symbol]),
			);
			this.exportsBySourceFile.set(sourceFile, symbols);
		}
		return symbols.get(name);
	}

	/**
	 * Follows star re-exports, respecting local exports and value-export paths.
	 *
	 * @returns Whether the contributing paths are type-only, or `undefined` if no
	 * unvisited path contributes the name.
	 */
	private isTypeOnlyStarExport(
		sourceFile: SourceFile,
		name: string,
		visited: Set<SourceFile>,
	): boolean | undefined {
		if (visited.has(sourceFile)) {
			return undefined;
		}
		visited.add(sourceFile);
		const symbol = this.getExportSymbol(sourceFile, name);
		if (symbol === undefined) {
			return undefined;
		}
		// Local exports shadow star exports, including type-only star exports.
		if (
			symbol
				.getDeclarations()
				.some((declaration) => declaration.getSourceFile() === sourceFile)
		) {
			return this.isTypeOnlySymbol(symbol, visited);
		}
		let typeOnly: boolean | undefined;
		for (const declaration of sourceFile.getExportDeclarations()) {
			if (declaration.hasNamedExports() || declaration.getNamespaceExport() !== undefined) {
				continue;
			}
			const target = declaration.getModuleSpecifierSourceFile();
			if (target === undefined || this.getExportSymbol(target, name) === undefined) {
				continue;
			}
			const result =
				declaration.isTypeOnly() || this.isTypeOnlyStarExport(target, name, visited);
			if (result === false) {
				return false;
			}
			if (result === true) {
				typeOnly = true;
			}
		}
		return typeOnly;
	}

	/**
	 * Follows a symbol's alias chain to recover explicit type-only export modifiers.
	 * Checks each alias separately so renamed exports retain their own classification.
	 */
	private isTypeOnlySymbol(
		exportSymbol: Symbol | undefined,
		visitedSourceFiles: Set<SourceFile>,
	): boolean {
		let symbol = exportSymbol;
		const visited = new Set<Symbol>();
		while (symbol !== undefined && !visited.has(symbol)) {
			visited.add(symbol);
			if (
				symbol.getDeclarations().every((declaration) => {
					if (Node.isNamespaceExport(declaration)) {
						return declaration
							.getParentIfKindOrThrow(SyntaxKind.ExportDeclaration)
							.isTypeOnly();
					}
					if (!Node.isExportSpecifier(declaration)) {
						return false;
					}
					const exportDeclaration = declaration.getExportDeclaration();
					if (declaration.isTypeOnly() || exportDeclaration.isTypeOnly()) {
						return true;
					}
					const target = exportDeclaration.getModuleSpecifierSourceFile();
					return (
						target !== undefined &&
						this.isTypeOnlyStarExport(target, declaration.getName(), visitedSourceFiles) ===
							true
					);
				})
			) {
				return true;
			}
			symbol = symbol.isAlias() ? symbol.getImmediatelyAliasedSymbol() : undefined;
		}
		return false;
	}

	/**
	 * Checks a main-module export using alias modifiers, symbol value declarations, and star paths.
	 */
	public isTypeOnly(name: string): boolean {
		if (this.isTypeOnlySymbol(this.exportSymbols.get(name), new Set())) {
			return true;
		}
		const symbol = this.exportSymbols.get(name);
		// A merged symbol can carry a value alongside an alias to a type-only declaration.
		const resolvedSymbol =
			symbol?.isAlias() && symbol.getValueDeclaration() === undefined
				? symbol.getAliasedSymbol()
				: symbol;
		return (
			(resolvedSymbol !== undefined &&
				resolvedSymbol.getDeclarations().length > 0 &&
				resolvedSymbol.getValueDeclaration() === undefined) ||
			this.isTypeOnlyStarExport(this.mainSourceFile, name, new Set()) === true
		);
	}
}

/**
 * API support level details.
 */
interface ApiSupportLevelInfo {
	/**
	 * The release level, derived from a corresponding TSDoc release tag.
	 */
	releaseLevel: ReleaseLevel;

	/**
	 * Whether or not the API is "legacy".
	 * @see {@link https://fluidframework.com/docs/build/releases-and-apitags#api-support-levels}
	 */
	isLegacy: boolean;
}

/**
 * Searches the given JSDocs for known release tags and returns the appropriate {@link ApiSupportLevelInfo | support details} (if any).
 */
function getSupportInfoFromDocs(jsdocs: JSDoc[]): ApiSupportLevelInfo | undefined {
	let releaseLevel: ReleaseLevel | undefined;
	let isLegacy = false;
	for (const jsdoc of jsdocs) {
		const tags = jsdoc.getTags();
		for (const tag of tags) {
			const tagName = tag.getTagName();
			if (isReleaseLevel(tagName)) {
				if (releaseLevel !== undefined) {
					throw new Error(
						`Multiple release tags found in JSDoc: ${releaseLevel} and ${tagName}. An API must have at most 1 release tag.`,
					);
				}
				releaseLevel = tagName;
			} else if (tagName === "legacy") {
				isLegacy = true;
			}
		}
	}
	return releaseLevel === undefined ? undefined : { releaseLevel: releaseLevel, isLegacy };
}

/**
 * Searches the given node's JSDocs for known release tags and returns the appropriate {@link ApiSupportLevelInfo | support details} (if any).
 */
function getNodeSupportLevel(node: Node): ApiSupportLevelInfo | undefined {
	if (Node.isJSDocable(node)) {
		return getSupportInfoFromDocs(node.getJsDocs());
	}

	// Some nodes like `ExportSpecifier` are not JSDocable per ts-morph, but
	// a JSDoc is present.
	const jsdocChildren = node.getChildrenOfKind(SyntaxKind.JSDoc);
	if (jsdocChildren.length > 0) {
		return getSupportInfoFromDocs(jsdocChildren);
	}

	// Some nodes like `VariableDeclaration`s are not JSDocable, but an ancestor
	// like `VariableStatement` is and may contain tag.
	const parent = node.getParent();
	if (parent !== undefined) {
		return getNodeSupportLevel(parent);
	}

	return undefined;
}

function getTagsFromApiLevel(level: ApiSupportLevelInfo): RecognizedApiTagSets {
	const { releaseLevel: releaseTag, isLegacy } = level;
	switch (releaseTag) {
		case "public": {
			return isLegacy ? "@legacy @public" : "@public";
		}
		case "beta": {
			return isLegacy ? "@legacy @beta" : "@beta";
		}
		case "alpha": {
			return isLegacy ? "@legacy @alpha" : "@alpha";
		}
		case "internal": {
			if (isLegacy) {
				throw new Error("@legacy + @internal is not supported. Use @internal only.");
			}
			return "@internal";
		}
		default: {
			throw new Error(`Unknown release tag: ${releaseTag}`);
		}
	}
}

/**
 * Searches the given node's JSDocs for known release tags and returns the appropriate {@link RecognizedApiTagSets | API tags} (if any).
 */
function getNodeApiTagSet(node: Node): RecognizedApiTagSets | undefined {
	const supportInfo = getNodeSupportLevel(node);
	if (supportInfo === undefined) {
		return undefined;
	}

	try {
		return getTagsFromApiLevel(supportInfo);
	} catch (error) {
		throw new Error(
			`Error getting API tags for ${node.getSymbol()} at ${node
				.getSourceFile()
				.getFilePath()}:${node.getStartLineNumber()}${(error as Error).message ? `: ${(error as Error).message}` : ""}`,
		);
	}
}

/**
 * Given a source file, extracts all of the named exports and associated API support tags.
 * Named exports without a recognized tag are placed in unknown array.
 */
export function getApiExports(
	sourceFile: SourceFile,
	treatmentOfMissing: "throwForMissing" | "warnForMissing",
	log: CommandLogger,
): ExportRecords {
	const exported = sourceFile.getExportedDeclarations();
	const typeOnlyChecker = new TypeOnlyExportChecker(sourceFile);
	const records: ExportRecords = {
		"@public": [],
		"@beta": [],
		"@alpha": [],
		"@legacy @public": [],
		"@legacy @beta": [],
		"@legacy @alpha": [],
		"@internal": [],
		unknown: new Map(),
	};
	// We can't (don't know how to) distinguish duplication in exports
	// from a type and a value export. We expect however that those will
	// share the same tag. Track and throw if there are different tags.
	const foundNameTags = new Map<string, RecognizedApiTagSets>();
	for (const [name, exportedDecls] of exported.entries()) {
		const typeOnly = typeOnlyChecker.isTypeOnly(name);
		// Watch for the case where we have no export declarations. This can happen
		// for re-exports of the form `export { something } from "somewhere"` where
		// `something` is not declared in the file. In this case we won't be able to
		// find tags in source, so treat as error or warning depending on context.
		if (exportedDecls.length === 0) {
			const message = `No export declarations found for "${name}"`;
			if (treatmentOfMissing === "throwForMissing") {
				throw new Error(message);
			} else {
				log.warning(message);
			}
		}

		for (const exportedDecl of exportedDecls) {
			const tagSet = getNodeApiTagSet(exportedDecl);
			const existingTagSet = foundNameTags.get(name);
			if (tagSet === undefined) {
				// Overloads might only have JSDocs for first of set; so ignore
				// secondary exports without recognized tag.
				if (existingTagSet === undefined) {
					records.unknown.set(name, { exportedDecl, isTypeOnly: typeOnly });
				}
			} else if (existingTagSet === undefined) {
				records[tagSet].push({ name, isTypeOnly: typeOnly });
				foundNameTags.set(name, tagSet);
			} else if (tagSet !== existingTagSet) {
				throw new Error(
					`${name} has been exported twice with different api tags.\nFirst as ${existingTagSet} and now as ${tagSet} from ${exportedDecl
						.getSourceFile()
						.getFilePath()}:${exportedDecl.getStartLineNumber()}.`,
				);
			}
		}
	}

	// If we have found tags for all things exported, then nothing else left to look for.
	if (records.unknown.size === 0) {
		return records;
	}

	// Otherwise, look for some special cases where tag tagging may appear in source itself.

	// Note that these are not exported declarations, but specifically
	// given file's export declarations.
	const exportDeclarations = sourceFile.getExportDeclarations();
	for (const exportDeclaration of exportDeclarations) {
		// Uncomment below lines for some extra debugging help to show document structure:
		// console.log(
		// 	`export @ ${exportDeclaration.getStartLineNumber()} has children:\n\t${exportDeclaration
		// 		.getChildren()
		// 		.map((c) => c.getKindName())
		// 		.join("\n\t")}`,
		// );

		// Look first for namespace exports like `export * as foo`.
		for (const namespaceDecl of exportDeclaration.getChildrenOfKind(
			SyntaxKind.NamespaceExport,
		)) {
			const name = namespaceDecl.getName();
			const unknownExported = records.unknown.get(name);
			if (unknownExported !== undefined) {
				log.warning(
					`namespace exports of the form 'export * as foo' are speculatively supported. See ${sourceFile.getFilePath()}:${namespaceDecl.getStartLineNumber()}:\n${namespaceDecl.getText()}`,
				);
				const namespaceTagSet = getNodeApiTagSet(exportDeclaration);
				if (namespaceTagSet === undefined) {
					unknownExported.exportDecl = exportDeclaration;
				} else {
					records[namespaceTagSet].push({
						name,
						isTypeOnly: unknownExported.isTypeOnly,
					});
					records.unknown.delete(name);
					if (records.unknown.size === 0) {
						return records;
					}
				}
			}
		}

		// Then process named exports. Common case for named export is patch for api-extractor
		// limitation on namespace exports:
		//   import * as foo from "bar";
		//   export { foo }
		// Entire foo namespace may be tagged by:
		//   export {
		//     /** @internal */
		//     foo
		//   }
		// Note that per namespace tags maybe different than the namespace. To avoid any
		// accidental exposure only tag a namespace with the most limited tag present.
		for (const exportSpecifier of exportDeclaration.getNamedExports()) {
			const name = exportSpecifier.getName();
			const unknownExported = records.unknown.get(name);
			if (unknownExported !== undefined) {
				const exportTagSet = getNodeApiTagSet(exportSpecifier);
				if (exportTagSet === undefined) {
					unknownExported.exportDecl = exportDeclaration;
				} else {
					records[exportTagSet].push({
						name,
						isTypeOnly: unknownExported.isTypeOnly,
					});
					records.unknown.delete(name);
					if (records.unknown.size === 0) {
						return records;
					}
				}
			}
		}
	}

	return records;
}

/**
 * Searches given source file for the package documentation (first
 * `@packageDocumentation` tagged comment).
 *
 * @returns Found full text of the package documentation or empty string.
 *
 * @privateRemarks
 * If we find trouble with practical extraction, consider replicating api-extractor's logic at:
 * {@link https://github.com/microsoft/rushstack/blob/main/apps/api-extractor/src/aedoc/PackageDocComment.ts}
 *
 * Here a simplified approach is taken leveraging ts-morph's comment organization.
 */
export function getPackageDocumentationText(sourceFile: SourceFile): string {
	const statements = sourceFile.getStatementsWithComments();
	for (const statement of statements) {
		const comments = statement.getLeadingCommentRanges();
		for (const comment of comments) {
			const jsDoc = comment.getText();
			if (jsDoc.includes("@packageDocumentation")) {
				return `${jsDoc}\n`;
			}
		}
	}

	return "";
}
