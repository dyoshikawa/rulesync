import { basename, join, relative } from "node:path";

import {
  COPILOT_SKILLS_DIR_PATH,
  COPILOT_SKILLS_GLOBAL_DIR_PATH,
} from "../../constants/copilot-paths.js";
import {
  COMMANDS_FEATURE_SUBDIR,
  CURATED_COMMANDS_FEATURE_SUBDIR,
} from "../../constants/rulesync-paths.js";
import { caseFoldIdentity } from "../../types/feature-processor.js";
import { findFilesByGlobs, toPosixPath } from "../../utils/file.js";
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
 * taking precedence over it. Shared by the `copilot` and `copilotcli` skills
 * targets, which both own those trees.
 */
export async function isCopilotCommandSkillDir({
  relativeDirPath,
  dirName,
  inputRoots,
  global,
}: {
  relativeDirPath: string;
  dirName: string;
  inputRoots: readonly string[];
  global: boolean;
}): Promise<boolean> {
  const skillsRelativeDirPath = global ? COPILOT_SKILLS_GLOBAL_DIR_PATH : COPILOT_SKILLS_DIR_PATH;
  if (relativeDirPath !== skillsRelativeDirPath) {
    return false;
  }
  if (!(await copilotCommandSkillNameExists({ inputRoots, dirName }))) {
    return false;
  }
  return !(await rulesyncSkillTakesPrecedence({
    inputRoots,
    dirName,
    skillsRelativeDirPath,
    global,
  }));
}
