/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

"use strict";

const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");

const registry =
	"https://pkgs.dev.azure.com/fluidframework/internal/_packaging/internal_AllPackages/npm/registry/";
const compatLock = "packages/test/test-version-utils/compat-workspaces/full/pnpm-lock.yaml";
const dependencyFiles = ["pnpm-lock.yaml", "pnpm-workspace.yaml"];
const committedLockFile = "committed-pnpm-lock.yaml";
const baselineLockFile = "baseline-pnpm-lock.yaml";
const driftReportFile = "baseline-environment-drift.json";
const artifactFiles = [...dependencyFiles, baselineLockFile, driftReportFile];
const preparationBranch = "refs/heads/test/anthony-server-perf-client";
const consumerBranches = [
	preparationBranch,
	"refs/heads/test/anthony-server-perf-client-cleanup",
];
// The cleanup consumer has the same dependency inputs as this shared consumer commit.
// A frozen install still rejects manifest or lockfile drift.
const primaryConsumerSha = "74c9537ebb48d18c0d7222928f5c5767316016e0";
const lockSource = Symbol("lockSource");
const baseVersion = "0.0.0-437736-test";
const fixedVersion = "0.0.0-437742-test";
// SHA256 values from the verified 437742 pack and 437745 publication receipts.
const fixedTarballSha256 = {
	"@fluidframework/gitresources":
		"355c13946eae1db0665a8511bc6a650d493814add4608ed404b61151da62dc14",
	"@fluidframework/protocol-base":
		"3d28f2143e61301ae7e0682541a1c6fb05cb1f81cfe8586198d44fd04f2a65a9",
	"@fluidframework/server-lambdas":
		"3bc11a02f867023eb5476a96c4ebc04a1adfdb6de0b11294e78db71546fcede3",
	"@fluidframework/server-lambdas-driver":
		"7a92c0f69d642c73477fec49d59fb95b1bae24da960cf5694774f7c802bf1bc8",
	"@fluidframework/server-local-server":
		"54d48cd7dc3f1ae05c87f6572ab4559d2a325fc11cfd09410f28929559b028d9",
	"@fluidframework/server-memory-orderer":
		"ff3a539ecaa77e47e292aaa6e8cc16f430fa6692bc76f50a9c515fbf40ba09f6",
	"@fluidframework/server-services-client":
		"a79dd722e7ccd36e9dd39760b03350fd9fad24b8edfd807f5107d1ca1e3762d2",
	"@fluidframework/server-services-core":
		"08466d39a146843aef1b14c0192fc5b2735bce9ba23cee9f9389c99a8cba6727",
	"@fluidframework/server-services-shared":
		"ad4f6214f1ac564d449bf764f05c487689ebd09fdf5a69b34a393282932adcf1",
	"@fluidframework/server-services-telemetry":
		"7e38223d8a44899749e86d9b4b790b3ac88312890340698ce4d3463bc6da2e1f",
	"@fluidframework/server-services-utils":
		"04ffd5010cb447e1d5ab2ed1b05197a715367abda03ba5f31e590198520d555f",
	"@fluidframework/server-test-utils":
		"14d42ebc68b5fb4fad96e2cdc6a36d26014aa5a148770e05fbc6a50598b56563",
	tinylicious: "bfa18dd19e274cfa486735ab496f9e3d3cde8beb72d822c2a768ae4f882a4d99",
};
const serverBranches = [
	"refs/heads/test/anthony-server-perf-base",
	"refs/heads/test/anthony-server-perf-fix",
];
const serverSources = {
	[baseVersion]: {
		id: 437736,
		sourceBranch: serverBranches[0],
		sourceVersion: "8c89eda75d2d638a592c57bff5cb35289fb4acee",
	},
	[fixedVersion]: {
		id: 437742,
		sourceBranch: serverBranches[1],
		sourceVersion: "0520378c0fb10f257056877df11382dea6c98bc1",
	},
};

function check(condition, message) {
	if (!condition) {
		throw new Error(message);
	}
}

function hash(file) {
	return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function json(file) {
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

function command(executable, args, cwd) {
	return execFileSync(executable, args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "inherit"],
		maxBuffer: 16 * 1024 * 1024,
	}).trim();
}

function validateVersion(version) {
	const match = /^0\.0\.0-([1-9]\d*)-test$/.exec(version);
	check(match !== null, "serverTestVersion must be 0.0.0-<buildId>-test.");
	check(Number.isSafeInteger(Number(match[1])), "Server build ID is out of range.");
	return Number(match[1]);
}

function serverClosure(root) {
	const packagesRoot = path.join(root, "server/routerlicious/packages");
	const manifests = new Map(
		fs
			.readdirSync(packagesRoot, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => path.join(packagesRoot, entry.name, "package.json"))
			.filter((file) => fs.existsSync(file))
			.map((file) => {
				const manifest = json(file);
				return [manifest.name, manifest];
			}),
	);
	const names = new Set();
	function visit(name) {
		if (names.has(name)) {
			return;
		}
		const manifest = manifests.get(name);
		check(
			manifest !== undefined && manifest.private !== true,
			`Unpublished server package: ${name}`,
		);
		names.add(name);
		for (const dependency of Object.keys({
			...manifest.dependencies,
			...manifest.optionalDependencies,
		})) {
			if (manifests.has(dependency)) {
				visit(dependency);
			}
		}
	}
	visit("tinylicious");
	visit("@fluidframework/server-local-server");
	const published = new Set(
		fs
			.readFileSync(path.join(root, "server/routerlicious/feeds/internal-test.txt"), "utf8")
			.trim()
			.split(/\r?\n/),
	);
	for (const name of names) {
		check(published.has(name), `${name} is missing from the server test feed package list.`);
	}
	return [...names].sort();
}

