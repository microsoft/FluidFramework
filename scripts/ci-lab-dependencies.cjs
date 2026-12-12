/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

"use strict";

const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");

const registry =
	"https://pkgs.dev.azure.com/fluidframework/internal/_packaging/internal_AllPackages/npm/registry/";
const compatLock = "packages/test/test-version-utils/compat-workspaces/full/pnpm-lock.yaml";
const dependencyFiles = ["pnpm-lock.yaml", "pnpm-workspace.yaml"];
const consumerBranches = [
	"refs/heads/test/anthony-server-perf-client",
	"refs/heads/test/anthony-server-perf-client-cleanup",
];
// The cleanup consumer has the same dependency inputs as this shared consumer commit.
// A frozen install still rejects manifest or lockfile drift.
const primaryConsumerSha = "83702ed3291e7666157edda12879e54ecb3f34c4";
const serverBranches = [
	"refs/heads/test/anthony-server-perf-base",
	"refs/heads/test/anthony-server-perf-fix",
];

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

function mergeOverrides(existing, names, version) {
	validateVersion(version);
	check(
		existing !== null && typeof existing === "object" && !Array.isArray(existing),
		"Existing pnpm overrides must be an object.",
	);
	return { ...existing, ...Object.fromEntries(names.map((name) => [name, version])) };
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
	allowedConsumerShas = [consumerSha],
) {
	const manifest = json(path.join(directory, "manifest.json"));
	check(manifest.schemaVersion === 1, "Unsupported lab dependency manifest.");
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
	check(
		manifest.serverBuild.id === validateVersion(version),
		"Dependency artifact server build ID mismatch.",
	);
	check(
		serverBranches.includes(manifest.serverBuild.sourceBranch),
		"Dependency artifact is not from an approved server test branch.",
	);
	check(
		/^[a-f0-9]{40,64}$/.test(manifest.serverBuild.sourceVersion),
		"Missing server source SHA.",
	);
	for (const file of dependencyFiles) {
		check(
			manifest.files[file] === hash(path.join(directory, file)),
			`Dependency artifact hash mismatch: ${file}`,
		);
	}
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
	const consumerSha = command("git", ["rev-parse", "HEAD"], root);
	const compatHash = hash(path.join(root, compatLock));
	check(
		command("pnpm", ["config", "get", "registry"], root) === registry,
		"Root pnpm registry is not internal_AllPackages.",
	);
	let previous;
	if (dependencyBuildId === "0") {
		const existing = JSON.parse(
			command("pnpm", ["config", "get", "overrides", "--json"], root),
		);
		const overrides = mergeOverrides(existing, names, version);
		command(
			"pnpm",
			[
				"config",
				"set",
				"--location=project",
				"--json",
				"overrides",
				JSON.stringify(overrides),
			],
			root,
		);
		const configured = JSON.parse(
			command("pnpm", ["config", "get", "overrides", "--json"], root),
		);
		check(
			Object.keys(configured).length === Object.keys(overrides).length &&
				Object.entries(overrides).every(([name, value]) => configured[name] === value),
			"pnpm did not preserve the requested overrides.",
		);
	} else {
		const input = process.env.CI_LAB_INPUT;
		check(input !== undefined, "Missing dependency artifact directory.");
		previous = validateArtifact(root, input, version, consumerSha, names, [
			consumerSha,
			primaryConsumerSha,
		]);
		for (const file of dependencyFiles) {
			fs.copyFileSync(path.join(input, file), path.join(root, file));
		}
	}
	execFileSync(
		"pnpm",
		["install", dependencyBuildId === "0" ? "--no-frozen-lockfile" : "--frozen-lockfile"],
		{ cwd: root, stdio: "inherit" },
	);
	check(
		hash(path.join(root, compatLock)) === compatHash,
		"Install modified the legacy compatibility lockfile.",
	);
	if (previous !== undefined) {
		for (const file of dependencyFiles) {
			check(
				hash(path.join(root, file)) === previous.files[file],
				`Frozen install changed ${file}.`,
			);
		}
	}
	const evidence = installedEvidence(root, names, version);
	const serverBuild = previous?.serverBuild ?? (await serverBuildMetadata(buildId));
	fs.mkdirSync(output, { recursive: true });
	for (const file of dependencyFiles) {
		fs.copyFileSync(path.join(root, file), path.join(output, file));
	}
	fs.copyFileSync(path.join(root, compatLock), path.join(output, "compat-pnpm-lock.yaml"));
	const manifest = {
		schemaVersion: 1,
		serverTestVersion: version,
		serverBuild,
		consumerSha,
		dependencyArtifactConsumerSha: previous?.consumerSha ?? consumerSha,
		serverPackages: names,
		compatLockSha256: compatHash,
		files: Object.fromEntries(
			dependencyFiles.map((file) => [file, hash(path.join(output, file))]),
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
	mergeOverrides,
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
