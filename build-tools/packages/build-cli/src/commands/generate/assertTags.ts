/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { strict as assert } from "node:assert";
import fs from "node:fs";
import path from "node:path";
import type { FluidRepo, Package } from "@fluidframework/build-tools";
import {
	getTaskDefinitions,
	isConcurrentlyCommand,
	normalizeGlobalTaskDefinitions,
	parseConcurrentlyCommand,
	TscUtils,
} from "@fluidframework/build-tools";
import { Flags } from "@oclif/core";
import { pathExists } from "fs-extra";
import { lilconfig } from "lilconfig";
import {
	type Node,
	type NoSubstitutionTemplateLiteral,
	type NumericLiteral,
	Project,
	type SourceFile,
	type StringLiteral,
	SyntaxKind,
	ts,
} from "ts-morph";
import { PackageCommand, type PackageProcessingError } from "../../BasePackageCommand.js";
import type { PackageKind, PackageWithKind } from "../../filter.js";

/**
 * Used by `TagAssertsCommand`.
 */
export interface AssertTaggingPackageConfig {
	/**
	 * Property key is the name of the assert function.
	 * Property value is the index of the augment to tag.
	 * @remarks
	 * The function names are not handled in a scoped/qualified way, so any function imported or declared with that name will have tagging applied.
	 * This applies to the package it is in.
	 * @privateRemarks
	 * See also {@link AssertTaggingConfig.assertionFunctions}.
	 */
	assertionFunctions: { [functionName: string]: number };
}
/**
 * Key is the name of the assert function.
 * Value is the index of the augment to tag.
 * @remarks
 * The function names are not handled in a scoped/qualified way, so any function imported or declared with that name will have tagging applied.
 * See also {@link AssertTaggingPackageConfig.assertionFunctions}.
 */
type AssertionFunctions = ReadonlyMap<string, number>;

const defaultAssertionFunctions: AssertionFunctions = new Map([["assert", 1]]);

/**
 * Data aggregated about a collection of packages.
 */
interface CollectedData {
	readonly shortCodes: Map<number, Node>;
	readonly codeToMsgMap: Map<string, string>;
	maxShortCode: number;
}

/**
 * Data about a specific package.
 */
interface PackageData {
	readonly newAssertFiles: ReadonlySet<SourceFile>;
	readonly assertionFunctions: AssertionFunctions;
}

const configName = "assertTagging";
const searchPlaces = [`${configName}.config.mjs`];

export class TagAssertsCommand extends PackageCommand<typeof TagAssertsCommand> {
	static readonly summary =
		"Tags asserts by replacing their message with a unique numerical value.";

	static readonly description =
		`Tagged asserts are smaller because the message string is not included, and they're easier to aggregate for telemetry purposes.
Which functions and which of their augments get tagging depends on the configuration which is specified in the package being tagged.
Configuration is searched by walking from each package's directory up to its parents recursively looking for the first file matching one of ${JSON.stringify(searchPlaces)}.
The format of the configuration is specified by the "AssertTaggingPackageConfig" type.`;

	static readonly flags = {
		disableConfig: Flags.boolean({
			default: false,
			description:
				"Disable filtering based on the fluid-build config in the repo. Useful for testing.",
			helpGroup: "TESTING",
		}),
		validate: Flags.boolean({
			default: false,
			description:
				"Validate that asserts are well-formed such that future tagging will not fail.",
		}),
		requireTagged: Flags.boolean({
			default: false,
			description: "Error if changes would be made instead of making them.",
		}),
		...PackageCommand.flags,
	};

	protected defaultSelection = undefined;

	private readonly packageTsconfigPaths = new Map<Package, readonly string[]>();