function parseLock(root, contents) {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fluid-ci-lab-yaml-"));
	try {
		fs.writeFileSync(
			path.join(directory, "package.json"),
			JSON.stringify({
				private: true,
				packageManager: json(path.join(root, "package.json")).packageManager,
				dependencies: { yaml: "2.8.2" },
			}),
		);
		fs.copyFileSync(path.join(root, ".npmrc"), path.join(directory, ".npmrc"));
		const args = [
			"install",
			"--dir",
			directory,
			"--ignore-workspace",
			"--ignore-scripts",
			"--no-frozen-lockfile",
		];
		const hook = path.join(root, ".pnpmfile.cjs");
		if (fs.existsSync(hook)) {
			args.push(`--config.pnpmfile=${hook}`);
		}
		execFileSync("pnpm", args, {
			cwd: root,
			stdio: ["ignore", 2, 2],
		});
		// Parse the complete source: the YAML CLI rejects some valid stream chunk boundaries.
		const parser = require(path.join(directory, "node_modules", "yaml"));
		const documents = parser.parseAllDocuments(contents.toString("utf8"), { strict: true });
		check(documents.length === 1, "Lockfile must contain exactly one YAML document.");
		const document = documents[0];
		if (document.errors.length > 0) {
			throw document.errors[0];
		}
		for (const warning of document.warnings) {
			console.error(warning);
		}
		const lock = JSON.parse(JSON.stringify(document));
		const source = contents.toString("utf8");
		const scalars = [];
		function visit(node, location, key = false) {
			if (node?.items !== undefined) {
				for (const [index, item] of node.items.entries()) {
					if (item?.key !== undefined) {
						visit(item.key, [...location, item.key.value], true);
						visit(item.value, [...location, item.key.value]);
					} else {
						visit(item, [...location, index]);
					}
				}
			} else if (typeof node?.value === "string") {
				scalars.push({ location, key, value: node.value, range: node.range.slice(0, 2) });
			}
		}
		visit(document.contents, []);
		Object.defineProperty(lock, lockSource, { value: { source, scalars } });
		return lock;
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
}

function packageKey(snapshot) {
	return snapshot.split("(")[0];
}

function packageName(snapshot) {
	const key = packageKey(snapshot);
	return key.slice(0, key.lastIndexOf("@"));
}

function snapshotReference(lock, name, reference) {
	const key = `${name}@${reference}`;
	check(
		typeof reference === "string" &&
			(lock.snapshots[key] !== undefined || lock.snapshots[reference] !== undefined),
		`Missing committed dependency snapshot: ${key}`,
	);
	return lock.snapshots[key] === undefined ? reference : key;
}

function legacyPolicy(lock, names) {
	check(String(lock.lockfileVersion) === "9.0", "Unsupported committed lockfile format.");
	const selected = new Set(names);
	const dependencies = (snapshot) => ({
		...snapshot.dependencies,
		...snapshot.optionalDependencies,
	});
	const roots = Object.keys(lock.snapshots)
		.filter(
			(key) =>
				!selected.has(packageName(key)) &&
				Object.keys(dependencies(lock.snapshots[key])).some((name) => selected.has(name)),
		)
		.sort();
	check(roots.length > 0, "No historical client dependencies found in the committed lock.");
	const snapshots = {};
	const packages = {};
	const overrides = {};
	const pending = [...roots];
	while (pending.length > 0) {
		const key = pending.pop();
		if (snapshots[key] !== undefined) {
			continue;
		}
		const snapshot = lock.snapshots[key];
		const plain = packageKey(key);
		const metadata = lock.packages[plain];
		check(
			typeof metadata?.resolution?.integrity === "string",
			`Missing committed legacy integrity: ${plain}`,
		);
		snapshots[key] = snapshot;
		packages[plain] = metadata;
		for (const [name, reference] of Object.entries(dependencies(snapshot))) {
			pending.push(snapshotReference(lock, name, reference));
			if (selected.has(name)) {
				const selector = `${plain}>${name}`;
				const version = packageKey(reference);
				check(
					/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version),
					`Unsupported legacy override target: ${selector} -> ${reference}`,
				);
				check(
					overrides[selector] === undefined || overrides[selector] === version,
					`Conflicting legacy peer-context resolutions: ${selector}`,
				);
				overrides[selector] = version;
			}
		}
	}
	const lookups = new Set(roots.map(packageName));
	const importers = [];
	for (const [importer, groups] of Object.entries(lock.importers)) {
		for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
			for (const [name, value] of Object.entries(groups[field] ?? {})) {
				check(
					selected.has(name) || !selected.has(packageName(value.version)),
					`Uncovered historical server alias: ${importer} ${name}`,
				);
				if (roots.includes(`${name}@${value.version}`) || roots.includes(value.version)) {
					lookups.add(name);
					importers.push({ importer, field, name, reference: value });
				}
			}
		}
	}
	importers.sort((left, right) =>
		`${left.importer}:${left.field}:${left.name}`.localeCompare(
			`${right.importer}:${right.field}:${right.name}`,
		),
	);
	return { roots, snapshots, packages, overrides, importers, lookups: [...lookups].sort() };
}

function legacySummary(policy, committedLockSha256) {
	// These selectors describe installed historical edges, not pnpm configuration.
	return {
		committedLockSha256,
		roots: policy.roots,
		overrides: policy.overrides,
		importers: policy.importers,
		snapshotCount: Object.keys(policy.snapshots).length,
		packageCount: Object.keys(policy.packages).length,
	};
}

function validateLegacyLock(policy, lock, onMismatch) {
	const mismatches = [];
	function compare(section, key, field, expected, actual) {
		if (isDeepStrictEqual(expected, actual)) {
			return;
		}
		if (
			expected !== null &&
			actual !== null &&
			typeof expected === "object" &&
			typeof actual === "object" &&
			Array.isArray(expected) === Array.isArray(actual)
		) {
			for (const name of [
				...new Set([...Object.keys(expected), ...Object.keys(actual)]),
			].sort()) {
				compare(section, key, [...field, name], expected[name], actual[name]);
			}
			return;
		}
		mismatches.push({
			section,
			key,
			field,
			expectedPresent: expected !== undefined,
			actualPresent: actual !== undefined,
			expected,
			actual,
		});
	}
	for (const { importer, field, name, reference } of policy.importers) {
		compare(
			"importers",
			importer,
			[field, name],
			reference,
			lock.importers?.[importer]?.[field]?.[name],
		);
	}
	for (const section of ["snapshots"]) {
		for (const [key, expected] of Object.entries(policy[section])) {
			compare(section, key, [], expected, lock[section]?.[key]);
		}
	}
	if (mismatches.length > 0) {
		for (const mismatch of mismatches) {
			console.error(`CI lab legacy mismatch: ${JSON.stringify(mismatch)}`);
		}
		onMismatch?.(mismatches);
		const first = mismatches[0];
		check(
			false,
			first.section === "importers"
				? `Committed legacy importer changed: ${first.key} ${first.field[1]}`
				: `Committed legacy ${first.section} changed: ${first.key}`,
		);
	}
}

