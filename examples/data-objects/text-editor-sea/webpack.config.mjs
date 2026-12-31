/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { exampleAppConfig } from "@fluid-example/webpack-fluid-loader";

export default (env = {}) => {
	const config = exampleAppConfig(import.meta.dirname, env, {
		html: { title: "Direct SEA Multi-View Text Editor" },
	});

	return {
		...config,
		entry: {
			main: "./src/app.tsx",
		},
		module: {
			rules: [
				...config.module.rules,
				{
					test: /\.css$/,
					use: ["style-loader", "css-loader"],
				},
			],
		},
		performance: {
			maxAssetSize: 4_000_000, // 4MB
			maxEntrypointSize: 4_000_000, // 4MB
		},
	};
};
