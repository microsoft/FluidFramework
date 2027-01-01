/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

const path = require("path");
const HtmlWebpackPlugin = require("html-webpack-plugin");
const webpack = require("webpack");

module.exports = (env) => {
	return {
		entry: {
			app: "./test/index.tsx",
		},
		resolve: {
			extensionAlias: {
				".js": [".ts", ".tsx", ".js"],
			},
			extensions: [".ts", ".tsx", ".js"],
		},
		module: {
			rules: [
				{
					test: /\.tsx?$/,
					loader: "ts-loader",
					options: {
						compilerOptions: {
							noEmit: false,
							// Skip declaration emit here; the separate tsc build already handles it.
							composite: false,
							declaration: false,
							declarationMap: false,
							// Anchor both the test and app sources to the package root.
							rootDir: __dirname,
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
			path: path.resolve(__dirname, "bundle"),
			library: "[name]",
			// https://github.com/webpack/webpack/issues/5767
			// https://github.com/webpack/webpack/issues/7939
			devtoolNamespace: "fluid-example/draft-js",
			libraryTarget: "umd",
		},
		devServer: {
			static: {
				directory: path.join(__dirname, "test"),
			},
		},
		plugins: [
			new webpack.ProvidePlugin({
				process: "process/browser.js",
			}),
			new HtmlWebpackPlugin({
				template: path.join(__dirname, "test", "index.html"),
			}),
		],
		mode: "development",
		devtool: "inline-source-map",
	};
};