function captureLegacyFailure(
	output,
	committedContents,
	resolvedContents,
	mismatches,
	consumerSha,
	reason = "Protected legacy dependency validation failed.",
) {
	check(path.isAbsolute(output), "Diagnostic output must be absolute.");
	const directory = path.join(path.dirname(output), "lab-dependency-diagnostics-unusable");
	fs.mkdirSync(directory, { recursive: true });
	const failure = fs.mkdtempSync(path.join(directory, "failure-"));
	fs.writeFileSync(path.join(failure, committedLockFile), committedContents);
	fs.writeFileSync(path.join(failure, "failed-resolved-pnpm-lock.yaml"), resolvedContents);
	const diagnostic = {
		diagnosticOnly: true,
		usableAsPreparation: false,
		reason,
		buildId: process.env.BUILD_BUILDID,
		consumerSha,
		serverVersion: process.env.CI_LAB_SERVER_VERSION,
		registry,
		node: process.version,
		mismatches,
		files: Object.fromEntries(
			[committedLockFile, "failed-resolved-pnpm-lock.yaml"].map((file) => [
				file,
				hash(path.join(failure, file)),
			]),
		),
	};
	fs.writeFileSync(
		path.join(failure, "diagnostic.json"),
		`${JSON.stringify(diagnostic, null, 2)}\n`,
	);
	console.log("##vso[task.setvariable variable=CI_LAB_DIAGNOSTICS_CAPTURED]true");
	return failure;
}

function validateLegacyEvidence(policy, resolved) {
	check(Array.isArray(resolved), "Missing installed legacy dependency evidence.");
	for (const [selector, version] of Object.entries(policy.overrides)) {
		check(
			resolved.some((entry) => entry.selector === selector && entry.version === version),
			`Missing installed legacy edge: ${selector}`,
		);
	}
	for (const entry of resolved) {
		check(
			policy.overrides[entry.selector] === entry.version &&
				typeof entry.parentManifestPath === "string" &&
				typeof entry.manifestPath === "string" &&
				/^[a-f0-9]{64}$/.test(entry.manifestSha256),
			`Invalid installed legacy edge: ${entry.selector}`,
		);
	}
}

function installedLegacyEvidence(root, policy) {
	const listing = JSON.parse(
		command(
			"pnpm",
			["list", "--recursive", "--depth", "Infinity", "--json", ...policy.lookups],
			root,
		),
	);
	const parents = new Map();
	function collect(node) {
		if (node.path !== undefined) {
			const file = path.join(node.path, "package.json");
			if (fs.existsSync(file)) {
				const manifest = json(file);
				const key = `${manifest.name}@${manifest.version}`;
				if (policy.roots.some((entry) => packageKey(entry) === key)) {
					parents.set(fs.realpathSync(file), key);
				}
			}
		}
		for (const child of Object.values({
			...node.dependencies,
			...node.devDependencies,
			...node.optionalDependencies,
		})) {
			collect(child);
		}
	}
	for (const node of listing) {
		collect(node);
	}
	for (const key of policy.roots) {
		check(
			[...parents.values()].includes(packageKey(key)),
			`Missing installed legacy root: ${key}`,
		);
	}
	const visited = new Set();
	const resolved = [];
	const relative = (file) => path.relative(root, file).split(path.sep).join("/");
	function visit(file, parent) {
		if (visited.has(file)) {
			return;
		}
		visited.add(file);
		for (const [selector, version] of Object.entries(policy.overrides)) {
			if (!selector.startsWith(`${parent}>`)) {
				continue;
			}
			const name = selector.slice(parent.length + 1);
			const child = resolveManifest(file, name);
			const manifest = json(child);
			check(
				manifest.name === name && manifest.version === version,
				`Installed legacy edge changed: ${selector} -> ${manifest.version}, expected ${version}`,
			);
			resolved.push({
				selector,
				version,
				parentManifestPath: relative(file),
				manifestPath: relative(child),
				manifestSha256: hash(child),
			});
			visit(child, `${name}@${version}`);
		}
	}
	for (const [file, key] of parents) {
		visit(file, key);
	}
	resolved.sort((left, right) =>
		`${left.selector}:${left.parentManifestPath}`.localeCompare(
			`${right.selector}:${right.parentManifestPath}`,
		),
	);
	validateLegacyEvidence(policy, resolved);
	return resolved;
}

function specifierPlan(committed, names, version) {
	validateVersion(version);
	const entries = [];
	for (const importer of Object.keys(committed.importers).sort()) {
		for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
			for (const name of Object.keys(committed.importers[importer][field] ?? {}).sort()) {
				if (names.includes(name)) {
					const before = committed.importers[importer][field][name].specifier;
					check(
						typeof before === "string" && !before.startsWith("catalog:"),
						`Unsupported server dependency specifier: ${importer} ${name}`,
					);
					entries.push({ importer, field, name, before, after: version });
				}
			}
		}
	}
	check(entries.length > 0, "No current workspace server dependencies found.");
	return {
		entries,
		sha256: createHash("sha256").update(JSON.stringify(entries)).digest("hex"),
	};
}

function rewriteSpecifiers(root, plan) {
	const manifests = new Map();
	for (const { importer, field, name, before, after } of plan.entries) {
		const file = path.resolve(root, ...importer.split("/"), "package.json");
		check(
			file.startsWith(`${path.resolve(root)}${path.sep}`),
			"Importer escapes the workspace.",
		);
		const manifest = manifests.get(file) ?? json(file);
		check(
			manifest[field]?.[name] === before || manifest[field]?.[name] === after,
			`Workspace dependency changed before lab setup: ${importer} ${name}`,
		);
		manifest[field][name] = after;
		manifests.set(file, manifest);
	}
	for (const [file, manifest] of manifests) {
		fs.writeFileSync(file, `${JSON.stringify(manifest, null, "\t")}\n`);
	}
}

