/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { RootContent } from "mdast";
import { format } from "prettier";

import { processDocument } from "../src/processing.js";
import { createTransformRegistry } from "../src/transformRegistry.js";

async function createTempDirectory() {
	return mkdtemp(path.join(os.tmpdir(), "markdown-magic-test-"));
}

async function processHelpRegion(source: string, extension = ".md"): Promise<string> {
	const directory = await createTempDirectory();
	const destinationPath = path.join(directory, `destination${extension}`);
	await writeFile(destinationPath, source);
	await processDocument(destinationPath, createTransformRegistry());
	return readFile(destinationPath, "utf8");
}

test("include parses Markdown into nodes before generation", async () => {
	const directory = await createTempDirectory();
	const sourcePath = path.join(directory, "source.md");
	const destinationPath = path.join(directory, "destination.md");
	await writeFile(sourcePath, "Read the [guide](https://example.com/guide).\n");
	await writeFile(
		destinationPath,
		[
			"Before.",
			"",
			`<!-- markdown-magic:begin {"transform":"include","path":"./source.md"} -->`,
			"",
			"Old content.",
			"",
			"<!-- markdown-magic:end -->",
			"",
			"After.",
		].join("\n"),
	);

	const registry = createTransformRegistry();
	const includeTransform = registry.transforms.include;
	assert(includeTransform !== undefined);
	const nodes = await includeTransform.generate(
		{ path: "./source.md" },
		registry.createContext(destinationPath, "markdown", 2),
	);

	const paragraph = nodes[0];
	assert(paragraph?.type === "paragraph");
	const link = paragraph.children[1];
	assert(link?.type === "link");
	assert.equal(link.url, "https://example.com/guide");

	await processDocument(destinationPath, registry);
	const output = await readFile(destinationPath, "utf8");
	assert.match(output, /^Before\.\n\n<!-- markdown-magic:begin/m);
	assert.match(
		output,
		/markdown-magic:begin[^\n]*-->\n<!-- prettier-ignore-start -->\n<!-- NOTE:/,
	);
	assert.match(output, /Read the \[guide\]\(https:\/\/example\.com\/guide\)\./);
	assert.match(output, /<!-- prettier-ignore-end -->\n<!-- markdown-magic:end -->/);
	assert.match(output, /<!-- markdown-magic:end -->\n\nAfter\.$/);
});

test("include rejects generated regions without modifying the destination", async () => {
	const directory = await createTempDirectory();
	const sourcePath = path.join(directory, "source.md");
	const destinationPath = path.join(directory, "destination.md");
	// The labels use different letter casing, but the parser normalizes them to the same
	// identifier. Both definitions are outside the selected first line.
	await writeFile(
		sourcePath,
		['<!-- markdown-magic:begin {"transform":"help"} -->', "<!-- markdown-magic:end -->"].join(
			"\n",
		),
	);
	const destination = [
		'<!-- markdown-magic:begin {"transform":"include","path":"./source.md"} -->',
		"Original content.",
		"<!-- markdown-magic:end -->",
	].join("\n");
	await writeFile(destinationPath, destination);

	await assert.rejects(
		processDocument(destinationPath, createTransformRegistry()),
		/Generated regions must not nest\./,
	);
	assert.equal(await readFile(destinationPath, "utf8"), destination);
});

test("include-code creates a code node", async () => {
	const directory = await createTempDirectory();
	const sourcePath = path.join(directory, "source.ts");
	const destinationPath = path.join(directory, "destination.md");
	await writeFile(sourcePath, "const value = 1;\n");

	const registry = createTransformRegistry();
	const includeCodeTransform = registry.transforms["include-code"];
	assert(includeCodeTransform !== undefined);
	const nodes = await includeCodeTransform.generate(
		{
			path: "./source.ts",
			language: "typescript",
		},
		registry.createContext(destinationPath, "markdown", 2),
	);

	assert.deepEqual(nodes, [
		{
			type: "code",
			lang: "typescript",
			value: "const value = 1;",
		},
	]);
});

