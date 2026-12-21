import { isAbsolute, relative, resolve, sep } from "node:path";

import { CLAUDECODE_DIR } from "../constants/claudecode-paths.js";
import { getHomeDirectory, isSameOrAncestorIncludingLinks } from "./file.js";

export const CLAUDE_CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR";

let canonicalPathsDepth = 0;

/**
 * Run `fn` with the `CLAUDE_CONFIG_DIR` relocation switched off, so the Claude
 * Code adapters report their canonical `.claude/...` paths. Used where paths
 * are derived once for the whole process (the shared-file write order derived
 * at module load), which must not depend on the ambient environment.
 *
 * Synchronous callbacks only. The switch is a process-wide counter that is
 * restored as soon as `fn` returns, so an async `fn` would see the canonical
 * paths only up to its first `await`: everything it does after that would
 * silently use the relocated paths again. A `fn` that returns a promise (or
 * any thenable) therefore throws, once the switch is restored.
 */
export function withCanonicalClaudecodePaths<T>(fn: () => T): T {
  canonicalPathsDepth += 1;
  let result: T;
  try {
    result = fn();
  } finally {
    canonicalPathsDepth -= 1;
  }
  if (isThenable(result)) {
    throw new Error(
      "withCanonicalClaudecodePaths takes a synchronous callback only; the callback returned a promise",
    );
  }
  return result;
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function readConfiguredValue(): string | undefined {
  const configured = process.env[CLAUDE_CONFIG_DIR_ENV]?.trim();
  return configured ? configured : undefined;
}

/**
 * The user configuration directory Claude Code reads when `CLAUDE_CONFIG_DIR`
 * relocates it, or `undefined` when the default `~/.claude` (with
 * `~/.claude.json` beside it) applies.
 *
 * Claude Code documents that the variable moves the user settings, session
 * history, plugins and the `.claude.json` file into the named directory, and
 * that saved workflows and local scheduled tasks follow it. Rulesync places the
 * rest of the user-level tree (`CLAUDE.md`, `rules/`, `commands/`, `agents/`,
 * `skills/`, `output-styles/`, `loop.md`) beneath it as well, following Claude
 * Code's behavior of reading its whole user configuration from that directory.
 * Community reports describe Xcode's Claude Agent running with it set to
 * `~/Library/Developer/Xcode/CodingAssistant/ClaudeAgentConfig`, the folder
 * Apple documents for Claude Agent configuration.
 *
 * A blank value selects the default. A relative value is resolved against the
 * working directory, as Claude Code's own `path` calls resolve it.
 *
 * @throws Error when the value is the home directory, one of its ancestors or
 *   the filesystem root (also through a symbolic link): the relocated directory
 *   owns everything beneath it, so a generate (and `--delete` in particular)
 *   would write `CLAUDE.md`, `settings.json`, `commands/` and `skills/` straight
 *   into the home directory. Same rule as `DEEPAGENTS_HOME`.
 *
 * @see https://code.claude.com/docs/en/env-vars
 * @see https://code.claude.com/docs/en/claude-directory#directory-locations
 * @see https://developer.apple.com/documentation/xcode/extending-and-customizing-agents
 * @see https://fatbobman.com/en/posts/xcode-263-claude/ (community report)
 */
export function getClaudecodeConfigDir(): string | undefined {
  if (canonicalPathsDepth > 0) return undefined;
  const configured = readConfiguredValue();
  if (configured === undefined) return undefined;
  const configDir = resolve(configured);
  if (
    isSameOrAncestorIncludingLinks({
      ancestor: configDir,
      descendant: resolve(getHomeDirectory()),
    })
  ) {
    throw new Error(
      `Invalid ${CLAUDE_CONFIG_DIR_ENV} ${JSON.stringify(configured)}: it is the home directory or one of its ancestors, so Claude Code's user configuration (CLAUDE.md, settings.json, commands/, skills/ …) would be written, and swept with --delete, directly in it. Point it at a dedicated directory such as "~/.claude-work", or unset it.`,
    );
  }
  return configDir;
}

/**
 * A warning for a `CLAUDE_CONFIG_DIR` that starts with a literal `~`, or
 * `undefined`. A shell expands `~` only when it is unquoted, and neither
 * Claude Code nor Rulesync expands it, so such a value names a directory
 * literally called `~` below the working directory.
 */
export function getClaudecodeConfigDirWarning(): string | undefined {
  const configured = readConfiguredValue();
  if (configured === undefined || !configured.startsWith("~")) return undefined;
  return `${CLAUDE_CONFIG_DIR_ENV} ${JSON.stringify(configured)} starts with a literal "~", which neither Claude Code nor Rulesync expands, so it is resolved against the working directory as ${JSON.stringify(resolve(configured))}. Use an absolute path or $HOME instead.`;
}

/**
 * Map a canonical `.claude/...` path constant onto the directory the Claude
 * Code targets actually write in the requested scope.
 *
 * Project scope, and global scope without a `CLAUDE_CONFIG_DIR` override, keep
 * the constant as-is. When the variable relocates the user configuration
 * directory, that directory becomes the output root (see
 * `resolveToolOutputRoot`), so the `.claude` prefix is stripped:
 * `.claude/skills` becomes `skills` beneath it. A path outside `.claude/` —
 * the home-level `.claude.json`, at `.` — is kept, since Claude Code then reads
 * that file from the root of the relocated directory too.
 */
export function getClaudecodeRelativeDirPath({
  global,
  relativeDirPath,
}: {
  global: boolean | undefined;
  relativeDirPath: string;
}): string {
  if (!global || getClaudecodeConfigDir() === undefined) return relativeDirPath;

  const relativePath = relative(CLAUDECODE_DIR, relativeDirPath);
  // Not under `.claude/` (e.g. `.` for `.claude.json`): already relative to the
  // configuration directory root.
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    return relativeDirPath;
  }
  // `.` rather than `""` for the `.claude` directory itself, so the result
  // always names a directory the way the constants it replaces do.
  return relativePath || ".";
}