function validateMainLock(committed, actual, plan, names, version, policy, onMismatch) {
	for (const { importer, field, name, after } of plan.entries) {
		const entry = actual.importers?.[importer]?.[field]?.[name];
		check(
			entry?.specifier === after &&
				typeof entry.version === "string" &&
				packageKey(entry.version) === version,
			`Current workspace server dependency not selected: ${importer} ${name}`,
		);
	}
	for (const name of names) {
		check(
			typeof actual.packages?.[`${name}@${version}`]?.resolution?.integrity === "string" &&
				Object.keys(actual.snapshots).some((key) => packageKey(key) === `${name}@${version}`),
			`Missing arm package: ${name}`,
		);
	}
	for (const key of [...new Set([...Object.keys(committed), ...Object.keys(actual)])]) {
		if (!["packages", "snapshots", "importers"].includes(key)) {
			check(
				isDeepStrictEqual(committed[key], actual[key]),
				`Committed pnpm setting changed: ${key}`,
			);
		}
	}
	for (const [key, snapshot] of Object.entries(actual.snapshots)) {
		for (const field of ["dependencies", "optionalDependencies"]) {
			for (const [name, reference] of Object.entries(snapshot[field] ?? {})) {
				check(
					actual.snapshots[`${name}@${reference}`] !== undefined ||
						actual.snapshots[reference] !== undefined,
					`Missing dependency snapshot: ${key} ${name} ${reference}`,
				);
			}
		}
	}
	validateLegacyLock(policy, actual, onMismatch);
	return {
		mechanism: "baseline-derived-v1",
		protectedSnapshots: Object.keys(policy.snapshots).length,
		protectedImporterAliases: policy.importers.length,
	};
}

function baselineDrift(committed, baseline, committedContents, baselineContents) {
	const differences = [];
	function compare(location, expected, actual) {
		if (isDeepStrictEqual(expected, actual)) {
			return;
		}
		if (
			expected !== null &&
			actual !== null &&
			typeof expected === "object" &&
			typeof actual === "object" &&
			Array.isArray(expected) === Array.isArray(actual)
		) {
			for (const key of [
				...new Set([...Object.keys(expected), ...Object.keys(actual)]),
			].sort()) {
				compare([...location, key], expected[key], actual[key]);
			}
			return;
		}
		differences.push({
			location,
			expectedPresent: expected !== undefined,
			actualPresent: actual !== undefined,
			...(expected === undefined ? {} : { expected }),
			...(actual === undefined ? {} : { actual }),
		});
	}
	compare([], committed, baseline);
	const integrityAlgorithms = {};
	for (const entry of differences) {
		if (entry.location.at(-1) === "integrity") {
			const transition = `${entry.expected?.split("-")[0] ?? "missing"}->${entry.actual?.split("-")[0] ?? "missing"}`;
			integrityAlgorithms[transition] = (integrityAlgorithms[transition] ?? 0) + 1;
		}
	}
	return {
		schemaVersion: 1,
		committedLockSha256: createHash("sha256").update(committedContents).digest("hex"),
		baselineLockSha256: createHash("sha256").update(baselineContents).digest("hex"),
		differenceCount: differences.length,
		integrityAlgorithms,
		deprecatedChanges: differences.filter((entry) => entry.location.at(-1) === "deprecated")
			.length,
		peerContextChanges: differences.filter(
			(entry) =>
				entry.location.some(
					(part) =>
						part.includes("(") ||
						part === "peerDependencies" ||
						part === "transitivePeerDependencies",
				) ||
				[entry.expected, entry.actual].some(
					(value) => typeof value === "string" && value.includes("("),
				),
		).length,
		differences,
	};
}

function deriveFixedLock(lock, names, before, after, integrities) {
	validateVersion(before);
	validateVersion(after);
	check(before !== after, "The derived arm must have a different server version.");
	check(
		isDeepStrictEqual(Object.keys(integrities).sort(), [...names].sort()),
		"Fixed integrity package closure changed.",
	);
	const parsed = lock[lockSource];
	check(parsed !== undefined, "Missing parsed lock source ranges.");
	const { source, scalars } = parsed;
	const edits = [];
	const allowed = [];
	function reference(value, name) {
		let remaining = value;
		for (const candidate of names) {
			const prefix = `${candidate}@${before}`;
			if (remaining === prefix || remaining.startsWith(`${prefix}(`)) {
				remaining = remaining.slice(prefix.length);
				break;
			}
		}
		if (names.includes(name) && (remaining === before || remaining.startsWith(`${before}(`))) {
			remaining = remaining.slice(before.length);
		}
		for (const candidate of names) {
			for (const end of ["(", ")"]) {
				remaining = remaining.replaceAll(
					`(${candidate}@${before}${end}`,
					`(${candidate}@<arm>${end}`,
				);
			}
		}
		return !remaining.includes(before);
	}
	for (const scalar of scalars) {
		if (!scalar.value.includes(before)) {
			continue;
		}
		const { location: at, value, key } = scalar;
		const record = ["packages", "snapshots"].includes(at[0]);
		const own =
			record &&
			names.includes(packageName(at[1])) &&
			packageKey(at[1]) === `${packageName(at[1])}@${before}`;
		const importerReference =
			at[0] === "importers" &&
			at.length === 5 &&
			["dependencies", "devDependencies", "optionalDependencies"].includes(at[2]) &&
			["specifier", "version"].includes(at[4]);
		const packageReference =
			record &&
			at.length === 4 &&
			["dependencies", "optionalDependencies", "peerDependencies"].includes(at[2]);
		const valid =
			key && record && at.length === 2
				? reference(value)
				: !key && (importerReference || packageReference)
					? reference(value, at[3])
					: !key && own && at.length === 4 && at[2] === "resolution" && at[3] === "tarball";
		check(
			valid,
			`Baseline version occurs outside selected package records/references: ${at.join(".")}`,
		);
		allowed.push(scalar.range);
	}
	let substitutions = 0;
	for (
		let offset = source.indexOf(before);
		offset !== -1;
		offset = source.indexOf(before, offset + before.length)
	) {
		check(
			allowed.some(([start, end]) => offset >= start && offset + before.length <= end),
			"Baseline version occurs outside an approved YAML scalar.",
		);
		edits.push({ start: offset, end: offset + before.length, value: after });
		substitutions++;
	}
	check(substitutions > 0, "Baseline lock contains no selected server version.");
	for (const name of names) {
		const key = `${name}@${before}`;
		check(lock.packages[key] !== undefined, `Baseline package is missing: ${key}`);
		const matches = scalars.filter(
			(entry) =>
				!entry.key &&
				isDeepStrictEqual(entry.location, ["packages", key, "resolution", "integrity"]),
		);
		check(matches.length === 1, `Expected one package integrity scalar: ${key}`);
		check(
			/^(?:sha1|sha256|sha384|sha512)-[A-Za-z0-9+/]+=*$/.test(integrities[name]),
			`Invalid fixed package integrity: ${name}`,
		);
		const [start, end] = matches[0].range;
		const original = source.slice(start, end);
		const value = original.startsWith('"')
			? JSON.stringify(integrities[name])
			: original.startsWith("'")
				? `'${integrities[name]}'`
				: integrities[name];
		edits.push({ start, end, value });
	}
	let result = source;
	let boundary = source.length;
	for (const { start, end, value } of edits.sort((a, b) => b.start - a.start)) {
		check(end <= boundary, "Overlapping lock substitutions.");
		result = result.slice(0, start) + value + result.slice(end);
		boundary = start;
	}
	return { contents: Buffer.from(result), substitutions };
}