for (const parser of ["markdown", "mdx"] as const) {
	test(`${parser} generated regions remain unchanged through Prettier and regeneration`, async (t) => {
		const directory = await createTempDirectory();
		t.after(async () => rm(directory, { recursive: true, force: true }));
		const destinationPath = path.join(
			directory,
			parser === "mdx" ? "example.mdx" : "example.md",
		);
		const comment = (value: string): string =>
			parser === "mdx" ? `{/* ${value} */}` : `<!-- ${value} -->`;
		const code = [
			"import {",
			"\tStagedSchemaUpgradePolicy,",
			"\tTreeViewConfigurationAlpha,",
			'} from "@fluidframework/tree/alpha";',
		].join("\n");
		const includedMarkdown = "First paragraph.\n\n```js\nconst   included =  2\n```\n";
		await writeFile(path.join(directory, "source.ts"), code);
		await writeFile(path.join(directory, "source.md"), includedMarkdown);
		await writeFile(path.join(directory, "empty.md"), "");
		const options = { parser, printWidth: 120, useTabs: true };
		const source = await format(
			[
				"# Example",
				"",
				"```js",
				"const   before=1",
				"```",
				"",
				comment(
					'markdown-magic:begin {"transform":"include-code","path":"./source.ts","language":"typescript"}',
				),
				comment("markdown-magic:end"),
				"",
				"Between regions.",
				"",
				comment('markdown-magic:begin {"transform":"include","path":"./source.md"}'),
				comment("markdown-magic:end"),
				"",
				comment('markdown-magic:begin {"transform":"include","path":"./empty.md"}'),
				comment("markdown-magic:end"),
				"",
				"```js",
				"const   after=3",
				"```",
				"",
			].join("\n"),
			options,
		);
		await writeFile(destinationPath, source);
		const registry = createTransformRegistry();
		assert.equal(await processDocument(destinationPath, registry), true);
		const generated = await readFile(destinationPath, "utf8");
		assert(generated.includes(code));
		assert(generated.includes("const   included =  2"));
		assert.equal(await format(generated, options), generated);
		assert.equal(await processDocument(destinationPath, registry), false);

		// Generated ranges must not prevent formatting the authored code after the last range.
		const edited = generated.replace("const after = 3;", "const   after=4");
		await writeFile(destinationPath, await format(edited, options));
		const formatted = await readFile(destinationPath, "utf8");
		assert(formatted.includes("const after = 4;"));
		assert(formatted.includes(code));
		assert.equal(await processDocument(destinationPath, registry), false);
		assert.equal(await format(formatted, options), formatted);
	});
}

test("include applies negative indexes from the end of the source", async () => {
	const directory = await createTempDirectory();
	const sourcePath = path.join(directory, "source.md");
	const destinationPath = path.join(directory, "destination.md");
	await writeFile(sourcePath, "# First\n# Second\n# Third\n# Fourth");

	const registry = createTransformRegistry();
	const includeTransform = registry.transforms.include;
	assert(includeTransform !== undefined);
	const nodes = await includeTransform.generate(
		{ path: "./source.md", start: -3, end: -1 },
		registry.createContext(destinationPath, "markdown", 2),
	);

	assert.equal(nodes.length, 2);
	const secondHeading = nodes[0];
	assert(secondHeading?.type === "heading");
	assert.equal(secondHeading.children[0]?.type, "text");
	assert.equal(secondHeading.children[0].value, "Second");
	const thirdHeading = nodes[1];
	assert(thirdHeading?.type === "heading");
	assert.equal(thirdHeading.children[0]?.type, "text");
	assert.equal(thirdHeading.children[0].value, "Third");
});

