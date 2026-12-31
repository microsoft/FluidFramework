/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

const { mkdirSync, writeFileSync } = require("node:fs");
const path = require("path");
const { BundleComparisonPlugin } = require("@mixer/webpack-bundle-compare/dist/plugin");
const { BundleAnalyzerPlugin } = require("webpack-bundle-analyzer");
const DuplicatePackageCheckerPlugin = require("@cerner/duplicate-package-checker-webpack-plugin");
const pkg = require("./package.json");

class CompactStatsPlugin {
	constructor(filename) {
		this.filename = filename;
	}

	apply(compiler) {
		compiler.hooks.done.tap("CompactStatsPlugin", (stats) => {
			const statsJson = stats.toJson({
				all: false,
				chunks: true,
				chunkModules: true,
				entrypoints: true,
				ids: true,
				modules: true,
				nestedModules: true,
			});
			const compactModules = (modules = []) =>
				modules.map((module) => ({
					name: module.name,
					chunks: module.chunks,
					modules: compactModules(module.modules),
				}));
			const compactStats = {
				entrypoints: Object.fromEntries(
					Object.entries(statsJson.entrypoints ?? {}).map(([name, entrypoint]) => [
						name,
						{ chunks: entrypoint.chunks },
					]),
				),
				modules: compactModules(statsJson.modules),
			};

			mkdirSync(path.dirname(this.filename), { recursive: true });
			writeFileSync(this.filename, JSON.stringify(compactStats));
		});
	}
}

// Azure stamps PR versions (e.g. 3.16.0-435650) but not the baseline (3.16.0).
// Normalize the version in these tests by removing the build number, so it doesn't affect the size comparison.
const versionToReplace = process.env.SETVERSION_VERSION ?? pkg.version;
const newVersion = versionToReplace.replace(/-\d+$/, "");

const typescriptLoader = {
	loader: "ts-loader",
	options: {
		compilerOptions: {
			// Skip declaration emit here; the separate tsc build already handles it.
			composite: false,
			declaration: false,
			declarationMap: false,
			// Preserve the package root that TypeScript uses in composite mode.
			rootDir: ".",
		},
	},
};

const webpackModuleRules = [
	{
		test: /packageVersion\.js$/,
		exclude: /node_modules/,
		loader: "string-replace-loader",
		options: {
			search: JSON.stringify(versionToReplace),
			replace: JSON.stringify(newVersion),
			// Some packageVersion.js files do not contain the stamped version.
			strict: false,
		},
	},
	{
		test: /\.tsx?$/,
		use: typescriptLoader,
		exclude: /node_modules/,
	},
	{
		test: /\.m?js$/,
		use: [require.resolve("source-map-loader")],
		enforce: "pre",
	},
];

const forestProviderModuleRules = webpackModuleRules.map((rule) =>
	rule.use === typescriptLoader
		? {
				...rule,
				use: {
					...typescriptLoader,
					options: {
						...typescriptLoader.options,
						onlyCompileBundledFiles: true,
					},
				},
			}
		: rule,
);