	// TODO:
	// Refactor regex based filtering logic.
	// Consider doing one the below instead of applying this filtering here:
	// a. Add regex filter CLI option to PackageCommand.
	// b. Have packages which want to opt out do so in their own configuration.
	// c. Refactor TagAssertsCommand so it doesn't have to rely on this override and undocumented implementation details to do this filtering
	// (Ex: move the logic into an early continue in processPackages)
	// d. Refactor PackageCommand so having subclasses customize filtering is well supported
	// (ex: allow the subclass to provide a filtering predicate, perhaps via the constructor or an a method explicitly documented to be used for overriding which normally just returns true).
	//
	// The current approach isn't ideal from a readability or maintainability perspective for a few reasons:
	//
	// 1. selectAndFilterPackages is undocumented had relied on side effects.
	// To override it correctly the the subclass must know and depend on many undocumented details of the base class (like that this method sets filteredPackages, that its ok for it to modify filteredPackages).
	// This makes the base class fragile: refactoring it to work slightly differently
	// (like printing the filtered packages info inside of this function instead of after it or cache data derived from the set of filteredPackages after they are computed)
	// could break things.
	//
	// 2. Data flow is hard to follow. This method does not have inputs or outputs declared in its signature, and the values it reads from the class aren't readonly so it's hard to know what is initialized when
	// and which values are functions of which other values.
	//
	// 3. The division of responsibility here is odd. Generally the user of a PackageCommand selects which packages to apply it to on the command line.
	// Currently this is done by passing --all (as specified in the script that invokes this command),
	// and a separate regex in a config.
	// This extra config even more confusing since typically this kind of configuration is per package,
	// but in this case the config from one package is applying to multiple release groups based on the working directory the command is run in.
	// Normally configuration in a package applies to the package, and sometimes configuration for a release group lives at its root.
	// In this case configuration spanning multiple release groups lives in the root of one of them but uses the same file we would use for per package configuration which makes it hard to understand.
	// It seems like it would be more consistent with the design, and more useful generally, that if additional package filtering functionality is needed (ex: regex based filtering) that it
	// be added to PackageCommand's package filtering CLI options so all PackageCommands could use it.
	// This would remove the need to expose so many internals (like this method, filteredPackages, etc) of PackageCommand as "protected"
	// improved testability (since this logic could reside in the more testable selectAndFilterPackages free function) and keep the per package configuration files actually per package
	// while putting the cross release group configuration (--all and the regex) in the same place.
	protected override async selectAndFilterPackages(): Promise<void> {
		await super.selectAndFilterPackages();

		const context = await this.getContext();
		const { assertTagging } = context.flubConfig;
		const assertTaggingEnabledPaths = this.flags.disableConfig
			? undefined
			: assertTagging?.enabledPaths;

		// Further filter packages based on the path regex
		const before = this.filteredPackages?.length ?? 0;
		const filteredPackages: PackageWithKind[] = [];
		for (const pkg of this.filteredPackages ?? []) {
			const packagePath = context.repo.relativeToRepo(pkg.directory);

			if (
				assertTaggingEnabledPaths !== undefined &&
				!assertTaggingEnabledPaths.some((regex) => regex.test(packagePath))
			) {
				this.verbose(
					`Skipping '${pkg.name}' because '${packagePath}' doesn't match configured regexes.`,
				);
				continue;
			}

			// eslint-disable-next-line no-await-in-loop
			const tsconfigPaths = await this.getTsConfigPaths(pkg);
			if (tsconfigPaths.length === 0) {
				this.verbose(`Skipping '${pkg.name}' because no tsconfig was found.`);
				continue;
			}
			filteredPackages.push(pkg);
		}
		this.filteredPackages = filteredPackages;

		const after = this.filteredPackages?.length ?? 0;
		const difference = before - after;
		if (difference > 0) {
			this.info(
				`Filtered out ${difference} packages by regex or because they had no tsconfig.`,
			);
		}
	}

	// This should not be called due to processPackages being overridden instead.
	protected override async processPackage<TPkg extends Package>(
		_pkg: TPkg,
		_kind: PackageKind,
	): Promise<void> {
		throw new Error("Method not implemented.");
	}