test("include resolves reference links defined outside the selected range", async () => {
	const directory = await createTempDirectory();
	const sourcePath = path.join(directory, "source.md");
	const destinationPath = path.join(directory, "destination.mdx");
	await writeFile(
		sourcePath,
		[
			"Read the [guide][guide] and view the ![diagram][diagram].",
			"",
			'[guide]: https://example.com/guide "Guide title"',
			"[diagram]: https://example.com/diagram.png",
		].join("\n"),
	);
	await writeFile(
		destinationPath,
		[
			`{/* markdown-magic:begin {"transform":"include","path":"./source.md","start":0,"end":1} */}`,
			"{/* markdown-magic:end */}",
		].join("\n"),
	);

	await processDocument(destinationPath, createTransformRegistry());
	const output = await readFile(destinationPath, "utf8");
	assert.match(
		output,
		/markdown-magic:begin[^\n]*\*\/}\n\n{\/\* prettier-ignore-start \*\/}\n\n{\/\* NOTE:/,
	);
	assert.match(output, /\[guide\]\(https:\/\/example\.com\/guide "Guide title"\)/);
	assert.match(output, /!\[diagram\]\(https:\/\/example\.com\/diagram\.png\)/);
	assert.doesNotMatch(output, /^\[guide\]:/m);
	assert.doesNotMatch(output, /^\[diagram\]:/m);
	assert.match(output, /{\/\* prettier-ignore-end \*\/}\n\n{\/\* markdown-magic:end \*\/}/);
});

test("include uses the first duplicate reference definition", async () => {
	const directory = await createTempDirectory();
	const sourcePath = path.join(directory, "source.md");
	const destinationPath = path.join(directory, "destination.md");

	// The document includes 2 reference declarations with the same identifier but different targets.
	// The CommonMark specification dictates that the first definition with a given identifier should be used.
	await writeFile(
		sourcePath,
		[
			"Read [the guide][guide].",
			"",
			"[Guide]: https://first.example",
			"[guide]: https://second.example",
		].join("\n"),
	);

	const registry = createTransformRegistry();
	const includeTransform = registry.transforms.include;
	assert(includeTransform !== undefined);
	const nodes = await includeTransform.generate(
		{ path: "./source.md", start: 0, end: 1 },
		registry.createContext(destinationPath, "markdown", 2),
	);

	// The included reference must resolve to the first definition. A map that replaces an
	// existing entry would resolve the reference to https://second.example instead.
	const paragraph = nodes[0];
	assert(paragraph?.type === "paragraph");
	const link = paragraph.children[1];
	assert(link?.type === "link");
	assert.equal(link.url, "https://first.example");
});

test("include does not absorb definitions into an unclosed selected construct", async () => {
	const directory = await createTempDirectory();
	const sourcePath = path.join(directory, "source.md");
	const destinationPath = path.join(directory, "destination.md");
	// The selected first two lines open a code fence but do not close it. The link definition
	// is outside the selected range.
	await writeFile(
		sourcePath,
		["```", "Selected content.", "```", "", "[guide]: https://example.com/guide"].join("\n"),
	);

	const registry = createTransformRegistry();
	const includeTransform = registry.transforms.include;
	assert(includeTransform !== undefined);
	const nodes = await includeTransform.generate(
		{ path: "./source.md", start: 0, end: 2 },
		registry.createContext(destinationPath, "markdown", 2),
	);

	// The parser closes the selected code block at the end of the selection. If the external
	// definition leaks into the selection, the code value contains an additional line.
	assert.equal(nodes.length, 1);
	assert.equal(nodes[0]?.type, "code");
	assert.equal(nodes[0].value, "Selected content.");
});

test("include rejects relative link and image targets", async () => {
	const cases = [
		{ source: "Read the [guide](./guide.md).", target: "./guide.md" },
		{
			source: "View the ![diagram][diagram].\n\n[diagram]: ../diagram.png",
			target: "../diagram.png",
		},
	];
	for (const testCase of cases) {
		const directory = await createTempDirectory();
		const sourcePath = path.join(directory, "source.md");
		const destinationPath = path.join(directory, "destination.mdx");
		await writeFile(sourcePath, testCase.source);

		const registry = createTransformRegistry();
		const includeTransform = registry.transforms.include;
		assert(includeTransform !== undefined);
		await assert.rejects(
			async () =>
				includeTransform.generate(
					{ path: "./source.md" },
					registry.createContext(destinationPath, "mdx", 2),
				),
			new RegExp(`relative link target "${testCase.target.replace(".", "\\.")}"`),
		);
	}
});

