/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { Linter } from "eslint";
import { recommended } from "@fluidframework/eslint-config-fluid/flat.mts";
import sharedConfig from "../../../eslint.config.data.mts";

const config: Linter.Config[] = [
	...recommended,
	...sharedConfig,
	{
		rules: {
			"@typescript-eslint/no-unsafe-argument": "off",
			"@fluid-internal/fluid/no-unchecked-record-access": "warn",
			// This benchmark uses the deprecated experimental SharedTree from @fluid-experimental/tree.
			"import-x/no-deprecated": "off",
		},
	},
	{
		files: ["**/*.jsx", "**/*.tsx"],
		rules: {
			"react/no-deprecated": "off",
		},
	},
];

export default config;