	protected override async processPackages(
		packages: PackageWithKind[],
	): Promise<PackageProcessingError[]> {
		const errors: string[] = [];

		const collected: CollectedData = {
			shortCodes: new Map<number, Node>(),
			codeToMsgMap: new Map<string, string>(),
			maxShortCode: -1,
		};

		const dataMap = new Map<PackageWithKind, PackageData>();
		const config = lilconfig(configName, { searchPlaces });

		const { repo } = await this.getContext();

		for (const pkg of packages) {
			// Package configuration:
			// eslint-disable-next-line no-await-in-loop
			const tsconfigPaths = await this.getTsConfigPaths(pkg);
			// eslint-disable-next-line no-await-in-loop
			const packageConfig = await config.search(pkg.directory);
			let assertionFunctions: AssertionFunctions;
			if (packageConfig === null) {
				assertionFunctions = defaultAssertionFunctions;
			} else {
				const innerConfig = packageConfig.config as AssertTaggingPackageConfig;
				// Do some really minimal validation of the configuration.
				// TODO: replace this with robust validation, like a strongly typed utility wrapping lilconfig and typebox.
				assert(
					typeof innerConfig.assertionFunctions === "object",
					`Assert tagging config in ${packageConfig.filepath} is not valid.`,
				);
				assertionFunctions = new Map<string, number>(
					Object.entries(innerConfig.assertionFunctions),
				);
			}

			const sourceFiles = new Map<string, SourceFile>();
			for (const configPath of tsconfigPaths) {
				// Load each production project with its own compiler options.
				// To keep repository verification fast for developers,
				// the settings below skip work that assertion tagging does not need.
				const project = new Project({
					// Follow local imports, including files omitted from the tsconfig's initial file list.
					skipFileDependencyResolution: false,
					// No standard library declarations needed.
					skipLoadingLibFiles: true,
					// No ambient type packages needed.
					compilerOptions: { types: [] },
					tsConfigFilePath: configPath,
					// Avoid loading external imports; the filter below controls which files are scanned.
					// Assumes no additional local files are reachable only through external imports or
					// ambient type packages: if any exist their assertions will be missed.
					resolutionHost: (moduleResolutionHost, getCompilerOptions) => {
						// Cache resolutions to avoid repeated filesystem lookups for shared imports.
						const resolutionCache = ts.createModuleResolutionCache(
							moduleResolutionHost.getCurrentDirectory!(),
							(fileName) =>
								ts.sys.useCaseSensitiveFileNames ? fileName : fileName.toLowerCase(),
							getCompilerOptions(),
						);
						return {
							resolveModuleNames: (...args) => {
								const [
									moduleNames,
									containingFile,
									_reusedNames,
									redirectedReference,
									compilerOptions,
									containingSourceFile,
								] = args;
								return moduleNames.map((moduleName, index) => {
									const { resolvedModule } = ts.resolveModuleName(
										moduleName,
										containingFile,
										compilerOptions,
										moduleResolutionHost,
										resolutionCache,
										redirectedReference,
										containingSourceFile === undefined
											? undefined
											: ts.getModeForResolutionAtIndex(
													containingSourceFile,
													index,
													compilerOptions,
												),
									);
									if (resolvedModule === undefined) {
										return undefined;
									}
									const relativePath = path.relative(
										pkg.directory,
										resolvedModule.resolvedFileName,
									);
									return relativePath.startsWith(`..${path.sep}`) ||
										path.isAbsolute(relativePath)
										? undefined
										: resolvedModule;
								});
							},
						};
					},
				});

				// Keep only package-local sources, excluding .d.ts files. Tsconfig entries and reference directives
				// can include external files without going through the resolver, so there may be some to remove.
				const projectSources = project
					.getSourceFiles(
						// Limit to sources in the current package directory
						`${pkg.directory.replaceAll("\\", "/")}/**`,
					)
					// Exclude declaration files.
					.filter((source) => source.getExtension() !== ".d.ts");
				for (const source of projectSources) {
					sourceFiles.set(source.getFilePath(), source);
				}
			}

			this.info(
				`Processing '${pkg.name}'s (${repo.relativeToRepo(pkg.directory)}) ${sourceFiles.size} source files.`,
			);
			const newAssertFiles = this.collectAssertData(
				repo,
				sourceFiles.values(),
				assertionFunctions,
				collected,
				errors,
			);
			dataMap.set(pkg, { assertionFunctions, newAssertFiles: newAssertFiles });
		}

		// If there are errors, avoid making code changes and just report the errors.
		// Validation alone also stops here; --requireTagged still needs the simulated changes.
		if (errors.length > 0 || (this.flags.validate && !this.flags.requireTagged)) {
			return errors.map((details) => ({ packageName: undefined, details }));
		}

		const makeChanges = !this.flags.validate && !this.flags.requireTagged;

		for (const [pkg, data] of dataMap) {
			const modified = this.tagAsserts(collected, data, makeChanges);
			if (modified && this.flags.requireTagged) {
				errors.push(`Asserts would be tagged in ${pkg.name}.`);
			}
		}

		const mappingFileContents = generateShortCodeMappingFileContents(collected.codeToMsgMap);

		let existingMappingFile: string | undefined;
		try {
			existingMappingFile = fs.readFileSync(mappingFile, { encoding: "utf8" });
		} catch {
			// Leave existingMappingFile as undefined to indicate file does not exist.
		}

		// Update mapping file if changed. Leave existing file (with existing modification time) if not changed.
		if (existingMappingFile !== mappingFileContents) {
			if (this.flags.requireTagged) {
				errors.push(`Assert tagging would make changes to ${mappingFile}.`);
			}
			if (makeChanges) {
				fs.mkdirSync(targetFolder, { recursive: true });
				fs.writeFileSync(mappingFile, mappingFileContents, { encoding: "utf8" });
			}
		}

		return errors.map((details) => ({ packageName: undefined, details }));
	}

