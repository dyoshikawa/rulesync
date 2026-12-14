import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";

import {
  COPILOT_SKILLS_DIR_PATH,
  COPILOT_SKILLS_GLOBAL_DIR_PATH,
} from "../../constants/copilot-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import {
  COMMANDS_FEATURE_SUBDIR,
  CURATED_COMMANDS_FEATURE_SUBDIR,
} from "../../constants/rulesync-paths.js";
import { caseFoldIdentity } from "../../types/feature-processor.js";
import { stripControlCharacters } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { findFilesByGlobs, isFileNotFoundError, toPosixPath } from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { type Logger, warnOnceWithFallback } from "../../utils/logger.js";
import { rulesyncSkillTakesPrecedence } from "./antigravity-command-skill-name.js";
import { RulesyncCommand } from "./rulesync-command.js";

/** VS Code's documented maximum skill name length. */
const COPILOT_SKILL_NAME_MAX_LENGTH = 64;

/**
 * The skill name (and directory name) a Copilot command is emitted under. VS
 * Code allows only lowercase letters, numbers and hyphens in a skill name (at
 * most 64 characters) and silently skips a skill whose name breaks that rule,
 * so the command's file name is lowercased, every other character becomes a
 * hyphen, runs of hyphens are collapsed and leading/trailing ones dropped.
 * @see https://code.visualstudio.com/docs/agents/reference/agent-skills-reference
 */
export function copilotCommandSkillName(relativeFilePath: string): string {
  const name = basename(relativeFilePath, ".md")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, COPILOT_SKILL_NAME_MAX_LENGTH)
    .replace(/-+$/, "");
  return name || "command";
}

/**
 * SKILL.md keys a command may author through its `copilot:` section. They are
 * the slash-command-related fields of the VS Code agent skill reference.
 * @see https://code.visualstudio.com/docs/agents/reference/agent-skills-reference
 */
export const COPILOT_COMMAND_SKILL_KEYS = [
  "argument-hint",
  "user-invocable",
  "disable-model-invocation",
  "context",
] as const;

/** Every frontmatter key a command skill can carry, as `CopilotCommand` writes it. */
const COPILOT_COMMAND_SKILL_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  ...COPILOT_COMMAND_SKILL_KEYS,
]);

/**
 * Whether the `SKILL.md` content looks like what `CopilotCommand` writes for
 * the skill `dirName`: its `name` is the directory name, it carries the
 * boolean `disable-model-invocation` rulesync always writes for a command
 * (a non-boolean value from the `copilot:` section is never written), and it
 * has no key a command skill cannot have. A file that does not parse is not.
 */
function isRulesyncCommandSkillContent({
  content,
  dirName,
}: {
  content: string;
  dirName: string;
}): boolean {
  let frontmatter: Record<string, unknown>;
  try {
    ({ frontmatter } = parseFrontmatter(content));
  } catch {
    return false;
  }
  return (
    frontmatter.name === dirName &&
    typeof frontmatter.description === "string" &&
    typeof frontmatter["disable-model-invocation"] === "boolean" &&
    Object.keys(frontmatter).every((key) => COPILOT_COMMAND_SKILL_FRONTMATTER_KEYS.has(key))
  );
}

/** Whether `error` is the `EACCES` / `EPERM` a permission problem raises. */
function isPermissionError(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return code === "EACCES" || code === "EPERM";
}

/** `lstat` that reads a missing path as `null` and rethrows anything else. */
async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isFileNotFoundError(error)) return null;
    throw error;
  }
}

/**
 * What {@link inspectGlobalCommandSkillDir} found: a directory the command may
 * write, one it must not write (with the reason it logs), or one it must not
 * write because the directory or its `SKILL.md` could not be read — kept apart
 * because the skills side reports that case on its own, with the error.
 */
type GlobalCommandSkillDirInspection =
  | { kind: "writable" }
  | { kind: "blocked"; reason: string }
  | { kind: "unreadable"; reason: string; displayPath: string; error: unknown };

/**
 * Inspects the personal skill directory `~/.copilot/skills/<dirName>/` for
 * {@link globalCommandSkillDirWriteBlockReason} and
 * {@link isCopilotCommandSkillDir}.
 */
