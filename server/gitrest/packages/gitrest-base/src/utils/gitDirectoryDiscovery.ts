/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { posix } from "node:path";

import type { IFileSystemManager, IFileSystemPromises } from "./definitions";
import { filepathToString } from "./fileSystemHelper";

/**
 * Reuses confirmed root-directory stats only within one repository manager's Git view.
 *
 * @remarks
 * This is not authorization or proof that another request has not deleted the root.
 */
export function createGitDirectoryDiscoveryView(
	fs: IFileSystemManager,
	gitdir: string,
): IFileSystemManager {
	const backing = fs.promises;
	const root = posix.resolve(gitdir);
	let rootStat: ReturnType<IFileSystemPromises["stat"]> | undefined;
	let rootMutations = 0;
	const mutate = async <T>(
		path: Parameters<IFileSystemPromises["writeFile"]>[0],
		action: () => Promise<T>,
	): Promise<T> => {
		const mutationPath = posix.resolve(filepathToString(path));
		const mutationPrefix = mutationPath.endsWith("/") ? mutationPath : `${mutationPath}/`;
		if (mutationPath !== root && !root.startsWith(mutationPrefix)) {
			return action();
		}
		rootStat = undefined;
		rootMutations++;
		try {
			return await action();
		} finally {
			rootMutations--;
			rootStat = undefined;
		}
	};
	return {
		promises: {
			stat: async (...args) => {
				if (args[0] !== gitdir || args[1] !== undefined || rootMutations > 0) {
					return backing.stat(...args);
				}
				if (rootStat !== undefined) {
					return rootStat;
				}
				const pending = backing.stat(...args);
				rootStat = pending;
				try {
					const result = await pending;
					if (!result.isDirectory() && rootStat === pending) {
						rootStat = undefined;
					}
					return result;
				} catch (error) {
					if (rootStat === pending) {
						rootStat = undefined;
					}
					throw error;
				}
			},
			readFile: (...args) => backing.readFile(...args),
			readdir: (...args) => backing.readdir(...args),
			lstat: (...args) => backing.lstat(...args),
			readlink: (...args) => backing.readlink(...args),
			writeFile: (...args) => mutate(args[0], () => backing.writeFile(...args)),
			unlink: (...args) => mutate(args[0], () => backing.unlink(...args)),
			mkdir: (...args) => mutate(args[0], () => backing.mkdir(...args)),
			rmdir: (...args) => mutate(args[0], () => backing.rmdir(...args)),
			symlink: (...args) => mutate(args[1], () => backing.symlink(...args)),
			chmod: (...args) => mutate(args[0], () => backing.chmod(...args)),
			rm: (...args) => mutate(args[0], () => backing.rm(...args)),
		},
	};
}