test("include-code negative indexes count a terminal empty line", async () => {
	const directory = await createTempDirectory();
	const sourcePath = path.join(directory, "source.ts");
	const destinationPath = path.join(directory, "destination.md");
	await writeFile(sourcePath, "first\nsecond\nthird\nfourth\n");

	const registry = createTransformRegistry();
	const includeCodeTransform = registry.transforms["include-code"];
	assert(includeCodeTransform !== undefined);
	const nodes = await includeCodeTransform.generate(
		{ path: "./source.ts", start: -3, end: -1 },
		registry.createContext(destinationPath, "markdown", 2),
	);

	assert.equal(nodes[0]?.type, "code");
	assert.equal(nodes[0].value, "third\nfourth");
});

test("MDX include preserves MDX nodes", async () => {
	const directory = await createTempDirectory();
	const sourcePath = path.join(directory, "source.mdx");
	const destinationPath = path.join(directory, "destination.mdx");
	await writeFile(sourcePath, '<Callout kind="note">\n\nContent\n\n</Callout>\n');

	const registry = createTransformRegistry();
	const includeTransform = registry.transforms.include;
	assert(includeTransform !== undefined);
	const nodes = await includeTransform.generate(
		{ path: "./source.mdx" },
		registry.createContext(destinationPath, "mdx", 2),
	);

	assert.equal(nodes[0]?.type, "mdxJsxFlowElement");
});

test("MDX destinations convert included Markdown comments to MDX comments", async () => {
	const directory = await createTempDirectory();
	const sourcePath = path.join(directory, "source.md");
	const destinationPath = path.join(directory, "destination.mdx");
	await writeFile(sourcePath, "<!-- Included comment. -->\n");
	await writeFile(
		destinationPath,
		[
			`{/* markdown-magic:begin {"transform":"include","path":"./source.md"} */}`,
			"{/* markdown-magic:end */}",
		].join("\n"),
	);

	await processDocument(destinationPath, createTransformRegistry());
	const output = await readFile(destinationPath, "utf8");
	assert.match(output, /\{\/\* Included comment\. \*\/\}/);
});

test("Markdown destinations convert included MDX comments to HTML comments", async () => {
	const directory = await createTempDirectory();
	const sourcePath = path.join(directory, "source.mdx");
	const destinationPath = path.join(directory, "destination.md");
	await writeFile(sourcePath, "{/* Included comment. */}\n");
	await writeFile(
		destinationPath,
		[
			`<!-- markdown-magic:begin {"transform":"include","path":"./source.mdx"} -->`,
			"<!-- markdown-magic:end -->",
		].join("\n"),
	);

	await processDocument(destinationPath, createTransformRegistry());
	const output = await readFile(destinationPath, "utf8");
	assert.match(output, /<!-- Included comment\. -->/);
});

test("Markdown destinations reject MDX nodes", async () => {
	const directory = await createTempDirectory();
	const sourcePath = path.join(directory, "source.mdx");
	const destinationPath = path.join(directory, "destination.md");
	await writeFile(sourcePath, "{value}\n");
	await writeFile(
		destinationPath,
		[
			`<!-- markdown-magic:begin {"transform":"include","path":"./source.mdx"} -->`,
			"",
			"Old content.",
			"",
			"<!-- markdown-magic:end -->",
		].join("\n"),
	);

	await assert.rejects(
		processDocument(destinationPath, createTransformRegistry()),
		/Content from .*source\.mdx.* cannot be generated in Markdown document .*destination\.md/,
	);
});

