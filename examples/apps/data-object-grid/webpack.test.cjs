/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

const path = require("path");
const HtmlWebpackPlugin = require("html-webpack-plugin");

module.exports = (env) => {
	const config = require("./webpack.config.cjs")(env);
	return {
		...config,
		entry: {
			app: "./tests/index.ts",
		},
		module: {
			...config.module,
			rules: config.module.rules.map((rule) =>
				rule.loader === "ts-loader"
					? {
							...rule,
							options: {
								compilerOptions: {
									// Skip declaration emit here; the separate tsc build already handles it.
									composite: false,
									declaration: false,
									declarationMap: false,
									// Test entries live outside the production rootDir.
									rootDir: ".",
								},
							},
						}
					: rule,
			),
		},
		mode: "development",
		devtool: "inline-source-map",
		devServer: {
			static: {
				directory: path.join(__dirname, "tests"),
			},
		},
		plugins: [
			config.plugins[0],
			new HtmlWebpackPlugin({
				template: "./tests/index.html",
			}),
		],
	};
};