async function inspectGlobalCommandSkillDir({
  outputRoot,
  dirName,
}: {
  outputRoot: string;
  dirName: string;
}): Promise<GlobalCommandSkillDirInspection> {
  const displayPath = join(COPILOT_SKILLS_GLOBAL_DIR_PATH, dirName);
  const skillDirPath = join(outputRoot, displayPath);
  const skillFilePath = join(skillDirPath, SKILL_FILE_NAME);
  const blocked = (reason: string): GlobalCommandSkillDirInspection => ({
    kind: "blocked",
    reason,
  });
  const handWrittenReason =
    `${displayPath} in the home directory holds a skill rulesync did not generate from a ` +
    "command; rename the command, remove the skill directory to let the command replace it, " +
    "or import the skill with 'rulesync import --global --targets copilot --features skills' " +
    "(written to the home directory's .rulesync/skills/; move it if you generate from another " +
    "source directory), after which the rulesync skill takes precedence over the command. " +
    "This blocks only command generation: a skills --delete run can still remove this directory " +
    "as an orphan. To keep it, import the skill before running --delete, or set " +
    '"preserveUnownedSkills": true in rulesync.jsonc';
  try {
    const dirStat = await lstatOrNull(skillDirPath);
    if (dirStat === null) {
      return { kind: "writable" };
    }
    const fileStat = dirStat.isDirectory() ? await lstatOrNull(skillFilePath) : null;
    if (dirStat.isSymbolicLink() || fileStat?.isSymbolicLink()) {
      return blocked(
        `${displayPath} in the home directory is a symbolic link, and rulesync does not write ` +
          "a command skill through one; rename the command or remove the link",
      );
    }
    if (!dirStat.isDirectory()) {
      return blocked(
        `${displayPath} in the home directory is not a skill directory, so rulesync does not ` +
          "overwrite it; rename the command or move the file",
      );
    }
    const entries = await readdir(skillDirPath);
    if (entries.some((entry) => entry !== SKILL_FILE_NAME && !entry.startsWith("."))) {
      return blocked(handWrittenReason);
    }
    if (fileStat === null) {
      return { kind: "writable" };
    }
    if (!fileStat.isFile()) {
      return blocked(handWrittenReason);
    }
    const content = await readFile(skillFilePath, "utf-8");
    return isRulesyncCommandSkillContent({ content, dirName })
      ? { kind: "writable" }
      : blocked(handWrittenReason);
  } catch (error) {
    return {
      kind: "unreadable",
      reason:
        `${displayPath} in the home directory could not be read, so rulesync does not overwrite ` +
        "it; fix its permissions, or rename the command",
      displayPath,
      error,
    };
  }
}

/**
 * Why a global `copilot` command must not write the personal skill directory
 * `~/.copilot/skills/<dirName>/`, or `null` when it may. Personal skills are
 * often hand-written, outside version control, or linked in from a dotfiles
 * checkout, so a command only replaces a directory that is missing, or a plain
 * directory holding nothing but a regular `SKILL.md` rulesync generated from a
 * command earlier (see {@link isRulesyncCommandSkillContent}). Dot entries such
 * as `.DS_Store` or editor swap files are ignored. A directory or file that
 * cannot be read blocks the write.
 *
 * The reason is logged verbatim; it embeds only `dirName`, which
 * {@link copilotCommandSkillName} restricts to `[a-z0-9-]`.
 */
export async function globalCommandSkillDirWriteBlockReason({
  outputRoot,
  dirName,
}: {
  outputRoot: string;
  dirName: string;
}): Promise<string | null> {
  const inspection = await inspectGlobalCommandSkillDir({ outputRoot, dirName });
  return inspection.kind === "writable" ? null : inspection.reason;
}

/**
 * Whether a rulesync command targeting `copilot` is emitted under the skill
 * name `dirName`. Commands are merged across input roots by relative path
 * with the last root winning, as in the commands feature. Nested commands are
 * flattened before they are named, either to their basename or to their
 * dash-joined path depending on configuration, so both spellings count.
 */
