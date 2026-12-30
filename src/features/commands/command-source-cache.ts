import { AsyncLocalStorage } from "node:async_hooks";
import { join, relative } from "node:path";

import { quoteForLog, stripControlCharacters } from "../../utils/control-characters.js";
import {
  CURATED_COMMAND_FRONTMATTER_KEYS,
  keepCuratedFrontmatterKeys,
} from "../../utils/curated-frontmatter.js";
import { directoryExistsStrict, findFilesByGlobs, toPosixPath } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { RulesyncCommand } from "./rulesync-command.js";

/**
 * A command fetched from a declared source, keeping only the canonical,
 * tool-neutral frontmatter fields and dropping every tool section, since
 * those are copied into the generated files and can grant tools,
 * permissions, hooks or MCP servers. A local command of the same name keeps
 * its tool-specific settings. The dropped fields are reported to `logger`.
 */
export function withCanonicalFrontmatterOnly(
  command: RulesyncCommand,
  logger?: Logger,
): RulesyncCommand {
  const { frontmatter, droppedKeys } = keepCuratedFrontmatterKeys({
    frontmatter: command.getFrontmatter(),
    allowedKeys: CURATED_COMMAND_FRONTMATTER_KEYS,
  });
  if (droppedKeys.length === 0) {
    return command;
  }
  logger?.warn(
    `Dropped frontmatter from source-installed command ${quoteForLog(join(command.getRelativeDirPath(), command.getRelativeFilePath()))}: ${droppedKeys.map(stripControlCharacters).join(", ")}. A command installed from a source keeps only these frontmatter fields: ${CURATED_COMMAND_FRONTMATTER_KEYS.join(", ")}. It cannot grant tools, permissions, hooks or MCP servers; copy it into .rulesync/ locally to keep tool-specific settings.`,
  );
  return new RulesyncCommand({
    outputRoot: command.getOutputRoot(),
    relativeDirPath: command.getRelativeDirPath(),
    relativeFilePath: command.getRelativeFilePath(),
    frontmatter,
    body: command.getBody(),
  });
}

/** A command file left after merging the input roots. */
export type EffectiveCommand = {
  readonly root: string;
  readonly relativeDirPath: string;
  readonly relativeFilePath: string;
};

type CommandSourceCache = {
  effectiveCommands: Map<string, Promise<readonly EffectiveCommand[]>>;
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
    load: async () => {
      if (!(await directoryExistsStrict(commandsDirPath))) {
        return [];
      }
      return (await findFilesByGlobs("**/*.md", { cwd: commandsDirPath })).map((filePath) =>
        toPosixPath(relative(commandsDirPath, filePath)),
      );
    },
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

/**
 * The commands `load` merges from `inputRoots`. In a cache scope they are the
 * same objects on every call, so callers can key what they derive on them.
 */
export async function rememberEffectiveCommands({
  inputRoots,
  load,
}: {
  inputRoots: readonly string[];
  load: () => Promise<readonly EffectiveCommand[]>;
}): Promise<readonly EffectiveCommand[]> {
  return await remember({
    cache: commandSources.getStore()?.effectiveCommands,
    key: JSON.stringify(inputRoots),
    load,
  });
}

/** Run `operation` with each command source listed and read at most once by the functions above. */
export async function withCommandSourceCache<T>(operation: () => Promise<T>): Promise<T> {
  return await commandSources.run(
    { effectiveCommands: new Map(), relativeFilePaths: new Map(), commands: new Map() },
    operation,
  );
}