function validateDerivedLock(baseline, contents, names, before, after, integrities) {
	const derived = deriveFixedLock(baseline, names, before, after, integrities);
	check(
		derived.contents.equals(contents),
		"Fixed lock differs from the baseline outside approved version/integrity substitutions.",
	);
	return derived.substitutions;
}

function downloadFixedPackages(root, names, version, expectedHashes = fixedTarballSha256) {
	check(
		isDeepStrictEqual(Object.keys(expectedHashes).sort(), [...names].sort()),
		"Publication package closure changed.",
	);
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fluid-ci-lab-tarballs-"));
	try {
		return names.map((name) => {
			const dist = JSON.parse(
				command("npm", ["view", `${name}@${version}`, "dist", "--json"], root),
			);
			check(typeof dist.integrity === "string", `Feed did not supply dist.integrity: ${name}`);
			const packed = JSON.parse(
				command(
					"npm",
					[
						"pack",
						`${name}@${version}`,
						"--ignore-scripts",
						"--json",
						"--pack-destination",
						directory,
					],
					root,
				),
			);
			check(
				Array.isArray(packed) &&
					packed.length === 1 &&
					packed[0].name === name &&
					packed[0].version === version &&
					typeof packed[0].filename === "string" &&
					path.basename(packed[0].filename) === packed[0].filename,
				`Unexpected downloaded package: ${name}`,
			);
			const file = path.join(directory, packed[0].filename);
			const bytes = fs.readFileSync(file);
			check(
				hash(file) === expectedHashes[name],
				`Downloaded tarball differs from verified publication: ${name}`,
			);
			const match = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/]+=*)$/.exec(dist.integrity);
			check(
				match !== null && createHash(match[1]).update(bytes).digest("base64") === match[2],
				`Feed integrity does not match the verified tarball: ${name}`,
			);
			return {
				name,
				integrity: dist.integrity,
				tarballSha256: expectedHashes[name],
				bytes: bytes.length,
			};
		});
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
}

function fixedIntegrities(packages, names, expectedHashes = fixedTarballSha256) {
	check(
		Array.isArray(packages) &&
			isDeepStrictEqual(
				packages.map((entry) => entry.name),
				names,
			),
		"Missing fixed publication evidence.",
	);
	return Object.fromEntries(
		packages.map((entry) => {
			check(
				entry.tarballSha256 === expectedHashes[entry.name] &&
					typeof entry.integrity === "string" &&
					Number.isSafeInteger(entry.bytes) &&
					entry.bytes > 0,
				`Fixed tarball publication evidence changed: ${entry.name}`,
			);
			return [entry.name, entry.integrity];
		}),
	);
}

function validateServerSource(build, version) {
	check(serverSources[version] !== undefined, "Unapproved server version.");
	for (const [key, value] of Object.entries(serverSources[version])) {
		check(build?.[key] === value, `Frozen server provenance changed: ${version} ${key}`);
	}
}

function clientPackages(root) {
	const result = [];
	const excluded = new Set([
		"node_modules",
		".git",
		"src",
		"dist",
		"lib",
		"compat-workspaces",
		"bundleAnalysis",
		"compareBundlesOutput",
	]);
	function visit(directory) {
		const manifest = path.join(directory, "package.json");
		if (fs.existsSync(manifest)) {
			result.push(manifest);
		}
		for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
			if (entry.isDirectory() && !excluded.has(entry.name)) {
				visit(path.join(directory, entry.name));
			}
		}
	}
	for (const directory of [
		"azure/packages",
		"examples",
		"experimental",
		"packages",
		"tools/markdown-magic",
	]) {
		visit(path.join(root, directory));
	}
	return result;
}

function resolveManifest(fromFile, name) {
	const requireFromPackage = createRequire(fromFile);
	try {
		return fs.realpathSync(requireFromPackage.resolve(`${name}/package.json`));
	} catch (error) {
		if (error.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") {
			throw error;
		}
	}
	let directory = path.dirname(requireFromPackage.resolve(name));
	while (directory !== path.dirname(directory)) {
		const file = path.join(directory, "package.json");
		if (fs.existsSync(file) && json(file).name === name) {
			return fs.realpathSync(file);
		}
		directory = path.dirname(directory);
	}
	throw new Error(`Could not find the manifest for ${name} from ${fromFile}.`);
}

function installedEvidence(root, names, version) {
	const selected = new Set(names);
	const resolved = new Map();
	const consumers = [];
	const launchers = [];
	const relative = (file) => path.relative(root, file).split(path.sep).join("/");
	function visit(fromFile, name) {
		const file = resolveManifest(fromFile, name);
		const manifest = json(file);
		check(
			manifest.version === version,
			`${name} from ${relative(fromFile)} resolved to ${manifest.version}, not ${version}.`,
		);
		if (!resolved.has(file)) {
			resolved.set(file, { name, version: manifest.version, manifestPath: relative(file) });
			for (const dependency of Object.keys({
				...manifest.dependencies,
				...manifest.optionalDependencies,
			})) {
				if (selected.has(dependency)) {
					visit(file, dependency);
				}
			}
		}
		return file;
	}
	for (const file of clientPackages(root)) {
		const manifest = json(file);
		for (const name of Object.keys({
			...manifest.dependencies,
			...manifest.devDependencies,
			...manifest.optionalDependencies,
		})) {
			if (selected.has(name)) {
				const dependency = visit(file, name);
				consumers.push({
					consumer: manifest.name,
					packagePath: relative(file),
					name,
					resolvedPath: relative(dependency),
				});
			}
		}
		const start = manifest.scripts?.["start:tinylicious:test"];
		if (start !== undefined) {
			const wrapper = start.includes("@fluidframework/azure-local-service");
			const binary = wrapper ? "azure-local-service" : "tinylicious";
			const binaryManifest = resolveManifest(
				file,
				wrapper ? "@fluidframework/azure-local-service" : "tinylicious",
			);
			const serverManifest = wrapper
				? visit(binaryManifest, "tinylicious")
				: visit(file, "tinylicious");
			const packageDirectory = path.dirname(file);
			const shim = path.resolve(
				packageDirectory,
				command("pnpm", ["exec", "which", binary], packageDirectory),
			);
			const expectedShim = path.join(packageDirectory, "node_modules", ".bin", binary);
			check(shim === expectedShim, `Unexpected ${binary} launcher: ${shim}`);
			check(fs.existsSync(shim), `Missing binary shim: ${shim}`);
			if (wrapper) {
				check(
					path.dirname(binaryManifest) ===
						path.join(root, "azure/packages/azure-local-service"),
					"Azure local service did not resolve to the workspace wrapper.",
				);
			}
			launchers.push({
				consumer: manifest.name,
				command: start,
				binary,
				shim: relative(shim),
				shimSha256: hash(shim),
				serverManifest: relative(serverManifest),
				version,
			});
		}
	}
	for (const name of names) {
		check(
			[...resolved.values()].some((entry) => entry.name === name),
			`No installed evidence for ${name}.`,
		);
	}
	check(
		launchers.some((entry) => entry.consumer === "@fluid-private/test-end-to-end-tests"),
		"Missing end-to-end Tinylicious launcher evidence.",
	);
	return { resolved: [...resolved.values()], consumers, launchers };
}