	private collectAssertData(
		repo: FluidRepo,
		sources: Iterable<SourceFile>,
		assertionFunctions: AssertionFunctions,
		collected: CollectedData,
		errors: string[],
	): Set<SourceFile> {
		const templateErrors: Node[] = [];
		const otherErrors: Node[] = [];
		const newAssertFiles = new Set<SourceFile>();

		for (const sourceFile of sources) {
			this.verbose(` Processing ${repo.relativeToRepo(sourceFile.getFilePath())}`);
			// walk the assert message params in the file
			for (const msg of getAssertMessageParams(sourceFile, assertionFunctions)) {
				const nodeKind = msg.getKind();
				switch (nodeKind) {
					// If it's a number, validate it's a shortcode
					case SyntaxKind.NumericLiteral: {
						const numLit = msg as NumericLiteral;
						if (!numLit.getText().startsWith("0x")) {
							errors.push(
								`Shortcodes must be provided by automation and be in hex format: ${numLit.getText()}\n\t${getCallsiteString(
									numLit,
								)}`,
							);
							return newAssertFiles;
						}
						const numLitValue = numLit.getLiteralValue();
						if (collected.shortCodes.has(numLitValue)) {
							// if we find two usages of the same short code then fail
							errors.push(
								`Duplicate shortcode 0x${numLitValue.toString(
									16,
								)} detected\n\t${getCallsiteString(
									// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
									collected.shortCodes.get(numLitValue)!,
								)}\n\t${getCallsiteString(numLit)}`,
							);
							return newAssertFiles;
						}
						collected.shortCodes.set(numLitValue, numLit);
						// calculate the maximun short code to ensure we don't duplicate
						collected.maxShortCode = Math.max(numLitValue, collected.maxShortCode);

						// If comment already exists, extract it for the mapping file
						const comments = msg.getTrailingCommentRanges();
						if (comments.length > 0) {
							let originalErrorText = comments[0]
								.getText()
								.replaceAll("/*", "")
								.replaceAll("*/", "")
								.trim();

							// Replace leading+trailing double quotes and backticks.
							// Only do it if the initial and final characters in the string are the only occurrences of
							// the double quotes / backticks, to avoid messing up comments that use them in a different
							// way. If we clean up the assert comments that have them, this code could go away.
							const shouldRemoveSurroundingQuotes = (input: string): boolean => {
								return (
									(input.startsWith('"') && input.indexOf('"', 1) === input.length - 1) ||
									(input.startsWith("`") && input.indexOf("`", 1) === input.length - 1)
								);
							};

							// eslint-disable-next-line max-depth
							if (shouldRemoveSurroundingQuotes(originalErrorText)) {
								// eslint-disable-next-line unicorn/prefer-string-slice
								originalErrorText = originalErrorText.substring(
									1,
									originalErrorText.length - 1,
								);
							}
							collected.codeToMsgMap.set(numLit.getText(), originalErrorText);
						}
						break;
					}
					// If it's a simple string literal, track the file for replacements later
					case SyntaxKind.StringLiteral:
					case SyntaxKind.NoSubstitutionTemplateLiteral: {
						// Tagging inserts decoded message text into a block comment.
						const literal = msg as StringLiteral | NoSubstitutionTemplateLiteral;
						if (literal.getLiteralText().includes("*/")) {
							errors.push(
								`Assertion messages must not contain '*/' because tagging inserts them into block comments.\n\t${getCallsiteString(msg)}`,
							);
							break;
						}
						newAssertFiles.add(sourceFile);
						break;
					}
					// Anything else isn't supported
					case SyntaxKind.TemplateExpression: {
						templateErrors.push(msg);
						break;
					}
					default: {
						otherErrors.push(msg);
						break;
					}
				}
			}
		}

		const errorMessages: string[] = [];
		if (templateErrors.length > 0) {
			errorMessages.push(
				`Template expressions are not supported in assertions (they'll be replaced by a short code anyway). ` +
					`Use a string literal instead.\n${templateErrors
						// eslint-disable-next-line unicorn/no-array-callback-reference
						.map(getCallsiteString)
						.join("\n")}`,
			);
		}
		if (otherErrors.length > 0) {
			errorMessages.push(
				`Unsupported argument kind:\n${otherErrors
					.map((msg) => `${SyntaxKind[msg.getKind()]}: ${getCallsiteString(msg)}`)
					.join("\n")}`,
			);
		}
		if (errorMessages.length > 0) {
			errors.push(errorMessages.join("\n\n"));
		}

		return newAssertFiles;
	}

