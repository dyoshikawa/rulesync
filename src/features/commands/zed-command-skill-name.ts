import { basename, join, relative } from "node:path";

import { SKILL_FILE_NAME } from "../../constants/general.js";
import { COMMANDS_FEATURE_SUBDIR } from "../../constants/rulesync-paths.js";
import { isTargetedByTargets, type ToolTarget } from "../../types/tool-targets.js";
import { findFilesByGlobs, readFileContentOrNull, toPosixPath } from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { collectSkillNameViolations } from "../skills/skills-utils.js";
import { rulesyncSkillTakesPrecedence } from "./antigravity-command-skill-name.js";
import { RulesyncCommand } from "./rulesync-command.js";

/**
 * The skill directory name (and `/<name>` slash command) a Zed command is
 * emitted under: the command's file name without `.md`, unchanged.
 */
export function resolveZedCommandSkillName(rulesyncCommand: RulesyncCommand): string {
  return basename(rulesyncCommand.getRelativeFilePath(), ".md");
}

/**
 * The reasons Zed would refuse to load a skill named `name`, or an empty list.
 * Zed only loads a skill named with lowercase letters, digits and hyphens (at
 * most 64 characters), so a command whose name breaks that rule is skipped
 * rather than rewritten — rewriting would let two commands (`Deploy.md`,
 * `deploy.md`, or `a.b.md`, `a-b.md`) silently share one directory.
 */
export function collectZedCommandSkillNameViolations(name: string): string[] {
  if (name.length === 0) {
    return ["`name` must not be empty"];
  }
  return collectSkillNameViolations({ name, authority: "Zed" });
}

/**
 * Whether `zed` is among `runToolTargets` and emits the command under the skill
 * name `skillName`, for a target that emits commands into the same
 * `.agents/skills/` tree (Codex CLI).
 */
export function isCommandEmittedByZed({
  rulesyncCommand,
  skillName,
  runToolTargets,
}: {
  rulesyncCommand: RulesyncCommand;
  skillName: string;
  runToolTargets: readonly ToolTarget[];
}): boolean {
  return (
    runToolTargets.includes("zed") &&
    isTargetedByTargets({
      targets: rulesyncCommand.getFrontmatter().targets,
      toolTarget: "zed",
    }) &&
    resolveZedCommandSkillName(rulesyncCommand) === skillName &&
    collectZedCommandSkillNameViolations(skillName).length === 0
  );
}

/**
 * Whether the commands feature emits a skill directory named `dirName` into
 * the shared `.agents/skills/` tree for the `zed` target, i.e. a rulesync
 * command targeting `zed` (or `*`) is named exactly `dirName`, the name is one
 * Zed loads (otherwise the command is never written), and no rulesync skill
 * written to the same directory takes precedence over it (see
 * {@link rulesyncSkillTakesPrecedence}).
 *
 * Commands are merged across input roots by relative path with the last root
 * winning, as in the commands feature. Nested commands are flattened before
 * they are named, either to their basename or to their dash-joined path
 * depending on configuration, so both spellings are considered.
 */
export async function zedCommandSkillNameExists({
  inputRoots,
  dirName,
  skillsRelativeDirPath,
  global,
}: {
  inputRoots: readonly string[];
  dirName: string;
  skillsRelativeDirPath: string;
  global: boolean;
}): Promise<boolean> {
  if (collectZedCommandSkillNameViolations(dirName).length > 0) {
    return false;
  }

  const commandsByPath = new Map<string, { root: string; relativeFilePath: string }>();
  for (const root of inputRoots) {
    const commandsDirPath = join(root, COMMANDS_FEATURE_SUBDIR);
    for (const commandPath of await findFilesByGlobs("**/*.md", { cwd: commandsDirPath })) {
      const relativeFilePath = toPosixPath(relative(commandsDirPath, commandPath));
      commandsByPath.set(relativeFilePath, { root, relativeFilePath });
    }
  }

  for (const { root, relativeFilePath } of commandsByPath.values()) {
    const flatSpellings = [basename(relativeFilePath), relativeFilePath.split("/").join("-")];
    if (!flatSpellings.some((flat) => basename(flat, ".md") === dirName)) {
      continue;
    }
    let rulesyncCommand: RulesyncCommand;
    try {
      rulesyncCommand = await RulesyncCommand.fromFile({
        outputRoot: root,
        relativeDirPath: COMMANDS_FEATURE_SUBDIR,
        relativeFilePath,
      });
    } catch {
      // An unreadable command is reported by the commands feature itself.
      continue;
    }
    const targets = rulesyncCommand.getFrontmatter().targets ?? ["*"];
    if (!targets.includes("*") && !targets.includes("zed")) {
      continue;
    }
    return !(await rulesyncSkillTakesPrecedence({
      inputRoots,
      dirName,
      skillsRelativeDirPath,
      global,
    }));
  }
  return false;
}

/**
 * Whether the `SKILL.md` in `skillDirPath` has the shape a Zed command is
 * written in (`disable-model-invocation: true`). The ownership check requires
 * it, so a same-named skill the user wrote by hand — for instance in
 * `~/.agents/skills/` by someone who does not use Zed but keeps a command of
 * that name for other tools — is still imported and swept as a skill.
 */
export async function isZedCommandSkillFile({
  skillDirPath,
}: {
  skillDirPath: string;
}): Promise<boolean> {
  const filePath = join(skillDirPath, SKILL_FILE_NAME);
  const content = await readFileContentOrNull(filePath);
  if (content === null) {
    return false;
  }
  try {
    return parseFrontmatter(content, filePath).frontmatter["disable-model-invocation"] === true;
  } catch {
    // Left to the skill loader, which reports the malformed file.
    return false;
  }
}
