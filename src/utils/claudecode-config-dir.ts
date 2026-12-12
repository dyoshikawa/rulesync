import { isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";

import { CLAUDECODE_DIR } from "../constants/claudecode-paths.js";
import { RULESYNC_RELATIVE_DIR_PATH } from "../constants/rulesync-paths.js";
import { getToolRulesyncOutputRoot } from "./tool-home.js";

export const CLAUDE_CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR";

/**
 * The user configuration directory Claude Code reads when `CLAUDE_CONFIG_DIR`
 * relocates it, or `undefined` when the default `~/.claude` (with
 * `~/.claude.json` beside it) applies.
 *
 * Claude Code documents that the variable moves the user settings, session
 * history, plugins and the `.claude.json` file into the named directory, so the
 * whole user-level tree — `CLAUDE.md`, `rules/`, `commands/`, `agents/`,
 * `skills/`, `settings.json` and `.claude.json` — lives directly beneath it.
 * Xcode's Claude Agent is launched with it pointing at
 * `~/Library/Developer/Xcode/CodingAssistant/ClaudeAgentConfig`.
 *
 * A blank value selects the default. A relative value is resolved against the
 * working directory, as Claude Code's own `path` calls resolve it.
 *
 * @see https://code.claude.com/docs/en/env-vars
 * @see https://code.claude.com/docs/en/claude-directory#directory-locations
 * @see https://developer.apple.com/documentation/xcode/extending-and-customizing-agents
 */
export function getClaudecodeConfigDir(): string | undefined {
  const configured = process.env[CLAUDE_CONFIG_DIR_ENV]?.trim();
  return configured ? resolve(configured) : undefined;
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
 * Where the `.rulesync/` sources imported out of a Claude Code file belong:
 * `CLAUDE_CONFIG_DIR` redirects Claude Code's own files, but the sources
 * imported back out of them stay under the rulesync home.
 */
export function getClaudecodeRulesyncOutputRoot({
  nativeOutputRoot,
  global,
}: {
  nativeOutputRoot: string;
  global: boolean;
}): string {
  return getToolRulesyncOutputRoot({
    nativeOutputRoot,
    global,
    toolHome: getClaudecodeConfigDir,
  });
}

/**
 * Refuse a `CLAUDE_CONFIG_DIR` that equals or contains a rulesync input root,
 * or lies inside its `.rulesync/` source directory, for a global run that
 * targets Claude Code. Claude Code's files (`skills/`, `commands/`, `agents/`
 * …) would then be written over, or swept from, the very sources they are
 * generated from. Same rule as `assertKiroHomeOutsideInputRoots`.
 *
 * This throws instead of falling back to `~/.claude`: every Claude Code adapter
 * resolves its paths from the environment alone, so a fallback decided here
 * could not reach them. Failing before anything is written is the safe choice.
 */
export function assertClaudecodeConfigDirOutsideInputRoots({
  inputRoots,
}: {
  inputRoots: readonly string[];
}): void {
  const configDir = getClaudecodeConfigDir();
  if (configDir === undefined) return;
  const path = process.platform === "win32" ? win32 : posix;
  const caseInsensitive = process.platform === "darwin" || process.platform === "win32";
  const isSameOrAncestor = ({
    ancestor,
    descendant,
  }: {
    ancestor: string;
    descendant: string;
  }): boolean => {
    const fromAncestor = caseInsensitive
      ? path.relative(ancestor.toLowerCase(), descendant.toLowerCase())
      : path.relative(ancestor, descendant);
    return (
      fromAncestor === "" ||
      (fromAncestor !== ".." &&
        !fromAncestor.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(fromAncestor))
    );
  };
  for (const inputRoot of inputRoots) {
    const root = resolve(inputRoot);
    const sourceDir = join(root, RULESYNC_RELATIVE_DIR_PATH);
    if (
      isSameOrAncestor({ ancestor: configDir, descendant: root }) ||
      isSameOrAncestor({ ancestor: sourceDir, descendant: configDir })
    ) {
      throw new Error(
        `${CLAUDE_CONFIG_DIR_ENV} ${JSON.stringify(configDir)} overlaps the rulesync input root ${JSON.stringify(root)}, so the Claude Code global output would land among its own sources. Point ${CLAUDE_CONFIG_DIR_ENV} at a directory outside the input roots, or unset it.`,
      );
    }
  }
}