test("destination serialization rejects unknown future node types", async () => {
	const directory = await createTempDirectory();
	const destinationPath = path.join(directory, "destination.md");
	await writeFile(
		destinationPath,
		[
			`<!-- markdown-magic:begin {"transform":"future-node"} -->`,
			"",
			"Old content.",
			"",
			"<!-- markdown-magic:end -->",
		].join("\n"),
	);

	const baseRegistry = createTransformRegistry();
	const registry = {
		...baseRegistry,
		transforms: {
			...baseRegistry.transforms,
			"future-node": {
				generate: () => [{ type: "mdxFutureNode" } as unknown as RootContent],
			},
		},
	};

	await assert.rejects(processDocument(destinationPath, registry), (error: unknown) => {
		assert(error instanceof Error);
		assert.match(error.message, /cannot be generated in Markdown document/);
		assert(error.cause instanceof Error);
		assert.match(error.cause.message, /Cannot handle unknown node `mdxFutureNode`/);
		return true;
	});
});

test("infers generated heading depth from the region placement", async () => {
	const marker =
		'<!-- markdown-magic:begin {"transform":"help"} -->\n<!-- markdown-magic:end -->';
	const cases = [
		{ name: "document without headings", source: marker, expectedHeading: "# Help" },
		{
			name: "region after the document title",
			source: `# Document\n\n${marker}`,
			expectedHeading: "## Help",
		},
		{
			name: "region between sibling sections",
			source: `# Document\n\n## Before\n\n${marker}\n\n## After`,
			expectedHeading: "## Help",
		},
		{
			name: "region before a child section",
			source: `# Document\n\n## Parent\n\n${marker}\n\n### Child`,
			expectedHeading: "### Help",
		},
		{
			name: "region at the end of a section",
			source: `# Document\n\n## Section\n\nContent.\n\n${marker}`,
			expectedHeading: "## Help",
		},
	];

	for (const { name, source, expectedHeading } of cases) {
		const output = await processHelpRegion(source);
		assert.match(
			output,
			new RegExp(`^${expectedHeading.replaceAll("#", "\\#")}\\n`, "m"),
			name,
		);
	}
});

test("uses an explicit heading level as the generated heading context", async () => {
	const source = [
		"# Document",
		"",
		"#### Preceding section",
		"",
		'<!-- markdown-magic:begin {"transform":"client-requirements","headingLevel":2} -->',
		"<!-- markdown-magic:end -->",
	].join("\n");

	const output = await processHelpRegion(source);
	assert.match(output, /^## Minimum Client Requirements$/m);
	assert.match(output, /^### Supported Runtimes$/m);
});

test("rejects an explicit heading level outside the Markdown range", async () => {
	const marker =
		'<!-- markdown-magic:begin {"transform":"help","headingLevel":7} -->\n<!-- markdown-magic:end -->';

	await assert.rejects(
		processHelpRegion(marker),
		/Option "headingLevel" for "help" must be between 1 and 6/,
	);
});

test("ignores headings in generated regions when it infers heading depth", async () => {
	const source = [
		"# Document",
		"",
		'<!-- markdown-magic:begin {"transform":"help"} -->',
		"",
		"###### Stale generated heading",
		"",
		"<!-- markdown-magic:end -->",
	].join("\n");

	const firstOutput = await processHelpRegion(source);
	assert.match(firstOutput, /^## Help$/m);
	const secondOutput = await processHelpRegion(firstOutput);
	assert.equal(secondOutput, firstOutput);
});

test("infers generated heading depth in MDX", async () => {
	const source = [
		"# Document",
		"",
		'{/* markdown-magic:begin {"transform":"help"} */}',
		"{/* markdown-magic:end */}",
	].join("\n");

	const output = await processHelpRegion(source, ".mdx");
	assert.match(output, /^## Help$/m);
});

test("does not write template headings deeper than level six", async () => {
	const directory = await createTempDirectory();
	const destinationPath = path.join(directory, "destination.md");
	const source = [
		"###### Parent",
		"",
		'<!-- markdown-magic:begin {"transform":"client-requirements"} -->',
		"Old content.",
		"<!-- markdown-magic:end -->",
	].join("\n");
	await writeFile(destinationPath, source);

	await assert.rejects(
		processDocument(destinationPath, createTransformRegistry()),
		/Template heading depth exceeds 6/,
	);
	assert.equal(await readFile(destinationPath, "utf8"), source);
});