/**
 * Refuse a `CLAUDE_CONFIG_DIR` that equals, contains or lies inside a rulesync
 * input root, for a global run that targets Claude Code. An input root is the
 * source directory itself (`~/.rulesync`, not `~`), so Claude Code's files
 * (`skills/`, `commands/`, `agents/` …) would then be written over, or swept
 * from, the very sources they are generated from. Both sides are also compared
 * with symbolic links resolved, so a link into `.rulesync/` cannot slip past.
 *
 * This throws instead of falling back to `~/.claude`: every Claude Code adapter
 * resolves its paths from the environment alone, so a fallback decided here
 * could not reach them. Failing before anything is written is the safe choice.
 *
 * Links are resolved only by `isSameOrAncestorIncludingLinks`, as in
 * `assertKiroHomeOutsideInputRoots`: a side whose links cannot be resolved is
 * compared as spelled. Unlike `KIRO_HOME`, such a value is not declined first,
 * but the errors that stop link resolution (a link loop, a missing search
 * permission) also stop the run from writing into that directory or reading
 * the sources of that input root.
 */
export function assertClaudecodeConfigDirOutsideInputRoots({
  inputRoots,
}: {
  inputRoots: readonly string[];
}): void {
  const configDir = getClaudecodeConfigDir();
  if (configDir === undefined) return;
  for (const inputRoot of inputRoots) {
    const root = resolve(inputRoot);
    if (
      isSameOrAncestorIncludingLinks({ ancestor: configDir, descendant: root }) ||
      isSameOrAncestorIncludingLinks({ ancestor: root, descendant: configDir })
    ) {
      throw new Error(
        `${CLAUDE_CONFIG_DIR_ENV} ${JSON.stringify(configDir)} overlaps the rulesync input root ${JSON.stringify(root)}, so the Claude Code global output would land among its own sources. Point ${CLAUDE_CONFIG_DIR_ENV} at a directory outside the input roots, or unset it.`,
      );
    }
  }
}