function validateArtifact(
	root,
	directory,
	version,
	consumerSha,
	names,
	legacy,
	allowedConsumerShas = [
		consumerSha,
		primaryConsumerSha,
		...(process.env.SYSTEM_DEFINITIONID === "56"
			? ["2ab9ed5a8d9f988cddf0bc5c300f0d7d368caae4"]
			: []),
	],
) {
	const manifest = json(path.join(directory, "manifest.json"));
	check(manifest.schemaVersion === 2, "Unsupported lab dependency manifest.");
	const specifiers = specifierPlan(legacy.committed, names, version);
	check(
		isDeepStrictEqual(manifest.specifierRewrites, specifiers),
		"Dependency artifact specifier rewrites changed.",
	);
	check(
		manifest.graphProtection?.mechanism === "baseline-derived-v1",
		"Dependency artifact does not use the baseline-derived lock method.",
	);
	check(
		manifest.serverTestVersion === version,
		"Dependency artifact server version does not match the queue parameter.",
	);
	check(
		allowedConsumerShas.includes(manifest.consumerSha),
		"Dependency artifact was produced from a different consumer commit.",
	);
	check(
		JSON.stringify(manifest.serverPackages) === JSON.stringify(names),
		"Server dependency closure changed.",
	);
	check(
		manifest.compatLockSha256 === hash(path.join(root, compatLock)),
		"Legacy compatibility lockfile changed.",
	);
	validateServerSource(manifest.serverBuild, version);
	for (const file of artifactFiles) {
		check(
			manifest.files[file] === hash(path.join(directory, file)),
			`Dependency artifact hash mismatch: ${file}`,
		);
	}
	check(
		hash(path.join(directory, "pnpm-workspace.yaml")) ===
			hash(path.join(root, "pnpm-workspace.yaml")),
		"Dependency artifact changed pnpm workspace settings.",
	);
	check(
		hash(path.join(directory, committedLockFile)) === legacy.summary.committedLockSha256,
		"Dependency artifact committed lockfile does not match the source checkout.",
	);
	for (const [key, value] of Object.entries(legacy.summary)) {
		check(
			isDeepStrictEqual(manifest.legacyDependencies?.[key], value),
			`Dependency artifact legacy protection changed: ${key}`,
		);
	}
	validateLegacyEvidence(legacy.policy, manifest.legacyDependencies.resolved);
	check(
		manifest.baseline?.serverVersion === baseVersion &&
			/^[1-9]\d*$/.test(String(manifest.baseline.buildId)) &&
			allowedConsumerShas.includes(manifest.baseline.consumerSha),
		"Missing approved baseline preparation provenance.",
	);
	validateServerSource(manifest.baseline.serverBuild, baseVersion);
	const baselineContents = fs.readFileSync(path.join(directory, baselineLockFile));
	const baseline = parseLock(root, baselineContents);
	check(
		manifest.baseline.lockSha256 === hash(path.join(directory, baselineLockFile)),
		"Baseline preparation lock hash changed.",
	);
	validateMainLock(
		legacy.committed,
		baseline,
		specifierPlan(legacy.committed, names, baseVersion),
		names,
		baseVersion,
		legacy.policy,
	);
	const drift = baselineDrift(
		legacy.committed,
		baseline,
		fs.readFileSync(path.join(directory, committedLockFile)),
		baselineContents,
	);
	check(
		isDeepStrictEqual(manifest.baselineEnvironmentDrift, drift) &&
			isDeepStrictEqual(json(path.join(directory, driftReportFile)), drift),
		"Baseline environment drift report changed.",
	);
	const resolvedContents = fs.readFileSync(path.join(directory, "pnpm-lock.yaml"));
	if (version === baseVersion) {
		check(
			resolvedContents.equals(baselineContents) && manifest.fixedPackages === null,
			"Baseline reuse changed the accepted baseline lock.",
		);
	} else {
		const substitutions = validateDerivedLock(
			baseline,
			resolvedContents,
			names,
			baseVersion,
			version,
			fixedIntegrities(manifest.fixedPackages, names),
		);
		check(
			manifest.fixedVersionSubstitutions === substitutions,
			"Fixed version substitution count changed.",
		);
	}
	const actual = parseLock(root, resolvedContents);
	const graph = validateMainLock(
		legacy.committed,
		actual,
		specifiers,
		names,
		version,
		legacy.policy,
		(mismatches) => legacy.onMismatch?.(resolvedContents, mismatches),
	);
	validateLegacyLock(legacy.policy, actual);
	check(
		isDeepStrictEqual(manifest.graphProtection, graph),
		"Artifact graph evidence changed.",
	);
	return manifest;
}

async function serverBuildMetadata(buildId) {
	const token = process.env.SYSTEM_ACCESSTOKEN;
	check(
		token !== undefined && token.length > 0,
		"SYSTEM_ACCESSTOKEN is required to verify server build provenance.",
	);
	const response = await fetch(
		`https://dev.azure.com/fluidframework/internal/_apis/build/builds/${buildId}?api-version=7.1`,
		{
			headers: { Authorization: `Bearer ${token}` },
			redirect: "error",
			signal: AbortSignal.timeout(60000),
		},
	);
	check(response.ok, `Server build provenance request failed: HTTP ${response.status}`);
	const build = await response.json();
	check(
		build.id === buildId && build.result === "succeeded",
		"Selected server build did not succeed.",
	);
	check(
		serverBranches.includes(build.sourceBranch),
		"Selected server build is not from an approved server test branch.",
	);
	check(
		build.definition?.name === "server-routerlicious",
		"Selected server build is not server-routerlicious.",
	);
	check(
		/^[a-f0-9]{40,64}$/.test(build.sourceVersion),
		"Server build is missing a source SHA.",
	);
	validateServerSource(build, `0.0.0-${buildId}-test`);
	return {
		id: build.id,
		sourceBranch: build.sourceBranch,
		sourceVersion: build.sourceVersion,
		definitionId: build.definition.id,
	};
}

