/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { Router } from "express";
import type nconf from "nconf";

import type { IFileSystemManagerFactories, IRepositoryManagerFactory } from "../utils";

/* eslint-disable import-x/no-internal-modules */
import * as blobs from "./git/blobs";
import * as commits from "./git/commits";
import * as refs from "./git/refs";
import * as repos from "./git/repos";
import * as tags from "./git/tags";
import * as trees from "./git/trees";
import * as repositoryCommits from "./repository/commits";
import * as contents from "./repository/contents";
/* eslint-enable import-x/no-internal-modules */
import * as summaries from "./summaries";

export interface IRoutes {
	git: {
		blobs: Router;
		commits: Router;
		refs: Router;
		repos: Router;
		tags: Router;
		trees: Router;
	};
	repository: {
		commits: Router;
		contents: Router;
	};
	summaries: Router;
}

export function create(
	store: nconf.Provider,
	fileSystemManagerFactories: IFileSystemManagerFactories,
	repoManagerFactory: IRepositoryManagerFactory,
): IRoutes {
	return {
		git: {
			blobs: blobs.create(fileSystemManagerFactories, repoManagerFactory),
			commits: commits.create(fileSystemManagerFactories, repoManagerFactory),
			refs: refs.create(fileSystemManagerFactories, repoManagerFactory),
			repos: repos.create(repoManagerFactory),
			tags: tags.create(fileSystemManagerFactories, repoManagerFactory),
			trees: trees.create(fileSystemManagerFactories, repoManagerFactory),
		},
		repository: {
			commits: repositoryCommits.create(fileSystemManagerFactories, repoManagerFactory),
			contents: contents.create(fileSystemManagerFactories, repoManagerFactory),
		},
		summaries: summaries.create(store, fileSystemManagerFactories, repoManagerFactory),
	};
}
