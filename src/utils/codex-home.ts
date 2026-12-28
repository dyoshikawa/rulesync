import { type Stats, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import { CODEXCLI_DIR, CODEXCLI_MCP_FILE_NAME } from "../constants/codexcli-paths.js";
import type { Feature } from "../types/features.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { areCanonicalToolPathsRequested } from "./canonical-tool-paths.js";
import { quoteForLog, stripControlCharacters } from "./control-characters.js";
import { formatError } from "./error.js";
import {
  getHomeDirectory,
  isSameOrAncestorIncludingLinks,
  realpathOfNearestExisting,
} from "./file.js";
import type { Logger } from "./logger.js";

export const CODEX_HOME_ENV = "CODEX_HOME";

/**
 * The `codexcli` features whose global output stays under the home directory
 * whatever `CODEX_HOME` says. Codex resolves `~/.agents/skills` from the home
 * directory (`codex-rs/ext/skills/src/host_roots.rs`), and commands are emitted
 * as skills there. The legacy `~/.codex/prompts/` the commands feature still
 * cleans up is where earlier Rulesync versions wrote, whatever the variable.
 */
const HOME_ANCHORED_FEATURES: ReadonlySet<Feature> = new Set<Feature>(["commands", "skills"]);

/** Whether the global `codexcli` output of `feature` follows `CODEX_HOME`. */
export function followsCodexHome(feature: Feature): boolean {
  return !HOME_ANCHORED_FEATURES.has(feature);
}

/**
 * The value Codex itself would use: it treats an empty variable as unset and
 * takes any other value verbatim, without trimming it or expanding `~`.
 */
function readConfiguredValue(): string | undefined {
  return process.env[CODEX_HOME_ENV] || undefined;
}

/**
 * The directory Codex reads its user configuration from when `CODEX_HOME`
 * relocates it, or `undefined` when the default `~/.codex` applies.
 *
 * Codex reads `config.toml`, `AGENTS.md`, `hooks.json`, `rules/*.rules` and
 * `agents/*.toml` of the user layer from that directory. A relative value is
 * resolved against the working directory, as Codex canonicalizes it.
 *
 * A value that names `~/.codex` itself, also through a symbolic link, answers
 * `undefined`: every file is the same one, and the default keeps the run
 * confined to the home directory rather than to `~/.codex`, so files linked
 * from there into a dotfiles directory go on working. The exception is a
 * `~/.codex` that links out of the home directory: a run confined to the home
 * directory refuses to write through that link, so a value that names the
 * directory by another path is used as given.
 *
 * @throws Error when the value is the home directory, one of its ancestors or
 *   the filesystem root (also through a symbolic link): a generate (and
 *   `--delete` in particular) would write `AGENTS.md`, `config.toml`, `agents/`
 *   and `rules/` straight into the home directory. Same rule as
 *   `CLAUDE_CONFIG_DIR`.
 *
 * @see https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/utils/home-dir/src/lib.rs
 * @see https://learn.chatgpt.com/docs/config-file/environment-variables
 */
export function getCodexHome(): string | undefined {
  if (areCanonicalToolPathsRequested()) return undefined;
  const configured = readConfiguredValue();
  if (configured === undefined) return undefined;
  const codexHome = resolve(configured);
  const homeDirectory = resolve(getHomeDirectory());
  if (isSameOrAncestorIncludingLinks({ ancestor: codexHome, descendant: homeDirectory })) {
    throw new Error(
      `Invalid ${CODEX_HOME_ENV} ${JSON.stringify(configured)}: it is the home directory or one of its ancestors, so the Codex CLI user configuration (AGENTS.md, config.toml, hooks.json, agents/, rules/) would be written, and swept with --delete, directly in it. Point it at a dedicated directory such as "~/.codex-work", or unset it.`,
    );
  }
  const defaultHome = join(homeDirectory, CODEXCLI_DIR);
  if (codexHome === defaultHome) return undefined;
  const isDefaultHome = isSamePathIncludingLinks(codexHome, defaultHome);
  return isDefaultHome && resolvesInside({ directory: homeDirectory, path: codexHome })
    ? undefined
    : codexHome;
}

function isSamePathIncludingLinks(a: string, b: string): boolean {
  return (
    isSameOrAncestorIncludingLinks({ ancestor: a, descendant: b }) &&
    isSameOrAncestorIncludingLinks({ ancestor: b, descendant: a })
  );
}

/** Whether `path` is inside `directory` once its links are resolved, however it is spelled. */
function resolvesInside({ directory, path }: { directory: string; path: string }): boolean {
  try {
    return isSameOrAncestorIncludingLinks({
      ancestor: realpathOfNearestExisting(directory),
      descendant: realpathOfNearestExisting(path),
    });
  } catch {
    return false;
  }
}

/**
 * Map a canonical `.codex/...` path constant onto the directory the `codexcli`
 * target actually writes in the requested scope.
 *
 * Project scope, and global scope without a `CODEX_HOME` override, keep the
 * constant as-is. When the variable relocates the Codex home, that directory
 * becomes the output root (see `resolveToolOutputRoot`), so the `.codex` prefix
 * is stripped: `.codex/agents` becomes `agents` beneath it, `.codex` itself `.`.
 */
export function getCodexcliRelativeDirPath({
  global,
  relativeDirPath,
}: {
  global: boolean | undefined;
  relativeDirPath: string;
}): string {
  if (!global || getCodexHome() === undefined) return relativeDirPath;
  return relative(CODEXCLI_DIR, relativeDirPath) || ".";
}

/**
 * The user-level `config.toml` a project-scope run looks at to predict what
 * Codex merges under the project's own, with the spelling to show in messages.
 * Only read, so none of the refusals of {@link getCodexHome} apply.
 */
export function getCodexUserConfigFile(): { path: string; displayPath: string } {
  const configured = readConfiguredValue();
  if (configured === undefined) {
    return {
      path: join(getHomeDirectory(), CODEXCLI_DIR, CODEXCLI_MCP_FILE_NAME),
      displayPath: `~/${CODEXCLI_DIR}/${CODEXCLI_MCP_FILE_NAME}`,
    };
  }
  const path = join(resolve(configured), CODEXCLI_MCP_FILE_NAME);
  return { path, displayPath: stripControlCharacters(path) };
}

/**
 * Whether a project's `config.toml` is itself the user-level one, as with
 * `CODEX_HOME=$PWD/.codex` or in the home directory. Codex then loads the file
 * once, as the user layer, so it has no user layer beneath it.
 */
export function isCodexUserConfigFile(filePath: string): boolean {
  return isSamePathIncludingLinks(resolve(filePath), getCodexUserConfigFile().path);
}

/**
 * Refuse a `CODEX_HOME` that equals, contains or lies inside a rulesync input
 * root, for a global run that targets Codex CLI: its files would be written
 * over, or swept from, the very sources they are generated from. Same rule, and
 * same handling of symbolic links, as
 * `assertClaudecodeConfigDirOutsideInputRoots`.
 */
export function assertCodexHomeOutsideInputRoots({
  inputRoots,
}: {
  inputRoots: readonly string[];
}): void {
  const codexHome = getCodexHome();
  if (codexHome === undefined) return;
  for (const inputRoot of inputRoots) {
    const root = resolve(inputRoot);
    if (
      isSameOrAncestorIncludingLinks({ ancestor: codexHome, descendant: root }) ||
      isSameOrAncestorIncludingLinks({ ancestor: root, descendant: codexHome })
    ) {
      throw new Error(
        `${CODEX_HOME_ENV} ${JSON.stringify(codexHome)} overlaps the rulesync input root ${JSON.stringify(root)}, so the Codex CLI global output would land among its own sources. Point ${CODEX_HOME_ENV} at a directory outside the input roots, or unset it.`,
      );
    }
  }
}

/**
 * Check `CODEX_HOME` for a run that reads or writes the files in it (`generate`,
 * `import`, `convert`, and `doctor`, which predicts `generate`): warn about a
 * relative value, refuse a missing directory, and say once where the files are.
 * Not part of resolving the configuration, which commands such as `gitignore`
 * and `install` do without ever touching the directory.
 *
 * Without a `logger`, only the refusal applies.
 */
export function checkCodexHomeForRun({
  global,
  toolTargets,
  getFeatures,
  logger,
}: {
  global: boolean;
  toolTargets: readonly ToolTarget[];
  /** The `codexcli` features of the run. */
  getFeatures: () => readonly Feature[];
  logger?: Logger;
}): void {
  if (!global || !toolTargets.includes("codexcli") || !getFeatures().some(followsCodexHome)) {
    return;
  }
  const codexHome = getCodexHome();
  if (codexHome === undefined) return;
  const configured = readConfiguredValue();
  if (configured !== undefined && !isAbsolute(configured)) {
    logger?.warn(
      `${CODEX_HOME_ENV} ${quoteForLog(configured)} is a relative path, which Rulesync resolves against the current directory as ${quoteForLog(codexHome)} and Codex CLI against the directory it is started in (neither expands "~"). Use an absolute path.`,
    );
  }
  assertCodexHomeIsDirectory();
  logger?.info(
    `${CODEX_HOME_ENV} is set: Codex CLI's global files, except skills and commands, are in ${quoteForLog(codexHome)} instead of ~/${CODEXCLI_DIR}.`,
  );
}

/**
 * Refuse a `CODEX_HOME` that does not name an existing directory, as Codex
 * does: it exits with an error for a missing path or a file instead of creating
 * the directory. Creating it here would hide a misspelled value.
 */
export function assertCodexHomeIsDirectory(): void {
  const codexHome = getCodexHome();
  if (codexHome === undefined) return;
  let stats: Stats | undefined;
  try {
    stats = statSync(codexHome, { throwIfNoEntry: false });
  } catch (error) {
    throw new Error(
      `Failed to read ${CODEX_HOME_ENV} ${JSON.stringify(codexHome)}: ${formatError(error)}`,
      { cause: error },
    );
  }
  if (stats?.isDirectory()) return;
  const tildeHint = readConfiguredValue()?.startsWith("~")
    ? ' The value starts with a literal "~", which neither Codex CLI nor Rulesync expands: use an absolute path or $HOME instead.'
    : "";
  throw new Error(
    `${CODEX_HOME_ENV} points to ${JSON.stringify(codexHome)}, but that path ${stats === undefined ? "does not exist" : "is not a directory"}. Codex CLI refuses to start with such a value; create the directory first, or unset the variable.${tildeHint}`,
  );
}
