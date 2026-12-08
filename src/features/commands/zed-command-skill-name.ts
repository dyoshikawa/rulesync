import { basename, join, relative } from "node:path";

import { COMMANDS_FEATURE_SUBDIR } from "../../constants/rulesync-paths.js";
import { findFilesByGlobs, toPosixPath } from "../../utils/file.js";
import { rulesyncSkillTakesPrecedence } from "./antigravity-command-skill-name.js";
import { commandSlug } from "./command-skill-ownership.js";
import { RulesyncCommand } from "./rulesync-command.js";

/**
 * The skill directory name (and `/<name>` slash command) a Zed command is
 * emitted under: the command's slug, unchanged. Zed only loads a skill whose
 * `name` is lowercase letters, digits and hyphens, so a slug outside that rule
 * is skipped with a warning rather than rewritten — rewriting would let two
 * commands (`Deploy.md`, `deploy.md`) silently share one directory.
 */
export function resolveZedCommandSkillName(rulesyncCommand: RulesyncCommand): string {
  return commandSlug(rulesyncCommand.getRelativeFilePath());
}

/**
 * Whether the commands feature emits a skill directory named `dirName` into
 * the shared `.agents/skills/` tree for the `zed` target, i.e. a rulesync
 * command targeting `zed` (or `*`) resolves to that name and no rulesync skill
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
    if (!flatSpellings.some((flat) => commandSlug(flat) === dirName)) {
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