	/**
	 * Updates source files, adding new asserts to `collected`.
	 *
	 * Returns `true` if any files were modified.
	 */
	private tagAsserts(
		collected: CollectedData,
		packageData: PackageData,
		saveChanges = true,
	): boolean {
		// eslint-disable-next-line unicorn/consistent-function-scoping
		function isStringLiteral(msg: Node): msg is StringLiteral | NoSubstitutionTemplateLiteral {
			const kind = msg.getKind();
			return (
				kind === SyntaxKind.StringLiteral ||
				// eslint-disable-next-line eqeqeq -- TODO: Is this intentional?
				kind == SyntaxKind.NoSubstitutionTemplateLiteral
			);
		}

		let modifications = false;

		// go through all the newly collected asserts and add short codes
		for (const s of packageData.newAssertFiles) {
			// another policy may have changed the file, so reload it
			s.refreshFromFileSystemSync();
			for (const msg of getAssertMessageParams(s, packageData.assertionFunctions)) {
				// here we only want to look at those messages that are strings,
				// as we validated existing short codes in collectAssertData
				if (isStringLiteral(msg)) {
					// for now we don't care about filling gaps, but possible
					const shortCode = ++collected.maxShortCode;
					collected.shortCodes.set(shortCode, msg);
					const text = msg.getLiteralText();
					const shortCodeStr = `0x${shortCode.toString(16).padStart(3, "0")}`;
					// replace the message with shortcode, and put the message in a comment
					msg.replaceWithText(`${shortCodeStr} /* ${text} */`);
					collected.codeToMsgMap.set(shortCodeStr, text);
					modifications = true;
				}
			}

			if (saveChanges) {
				s.saveSync();
			}
		}
		return modifications;
	}

