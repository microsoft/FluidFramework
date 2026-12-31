/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

const path = require("path");
const Dotenv = require("dotenv-webpack");
const HtmlWebpackPlugin = require("html-webpack-plugin");
const webpack = require("webpack");

const pkg = require("./package.json");
const componentName = pkg.name.slice(1);

module.exports = (env) => {
	return {
		entry: {
			app: "./e2e-tests/app/app.tsx",
		},
		resolve: {
			extensionAlias: {
				".cjs": [".cts", ".cjs"],
				".js": [".ts", ".tsx", ".js"],
				".mjs": [".mts", ".mjs"],
			},
			extensions: [".js", ".jsx", ".ts", ".tsx"],
		},
		module: {
			rules: [
				{
					test: /\.tsx?$/,
					loader: "ts-loader",
					options: {
						compilerOptions: {
							// e2e-tests/tsconfig.json is type-check only; Webpack needs JavaScript output.
							noEmit: false,
							// Skip declaration emit here; the separate tsc build already handles it.
							composite: false,
							declaration: false,
							declarationMap: false,
							// Use the package root so both e2e-tests/ and src/ are in scope.
							rootDir: "..",
						},
					},
				},
				{
					test: /\.css$/i,
					use: ["style-loader", "css-loader"],
				},
			],
		},
		output: {
			filename: "[name].bundle.js",
			path: path.resolve("./e2e-tests/app", "dist"),
			library: "[name]",
			devtoolNamespace: componentName,
			libraryTarget: "umd",
		},
		devServer: {
			static: {
				directory: path.join("./e2e-tests/app"),
			},
		},
		plugins: [
			new webpack.ProvidePlugin({
				process: "process/browser.js",
			}),
			new Dotenv({
				path: "./.env",
				systemvars: true,
				// Suppress missing .env warning in CI; keep it locally so devs know to create .env.
				silent: Boolean(process.env.CI || process.env.TF_BUILD),
			}),
			new HtmlWebpackPlugin({
				template: "./e2e-tests/app/index.html",
			}),
		],
		mode: "development",
		devtool: "inline-source-map",
	};
};
