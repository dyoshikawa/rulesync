import { join } from "node:path";

import { SKILL_FILE_NAME } from "../../constants/general.js";
import { ZED_SKILLS_DIR_PATH } from "../../constants/zed-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { collectSkillNameViolations } from "../skills/skills-utils.js";
import {
  resolveAntigravityCommandSkillName,
  rulesyncSkillTakesPrecedence,
} from "./antigravity-command-skill-name.js";
import { RulesyncCommand, type RulesyncCommandFrontmatter } from "./rulesync-command.js";
import { SkillBackedToolCommand } from "./skill-backed-command.js";
import { type ToolCommandSettablePaths } from "./tool-command.js";
import { resolveZedCommandSkillName } from "./zed-command-skill-name.js";

const ANTIGRAVITY_COMMAND_TARGETS: readonly ToolTarget[] = ["antigravity-ide", "antigravity-cli"];

/**
 * Represents a Zed slash command, emitted as a Zed Agent Skill.
 *
 * Zed has no command file format of its own: every installed skill is a `/name`
 * slash command, and `disable-model-invocation: true` hides a skill from the
 * agent's catalog so it runs only when the user invokes it. Zed's own Rules →
 * Skills migration turns non-default Rules into skills with that flag. Each
 * rulesync command is therefore emitted as
 * `.agents/skills/<slug>/SKILL.md` (project) or `~/.agents/skills/<slug>/SKILL.md`
 * (global) with `name`, `description` and `disable-model-invocation: true`.
 *
 * `.agents/skills/` is the shared Agent Skills root, so other tools reading it
 * see the command as a skill too. The skills feature neither imports nor
 * orphan-deletes a directory named after a current command that targets `zed`
 * (see `zedCommandSkillNameExists`), and a rulesync skill written to the same
 * directory takes precedence over the command.
 *
 * Import and deletion are no-ops for this target: the skills feature owns the
 * `.agents/skills/` tree (mirrors the Devin, Warp and Kimi Code targets).
 *
 * @see https://zed.dev/docs/ai/skills#manual-invocation
 * @see https://zed.dev/docs/ai/skills#disable-model-invocation
 * @see https://zed.dev/docs/ai/rules#migrating-to-skills
 */
export class ZedCommand extends SkillBackedToolCommand {
  static override isTargetedByRulesyncCommand(rulesyncCommand: RulesyncCommand): boolean {
    return this.isTargetedByRulesyncCommandDefault({
      rulesyncCommand,
      toolTarget: "zed",
    });
  }

  static getSettablePaths(_params: { global?: boolean } = {}): ToolCommandSettablePaths {
    // Same relative path in both scopes; the output root (project or home
    // directory) tells them apart, as for Zed skills.
    return { relativeDirPath: ZED_SKILLS_DIR_PATH };
  }

  protected static override getSkillFrontmatter({
    slug,
    frontmatter,
  }: {
    slug: string;
    frontmatter: RulesyncCommandFrontmatter;
  }): Record<string, unknown> {
    return {
      name: slug,
      description: frontmatter.description ?? `${slug} command`,
      "disable-model-invocation": true,
    };
  }

  /**
   * The emitted `.agents/skills/<slug>/` directory, so a skills target sharing
   * that tree does not sweep it as an orphan skill in the same run.
   */
  override getClaimedDirPaths(): string[] {
    if (this.relativeFilePath !== SKILL_FILE_NAME) {
      return [];
    }
    return [join(this.outputRoot, this.relativeDirPath)];
  }

  /**
   * A command is not emitted for Zed when:
   * - its name is one Zed refuses to load (Zed skill names are lowercase
   *   letters, digits and hyphens, at most 64 characters);
   * - a rulesync skill of the same name is written to the same directory (the
   *   skill wins, as for the Antigravity targets);
   * - in the project scope, an Antigravity target in the same run emits the
   *   same command into the same `.agents/skills/<name>/SKILL.md`. Antigravity
   *   keeps the file, so the output does not depend on target order; Zed still
   *   loads it as a skill invocable as `/<name>`.
   */
  static async getWriteBlockReason({
    rulesyncCommand,
    global,
    inputRoots,
    runToolTargets = [],
  }: {
    rulesyncCommand: RulesyncCommand;
    global: boolean;
    inputRoots: readonly string[];
    runToolTargets?: readonly ToolTarget[];
  }): Promise<string | null> {
    const name = resolveZedCommandSkillName(rulesyncCommand);
    const violations =
      name.length === 0
        ? ["`name` must not be empty"]
        : collectSkillNameViolations({ name, authority: "Zed" });
    if (violations.length > 0) {
      return `Zed loads a command only as a skill and does not load a skill with this name: ${violations.join("; ")}. Rename the command file to keep it for Zed`;
    }

    if (
      await rulesyncSkillTakesPrecedence({
        inputRoots,
        dirName: name,
        skillsRelativeDirPath: ZED_SKILLS_DIR_PATH,
        global,
      })
    ) {
      return "a rulesync skill with the same name targets the same skill directory and takes precedence; rename one of them to keep both";
    }

    if (!global && this.isEmittedByAntigravity({ rulesyncCommand, name, runToolTargets })) {
      return "an Antigravity target in this run writes the same command to the same `.agents/skills/` directory, which Zed also loads as a slash command";
    }

    return null;
  }

  private static isEmittedByAntigravity({
    rulesyncCommand,
    name,
    runToolTargets,
  }: {
    rulesyncCommand: RulesyncCommand;
    name: string;
    runToolTargets: readonly ToolTarget[];
  }): boolean {
    const targets = rulesyncCommand.getFrontmatter().targets ?? ["*"];
    const antigravityTargets = ANTIGRAVITY_COMMAND_TARGETS.filter(
      (target) =>
        runToolTargets.includes(target) && (targets.includes("*") || targets.includes(target)),
    );
    if (antigravityTargets.length === 0) {
      return false;
    }
    try {
      return resolveAntigravityCommandSkillName(rulesyncCommand) === name;
    } catch {
      // Antigravity skips a command whose trigger sanitizes to nothing.
      return false;
    }
  }
}