async function install() {
	const root = process.cwd();
	const version = process.env.CI_LAB_SERVER_VERSION;
	const buildId = validateVersion(version);
	check(serverSources[version] !== undefined, "Unapproved server version for this cohort.");
	const dependencyBuildId = process.env.CI_LAB_DEPENDENCY_BUILD_ID;
	check(
		/^(0|[1-9]\d*)$/.test(dependencyBuildId),
		"labDependencyBuildId must be a non-negative build ID.",
	);
	check(
		process.env.SYSTEM_TEAMPROJECT === "internal",
		"CI lab runs must use the internal ADO project.",
	);
	check(
		consumerBranches.includes(process.env.BUILD_SOURCEBRANCH),
		"CI lab runs must use an approved consumer test branch.",
	);
	const output = process.env.CI_LAB_OUTPUT;
	check(
		output !== undefined && path.isAbsolute(output),
		"CI_LAB_OUTPUT must be an absolute artifact directory.",
	);
	const names = serverClosure(root);
	check(
		isDeepStrictEqual(names, Object.keys(fixedTarballSha256).sort()),
		"Frozen server package closure changed.",
	);
	const committedContents = execFileSync("git", ["show", "HEAD:pnpm-lock.yaml"], {
		cwd: root,
		maxBuffer: 16 * 1024 * 1024,
	});
	const committed = parseLock(root, committedContents);
	const policy = legacyPolicy(committed, names);
	const specifiers = specifierPlan(committed, names, version);
	const legacy = {
		committed,
		specifiers,
		policy,
		summary: legacySummary(
			policy,
			createHash("sha256").update(committedContents).digest("hex"),
		),
	};
	const consumerSha = command("git", ["rev-parse", "HEAD"], root);
	legacy.onMismatch = (contents, mismatches) => {
		captureLegacyFailure(
			output,
			committedContents,
			contents,
			mismatches,
			consumerSha,
			"Baseline-derived dependency validation failed.",
		);
	};
	const compatHash = hash(path.join(root, compatLock));
	const workspaceHash = hash(path.join(root, "pnpm-workspace.yaml"));
	check(
		workspaceHash ===
			createHash("sha256")
				.update(
					execFileSync("git", ["show", "HEAD:pnpm-workspace.yaml"], {
						cwd: root,
						maxBuffer: 16 * 1024 * 1024,
					}),
				)
				.digest("hex"),
		"pnpm workspace settings differ from the source checkout.",
	);
	check(
		command("pnpm", ["config", "get", "registry"], root) === registry,
		"Root pnpm registry is not internal_AllPackages.",
	);
	check(
		command("npm", ["config", "get", "registry"], root) === registry,
		"Root npm registry is not internal_AllPackages.",
	);
	let previous;
	let baselineContents;
	let baseline;
	let fixedPackages = null;
	let fixedVersionSubstitutions = 0;
	let expectedContents;
	if (dependencyBuildId === "0") {
		check(
			version === baseVersion && process.env.BUILD_SOURCEBRANCH === preparationBranch,
			"Only the shared baseline preparation may resolve dependencies.",
		);
		// Every retry starts from the same committed dependency graph.
		fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), committedContents);
	} else {
		const input = process.env.CI_LAB_INPUT;
		check(input !== undefined, "Missing dependency artifact directory.");
		const inputVersion = json(path.join(input, "manifest.json")).serverTestVersion;
		previous = validateArtifact(root, input, inputVersion, consumerSha, names, legacy);
		baselineContents = fs.readFileSync(path.join(input, baselineLockFile));
		baseline = previous.baseline;
		for (const file of dependencyFiles) {
			fs.copyFileSync(path.join(input, file), path.join(root, file));
		}
		if (inputVersion !== version) {
			check(
				inputVersion === baseVersion &&
					version === fixedVersion &&
					process.env.BUILD_SOURCEBRANCH === preparationBranch &&
					String(previous.buildId) === dependencyBuildId &&
					String(baseline.buildId) === dependencyBuildId,
				"FIX must derive directly from the accepted shared BASE preparation.",
			);
			fixedPackages = downloadFixedPackages(root, names, version);
			const derived = deriveFixedLock(
				parseLock(root, baselineContents),
				names,
				baseVersion,
				version,
				fixedIntegrities(fixedPackages, names),
			);
			expectedContents = derived.contents;
			fixedVersionSubstitutions = derived.substitutions;
			fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), expectedContents);
		} else {
			fixedPackages = previous.fixedPackages;
			fixedVersionSubstitutions = previous.fixedVersionSubstitutions;
			expectedContents = fs.readFileSync(path.join(root, "pnpm-lock.yaml"));
		}
	}
	rewriteSpecifiers(root, specifiers);
	execFileSync(
		"pnpm",
		["install", dependencyBuildId === "0" ? "--no-frozen-lockfile" : "--frozen-lockfile"],
		{ cwd: root, stdio: "inherit" },
	);
	check(
		hash(path.join(root, compatLock)) === compatHash,
		"Install modified the legacy compatibility lockfile.",
	);
	check(
		hash(path.join(root, "pnpm-workspace.yaml")) === workspaceHash,
		"Install changed pnpm settings.",
	);
	if (previous !== undefined) {
		check(
			fs.readFileSync(path.join(root, "pnpm-lock.yaml")).equals(expectedContents),
			"Frozen install changed the prepared lock.",
		);
		check(
			hash(path.join(root, "pnpm-workspace.yaml")) === previous.files["pnpm-workspace.yaml"],
			"Frozen install changed pnpm settings.",
		);
	}
	const resolvedContents = fs.readFileSync(path.join(root, "pnpm-lock.yaml"));
	const actual = parseLock(root, resolvedContents);
	let graphProtection;
	let captured = false;
	const capture = (mismatches) => {
		captured = true;
		legacy.onMismatch(resolvedContents, mismatches);
	};
	try {
		graphProtection = validateMainLock(
			committed,
			actual,
			specifiers,
			names,
			version,
			policy,
			capture,
		);
		validateLegacyLock(policy, actual, capture);
	} catch (error) {
		if (!captured) {
			capture([{ section: "graph", key: "", field: [], error: error.message }]);
		}
		throw error;
	}
	const evidence = installedEvidence(root, names, version);
	const legacyDependencies = {
		...legacy.summary,
		resolved: installedLegacyEvidence(root, policy),
	};
	const serverBuild =
		previous?.serverTestVersion === version
			? previous.serverBuild
			: await serverBuildMetadata(buildId);
	baselineContents ??= resolvedContents;
	baseline ??= {
		buildId: process.env.BUILD_BUILDID,
		consumerSha,
		serverVersion: baseVersion,
		serverBuild,
		lockSha256: createHash("sha256").update(baselineContents).digest("hex"),
	};
	const baselineEnvironmentDrift =
		previous?.baselineEnvironmentDrift ??
		baselineDrift(committed, actual, committedContents, baselineContents);
	fs.mkdirSync(output, { recursive: true });
	for (const file of dependencyFiles) {
		fs.copyFileSync(path.join(root, file), path.join(output, file));
	}
	fs.copyFileSync(path.join(root, compatLock), path.join(output, "compat-pnpm-lock.yaml"));
	fs.writeFileSync(path.join(output, committedLockFile), committedContents);
	fs.writeFileSync(path.join(output, baselineLockFile), baselineContents);
	fs.writeFileSync(
		path.join(output, driftReportFile),
		`${JSON.stringify(baselineEnvironmentDrift, null, 2)}\n`,
	);
	const manifest = {
		schemaVersion: 2,
		serverTestVersion: version,
		serverBuild,
		consumerSha,
		dependencyArtifactConsumerSha: previous?.consumerSha ?? consumerSha,
		serverPackages: names,
		compatLockSha256: compatHash,
		legacyDependencies,
		specifierRewrites: specifiers,
		graphProtection,
		baseline,
		baselineEnvironmentDrift,
		fixedPackages,
		fixedVersionSubstitutions,
		files: Object.fromEntries(
			artifactFiles.map((file) => [file, hash(path.join(output, file))]),
		),
		buildId: process.env.BUILD_BUILDID,
		dependencyBuildId,
		node: process.version,
		pnpm: command("pnpm", ["--version"], root),
		agent: {
			name: process.env.AGENT_NAME,
			os: process.env.AGENT_OS,
			machine: process.env.AGENT_MACHINENAME,
		},
		...evidence,
	};
	const manifestPath = path.join(output, "manifest.json");
	fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	const evidencePath = path.join(
		output,
		`ci-lab-provenance-${process.env.SYSTEM_JOBID}-${process.env.SYSTEM_JOBATTEMPT}.json`,
	);
	fs.copyFileSync(manifestPath, evidencePath);
	console.log(
		`CI lab: ${version}; ${evidence.consumers.length} consumers; ${evidence.launchers.length} launchers.`,
	);
	console.log(`##vso[task.uploadfile]${evidencePath}`);
}