const bundleAnalysisConfig = {
	name: "bundle-analysis",
	entry: {
		aqueduct: "./src/aqueduct",
		azureClient: "./src/azureClient",
		connectionState: "./src/connectionState",
		containerRuntime: "./src/containerRuntimeBundle",
		debugAssert: "./src/debugAssert",
		directory: "./src/sharedDirectory",
		experimentalSharedTree: "./src/experimentalSharedTree",
		fluidFramework: "./src/fluidFramework",
		fluidFrameworkAllAlpha: "./src/fluidFrameworkAllAlpha",
		loader: "./src/loader",
		map: "./src/sharedMap",
		matrix: "./src/sharedMatrix",
		odspClient: "./src/odspClient",
		odspDriver: "./src/odspDriver",
		odspPrefetchSnapshot: "./src/odspPrefetchSnapshot",
		sharedString: "./src/sharedString",
		sharedTree: "./src/sharedTree",
		sharedTreeAttributes: "./src/sharedTreeAttributes",
	},
	mode: "production",
	module: {
		rules: webpackModuleRules,
	},
	resolve: {
		extensions: [".tsx", ".ts", ".js"],
		// Block the Node-core `assert` polyfill from being bundled. It's very large in browser
		// builds; consumers should use the assert API in @fluidframework/core-utils instead.
		fallback: {
			assert: false,
		},
	},
	output: {
		path: path.resolve(__dirname, "build"),
		library: "bundle",
	},
	node: false,
	plugins: [
		new DuplicatePackageCheckerPlugin({
			// Also show module that is requiring each duplicate package
			verbose: true,
			// Emit errors instead of warnings
			emitError: true,
			/**
			 * We try to avoid duplicate packages, but sometimes we have to allow them since the duplication is coming from a third party library we do not control
			 * IMPORTANT: Do not add any new exceptions to this list without first doing a deep investigation on why a PR adds a new duplication, this hides a bundle size issue
			 */
			exclude: (instance) => false,
		}),
		// Generates report.html (human-readable treemap) and report.json (raw webpack
		// stats; consumed by `flub generate bundleStats` for sanity checks and by the
		// FF-internal telemetry handler for size dashboards).
		new BundleAnalyzerPlugin({
			analyzerMode: "static",
			reportFilename: path.resolve(process.cwd(), "bundleAnalysis/report.html"),
			openAnalyzer: false,
			generateStatsFile: true,
			statsFilename: path.resolve(process.cwd(), "bundleAnalysis/report.json"),
		}),
		// Generates analyzer.json with per-asset statSize/parsedSize/gzipSize that
		// `flub generate bundleSizeDiff` consumes to compute the bundle-size diff.
		// Emitted to a sibling folder so the file ends up in its own artifact
		// (bundleAnalyzerJson) rather than alongside bundleAnalysis content; the
		// FF-internal telemetry handler walks every .json under the bundleAnalysis
		// artifact and would otherwise try to parse this file as webpack stats.
		new BundleAnalyzerPlugin({
			analyzerMode: "json",
			reportFilename: path.resolve(process.cwd(), "bundleAnalyzerJson/analyzer.json"),
		}),
		// Generates bundleStats.msp.gz (compressed webpack stats; consumed by the
		// FF-internal telemetry handler).
		new BundleComparisonPlugin({
			file: path.resolve(process.cwd(), "bundleAnalysis/bundleStats.msp.gz"),
		}),
	],
	// Enabling source maps allows using source-map-explorer to investigate bundle contents,
	// which provides more fine grained details than BundleAnalyzerPlugin, so its nice for manual investigations.
	devtool: "source-map",
};

// These full emitted-package probes make the analyzer's raw stats exceed Node's maximum string
// length when included in the main compilation. Build them separately and retain only the module
// reachability data needed by forestProviderBundles.spec.ts.
const forestProviderProbeConfig = {
	name: "forest-provider-probes",
	entry: {
		sharedTreeDefault: "./src/sharedTree",
		sharedTreeExpensiveDebugForest: "./src/sharedTreeExpensiveDebugForest",
		sharedTreeOptimizedForest: "./src/sharedTreeOptimizedForest",
		sharedTreeReferenceForest: "./src/sharedTreeReferenceForest",
	},
	mode: "production",
	module: {
		rules: forestProviderModuleRules,
	},
	resolve: bundleAnalysisConfig.resolve,
	output: {
		path: path.resolve(__dirname, "build/forest-provider-probes"),
		library: "bundle",
	},
	node: false,
	plugins: [
		new CompactStatsPlugin(path.resolve(__dirname, "build/forest-provider-probes/stats.json")),
	],
};

module.exports = [bundleAnalysisConfig, forestProviderProbeConfig];
