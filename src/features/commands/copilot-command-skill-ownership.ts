import { basename } from "node:path";

import { COPILOT_SKILLS_DIR_PATH } from "../../constants/copilot-paths.js";
import { rulesyncSkillTakesPrecedence } from "./antigravity-command-skill-name.js";
import { rulesyncCommandSlugExists } from "./command-skill-ownership.js";

/**
 * The skill name (and directory name) a Copilot command is emitted under. VS
 * Code allows only lowercase letters, numbers and hyphens in a skill name and
 * silently skips a skill whose name breaks that rule, so the command's file
 * name is lowercased and every other character becomes a hyphen.
 * @see https://code.visualstudio.com/docs/agents/reference/agent-skills-reference
 */
export function copilotCommandSkillName(relativeFilePath: string): string {
  return basename(relativeFilePath, ".md")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-");
}

/**
 * Whether the skill directory `dirName` under `relativeDirPath` is one the
 * `copilot` commands feature emits: the project `.github/skills/` tree, a
 * rulesync command targeting `copilot` with that name, and no rulesync skill
 * of the same name taking precedence over it. Shared by the `copilot` and
 * `copilotcli` skills targets, which both own that tree.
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
  if (global || relativeDirPath !== COPILOT_SKILLS_DIR_PATH) {
    return false;
  }
  if (
    !(await rulesyncCommandSlugExists({
      inputRoots,
      dirName,
      toolTarget: "copilot",
      toSlug: copilotCommandSkillName,
    }))
  ) {
    return false;
  }
  return !(await rulesyncSkillTakesPrecedence({
    inputRoots,
    dirName,
    skillsRelativeDirPath: COPILOT_SKILLS_DIR_PATH,
    global: false,
  }));
}