function captureReports(before) {
	const root = process.cwd();
	const directory = process.env.CI_LAB_REPORT_DIRECTORY;
	const label = process.env.CI_LAB_TEST_LABEL;
	check(
		directory !== undefined && path.isAbsolute(directory),
		"Missing lab report directory.",
	);
	check(typeof label === "string" && label.length > 0, "Missing lab test label.");
	fs.mkdirSync(directory, { recursive: true });
	const token = createHash("sha256")
		.update(`${process.env.SYSTEM_JOBID}-${process.env.SYSTEM_JOBATTEMPT}-${label}`)
		.digest("hex")
		.slice(0, 24);
	const snapshot = path.join(directory, `${token}-before.json`);
	const reports = {};
	function scan(folder) {
		for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
			const file = path.join(folder, entry.name);
			if (entry.isDirectory()) {
				scan(file);
			} else if (entry.isFile() && entry.name.endsWith("junit-report.xml")) {
				reports[path.relative(root, file).split(path.sep).join("/")] = {
					hash: hash(file),
					modified: fs.statSync(file).mtimeMs,
				};
			}
		}
	}
	for (const packageFile of clientPackages(root)) {
		const nyc = path.join(path.dirname(packageFile), "nyc");
		if (fs.existsSync(nyc)) {
			scan(nyc);
		}
	}
	if (before) {
		fs.writeFileSync(snapshot, JSON.stringify(reports));
		return;
	}
	const previous = json(snapshot);
	const receipt = {
		schemaVersion: 1,
		task: label,
		jobId: process.env.SYSTEM_JOBID,
		jobName: process.env.SYSTEM_JOBNAME,
		jobAttempt: process.env.SYSTEM_JOBATTEMPT,
		reports: [],
	};
	for (const [source, state] of Object.entries(reports)) {
		if (JSON.stringify(previous[source]) === JSON.stringify(state)) {
			continue;
		}
		const fileName = `ci-lab-junit-${createHash("sha256")
			.update(token + source)
			.digest("hex")
			.slice(0, 24)}.xml`;
		const target = path.join(directory, fileName);
		fs.copyFileSync(path.join(root, source), target);
		receipt.reports.push({ source, fileName, sha256: state.hash });
		console.log(`##vso[task.uploadfile]${target}`);
	}
	const receiptFile = path.join(directory, `ci-lab-reports-${token}.json`);
	fs.writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);
	console.log(`##vso[task.uploadfile]${receiptFile}`);
}

module.exports = {
	captureReports,
	hash,
	parseLock,
	specifierPlan,
	rewriteSpecifiers,
	validateMainLock,
	baselineDrift,
	deriveFixedLock,
	validateDerivedLock,
	downloadFixedPackages,
	fixedIntegrities,
	legacyPolicy,
	legacySummary,
	validateLegacyLock,
	captureLegacyFailure,
	validateLegacyEvidence,
	installedLegacyEvidence,
	serverClosure,
	validateArtifact,
	validateVersion,
};
if (require.main === module) {
	const action = process.argv[2] ?? "install";
	Promise.resolve()
		.then(() => {
			if (action === "install") {
				return install();
			}
			check(
				action === "reports-before" || action === "reports-after",
				`Unknown lab action: ${action}`,
			);
			captureReports(action === "reports-before");
		})
		.catch((error) => {
			console.error(`CI lab setup failed: ${error.message}`);
			process.exitCode = 1;
		});
}