	/**
	 * Resolves and caches the TypeScript configs that select a package's assert-tagging sources.
	 *
	 * @remarks
	 * Follows compiler tasks from a task expected to build production sources.
	 * Referenced projects (also expected to contain production sources) are
	 * expected to appear in the build task dependencies.
	 * The starting task is configurable and defaults to `compile:esm:packages`.
	 * Uses the root `tsconfig.json` when discovery is disabled or finds no compiler tasks.
	 *
	 * @param pkg - The package whose build configuration selects the source projects.
	 * @returns A promise resolving to unique absolute config paths, or an empty array if no config is available.
	 */
	private async getTsConfigPaths(pkg: Package): Promise<readonly string[]> {
		const cached = this.packageTsconfigPaths.get(pkg);
		if (cached !== undefined) {
			return cached;
		}
		const context = await this.getContext();
		const discoveryTask =
			context.flubConfig.assertTagging?.tsconfigDiscoveryTask ?? "compile:esm:packages";
		// Use the build system's task definitions so package overrides and inherited dependencies apply.
		const definitions =
			discoveryTask === false
				? undefined
				: getTaskDefinitions(
						pkg.packageJson,
						normalizeGlobalTaskDefinitions(context.fluidBuildConfig.tasks),
						{ isReleaseGroupRoot: pkg.isReleaseGroupRoot },
					);
		const scripts = pkg.packageJson.scripts ?? {};
		const visited = new Set<string>();
		const configPaths = new Set<string>();

		function visitCommand(command: string): void {
			// Resolve command chains, concurrently invocations, and script aliases without executing them.
			for (const step of command.split("&&")) {
				const candidate = step.trim();
				if (/^(?:tsc|fluid-tsc)(?:\s|$)/.test(candidate)) {
					const utils = TscUtils.getTscUtils(pkg.directory);
					const parsed = utils.parseCommandLine(candidate);
					if (parsed === undefined) {
						throw new Error(`Cannot parse TypeScript command in ${pkg.name}: ${candidate}`);
					}
					const configPath = utils.findConfigFile(pkg.directory, parsed);
					if (configPath === undefined || !fs.existsSync(configPath)) {
						throw new Error(`Cannot find tsconfig for ${pkg.name}: ${candidate}`);
					}
					configPaths.add(path.resolve(configPath));
				} else if (isConcurrentlyCommand(candidate)) {
					parseConcurrentlyCommand(candidate, Object.keys(scripts), visitTask, visitCommand);
				} else {
					const runScript = /^(?:npm|pnpm|yarn) run (\S+)$/.exec(candidate);
					if (runScript !== null) {
						visitTask(runScript[1]);
					}
				}
			}
		}

		function visitTask(taskReference: string): void {
			let task = taskReference;
			// Dependency-package builds must not select sources for this package.
			if (task.startsWith("^")) {
				return;
			}
			if (task.includes("#")) {
				const [packageName, taskName] = task.split("#");
				if (packageName !== pkg.name) {
					return;
				}
				task = taskName;
			}
			// Dependencies and script aliases can form cycles or reach the same task more than once.
			if (visited.has(task)) {
				return;
			}
			visited.add(task);
			const definition = definitions?.[task];
			// Only required dependencies select sources; before/after constraints describe ordering.
			for (const dependency of definition?.dependsOn ?? []) {
				visitTask(dependency);
			}
			// Alias-only tasks must not inspect an unrelated package script with the same name.
			if (definition?.script !== false) {
				for (const child of definition?.children ?? []) {
					visitTask(child);
				}
				const command = scripts[task];
				if (command !== undefined) {
					visitCommand(command);
				}
			}
		}

		if (discoveryTask !== false) {
			visitTask(discoveryTask);
		}
		if (configPaths.size === 0) {
			const rootConfig = path.join(pkg.directory, "tsconfig.json");
			if (await pathExists(rootConfig)) {
				configPaths.add(rootConfig);
			}
		}
		const result = [...configPaths];
		this.packageTsconfigPaths.set(pkg, result);
		return result;
	}
}

function getCallsiteString(msg: Node): string {
	// Use filepath:line number so that the error message can be navigated to by clicking on it in vscode.
	return `${msg.getSourceFile().getFilePath()}:${msg.getStartLineNumber()}`;
}

/**
 * Given a source file, this function will look for all assert functions contained in it and return the message parameters.
 * This includes both functions named "assert" and ones named "fail"
 * all the functions which is the message parameter
 * @param sourceFile - The file to get the assert message parameters for.
 * @returns An array of all the assert message parameters
 */
function getAssertMessageParams(
	sourceFile: SourceFile,
	assertionFunctions: ReadonlyMap<string, number>,
): Node[] {
	const calls = sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression);
	const messageArgs: Node[] = [];
	for (const call of calls) {
		const messageIndex = assertionFunctions.get(call.getExpression().getText());
		if (messageIndex !== undefined) {
			const args = call.getArguments();
			if (args.length >= messageIndex && args[messageIndex] !== undefined) {
				const messageArg = args[messageIndex];
				messageArgs.push(messageArg);
			}
		}
	}
	return messageArgs;
}

export function generateShortCodeMap(
	codeToMsgMap: Map<string, string>,
): Record<string, string> {
	const entries = Array.from(codeToMsgMap.entries()).sort();
	const record: Record<string, string> = {};
	for (const [key, value] of entries) {
		record[key] = value;
	}
	return record;
}

export function generateShortCodeMappingFileContents(
	codeToMsgMap: Map<string, string>,
): string {
	const fileContents = `/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 *
 * THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY
 */

// Auto-generated by policy-check in @fluidframework/build-tools.

export const shortCodeMap = ${JSON.stringify(generateShortCodeMap(codeToMsgMap), undefined, "\t")};
`;
	return fileContents;
}

// TODO: this should probably come from configuration (if each package can have their own) or a CLI argument.
const targetFolder = "packages/runtime/test-runtime-utils/src";

const mappingFile = path.join(targetFolder, "assertionShortCodesMap.ts");