async function copilotCommandSkillNameExists({
  inputRoots,
  dirName,
}: {
  inputRoots: readonly string[];
  dirName: string;
}): Promise<boolean> {
  // Curated (`sources`) commands are read before local ones so a local
  // command of the same relative path shadows them, as in the commands feature.
  // Keyed case-insensitively, as the commands feature merges roots.
  const commandsByPath = new Map<
    string,
    { root: string; relativeDirPath: string; relativeFilePath: string }
  >();
  for (const root of inputRoots) {
    for (const relativeDirPath of [CURATED_COMMANDS_FEATURE_SUBDIR, COMMANDS_FEATURE_SUBDIR]) {
      const commandsDirPath = join(root, relativeDirPath);
      for (const commandPath of await findFilesByGlobs("**/*.md", { cwd: commandsDirPath })) {
        const relativeFilePath = toPosixPath(relative(commandsDirPath, commandPath));
        commandsByPath.set(caseFoldIdentity(relativeFilePath), {
          root,
          relativeDirPath,
          relativeFilePath,
        });
      }
    }
  }

  for (const { root, relativeDirPath, relativeFilePath } of commandsByPath.values()) {
    const spellings = [basename(relativeFilePath), relativeFilePath.split("/").join("-")];
    if (!spellings.some((spelling) => copilotCommandSkillName(spelling) === dirName)) {
      continue;
    }
    let targets: readonly string[];
    try {
      const rulesyncCommand = await RulesyncCommand.fromFile({
        outputRoot: root,
        relativeDirPath,
        relativeFilePath,
      });
      targets = rulesyncCommand.getFrontmatter().targets ?? ["*"];
    } catch {
      // An unreadable command is reported by the commands feature itself.
      continue;
    }
    if (targets.includes("*") || targets.includes("copilot")) {
      return true;
    }
  }
  return false;
}

/**
 * Whether the skill directory `dirName` under `relativeDirPath` is one the
 * `copilot` commands feature emits: the skills tree of the scope (project
 * `.github/skills/`, global `~/.copilot/skills/`), a rulesync command
 * targeting `copilot` with that name, and no rulesync skill of the same name
 * taking precedence over it. In global scope the directory must also be one
 * the command would write (see {@link globalCommandSkillDirWriteBlockReason}):
 * a hand-written personal skill the command refuses to overwrite stays a
 * plain skill, so it can be imported (and then takes precedence over the
 * command). A directory that cannot be read is such a plain skill too, which
 * is reported once per run through `logger`, since the commands side's warning
 * covers only the skipped command. Shared by the `copilot` and `copilotcli`
 * skills targets, which both own those trees.
 */
export async function isCopilotCommandSkillDir({
  outputRoot,
  relativeDirPath,
  dirName,
  inputRoots,
  global,
  logger,
}: {
  outputRoot: string;
  relativeDirPath: string;
  dirName: string;
  inputRoots: readonly string[];
  global: boolean;
  logger?: Logger;
}): Promise<boolean> {
  const skillsRelativeDirPath = global ? COPILOT_SKILLS_GLOBAL_DIR_PATH : COPILOT_SKILLS_DIR_PATH;
  if (relativeDirPath !== skillsRelativeDirPath) {
    return false;
  }
  if (!(await copilotCommandSkillNameExists({ inputRoots, dirName }))) {
    return false;
  }
  if (
    await rulesyncSkillTakesPrecedence({
      inputRoots,
      dirName,
      skillsRelativeDirPath,
      global,
    })
  ) {
    return false;
  }
  if (!global) {
    return true;
  }
  const inspection = await inspectGlobalCommandSkillDir({ outputRoot, dirName });
  if (inspection.kind === "unreadable") {
    // `dirName` matched a name `copilotCommandSkillName` produced above, so it
    // is `[a-z0-9-]` only and safe to log verbatim; the error names a path
    // under the output root, so it is stripped. Both skills targets share the
    // tree and the text depends only on the path and the error, so it is
    // reported once per run.
    warnOnceWithFallback(
      logger,
      `${inspection.displayPath} in the home directory could not be read ` +
        `(${stripControlCharacters(formatError(inspection.error))}), so rulesync cannot tell ` +
        "whether a copilot command generated it and treats it like any other personal skill, " +
        "which a skills --delete run treats as an orphan" +
        (isPermissionError(inspection.error) ? "; fix its permissions" : ""),
    );
  }
  return inspection.kind === "writable";
}
