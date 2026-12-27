import { AsyncLocalStorage } from "node:async_hooks";
import { join, relative } from "node:path";

import { findFilesByGlobs, toPosixPath } from "../../utils/file.js";
import { RulesyncCommand } from "./rulesync-command.js";

type CommandSourceCache = {
  relativeFilePaths: Map<string, Promise<readonly string[]>>;
  commands: Map<string, Promise<RulesyncCommand>>;
};

/**
 * The command sources read during a {@link withCommandSourceCache} scope.
 *
 * Whether a skill directory belongs to a command is asked for every directory
 * of a skills tree, by several targets, and each answer needs the list of all
 * commands and often what they say. The source trees are inputs a run only
 * reads, so what was read once stays right for the rest of the run. A failed
 * read is remembered too and fails the same way on every later call.
 */
const commandSources = new AsyncLocalStorage<CommandSourceCache>();

async function remember<T>({
  cache,
  key,
  load,
}: {
  cache: Map<string, Promise<T>> | undefined;
  key: string;
  load: () => Promise<T>;
}): Promise<T> {
  let loaded = cache?.get(key);
  if (loaded === undefined) {
    loaded = load();
    cache?.set(key, loaded);
  }
  return await loaded;
}

/** The POSIX paths, relative to `commandsDirPath`, of the command files in it. */
export async function listCommandSources(commandsDirPath: string): Promise<readonly string[]> {
  return await remember({
    cache: commandSources.getStore()?.relativeFilePaths,
    key: commandsDirPath,
    load: async () =>
      (await findFilesByGlobs("**/*.md", { cwd: commandsDirPath })).map((filePath) =>
        toPosixPath(relative(commandsDirPath, filePath)),
      ),
  });
}

/** The command at `relativeFilePath`. It is shared, so callers only read it. */
export async function loadCommandSource(params: {
  outputRoot: string;
  relativeDirPath: string;
  relativeFilePath: string;
}): Promise<RulesyncCommand> {
  return await remember({
    cache: commandSources.getStore()?.commands,
    key: join(params.outputRoot, params.relativeDirPath, params.relativeFilePath),
    load: () => RulesyncCommand.fromFile(params),
  });
}

/** Run `operation` with each command source listed and read at most once by the functions above. */
export async function withCommandSourceCache<T>(operation: () => Promise<T>): Promise<T> {
  return await commandSources.run({ relativeFilePaths: new Map(), commands: new Map() }, operation);
}
