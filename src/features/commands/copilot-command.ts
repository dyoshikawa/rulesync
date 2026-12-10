import { join } from "node:path";

import { z } from "zod/mini";

import {
  COPILOT_PROMPTS_DIR_PATH,
  COPILOT_SKILLS_DIR_PATH,
  COPILOT_SKILLS_GLOBAL_DIR_PATH,
} from "../../constants/copilot-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { rulesyncSkillTakesPrecedence } from "./antigravity-command-skill-name.js";
import { copilotCommandSkillName } from "./copilot-command-skill-ownership.js";
import {
  FrontmatterMarkdownToolCommand,
  type FrontmatterMarkdownToolCommandFrontmatter,
} from "./frontmatter-markdown-command.js";
import type { RulesyncCommand, RulesyncCommandFrontmatter } from "./rulesync-command.js";
import type {
  ToolCommandFromRulesyncCommandParams,
  ToolCommandSettablePaths,
} from "./tool-command.js";

// looseObject preserves unknown keys during parsing (like passthrough in Zod 3)
export const CopilotCommandFrontmatterSchema = z.looseObject({
  // `agent` is the VS Code prompt-file field (values `ask` | `agent` | `plan`
  // | a custom agent name), read when importing a legacy prompt file. See
  // https://code.visualstudio.com/docs/agent-customization/prompt-files
  agent: z.optional(z.string()),
  // `mode` is the deprecated predecessor of `agent`; still accepted for
  // backward compatibility and migrated to `agent` on import.
  mode: z.optional(z.string()),
  description: z.optional(z.string()),
});

export type CopilotCommandFrontmatter = z.infer<typeof CopilotCommandFrontmatterSchema>;

/**
 * SKILL.md keys a command may author through its `copilot:` section. They are
 * the slash-command-related fields of the VS Code agent skill reference.
 * @see https://code.visualstudio.com/docs/agents/reference/agent-skills-reference
 */
const COPILOT_COMMAND_SKILL_KEYS = [
  "argument-hint",
  "user-invocable",
  "disable-model-invocation",
  "context",
] as const;

/**
 * Prompt-file-only keys that have no skill equivalent. VS Code's own
 * prompt-file-to-skill conversion drops them too.
 * @see https://code.visualstudio.com/docs/agent-customization/migrate-customizations#convert-prompt-files-to-skills
 */
const COPILOT_PROMPT_ONLY_KEYS = ["agent", "mode", "model", "tools"] as const;

/**
 * Represents a GitHub Copilot slash command, emitted as an agent skill.
 *
 * Prompt files (`.github/prompts/*.prompt.md`) run only in the Local harness
 * of VS Code, which is deprecated and will be removed by February 2027; the
 * default Copilot harness does not load them and uses skills for reusable
 * workflows. Each rulesync command is therefore emitted as
 * `.github/skills/<name>/SKILL.md`, in the shape VS Code's own prompt-file
 * conversion produces: `name`, `description`, `disable-model-invocation:
 * true` (so the skill stays an on-demand slash command) and the argument
 * hint. A rulesync skill with the same name wins: the command is skipped with
 * a warning.
 *
 * {@link CopilotCommand.getSettablePaths} still returns the legacy prompts
 * directory, so `rulesync import` keeps reading existing prompt files and
 * `generate --delete` removes previously generated ones (the same migration
 * path as the Antigravity workflows-to-skills change).
 *
 * In global mode each command is emitted into the personal skills tree,
 * `~/.copilot/skills/<name>/SKILL.md`, the same tree `CopilotSkill` writes
 * there. Prompt files never had a home-relative location (user prompt files
 * live in the OS- and profile-specific VS Code data directory), so there is no
 * legacy global tree to import or sweep: the commands processor skips the tool
 * file scan in that scope (`skipGlobalToolFileScan`), and the skills feature
 * owns the `~/.copilot/skills/` tree.
 *
 * @see https://code.visualstudio.com/docs/agent-customization/prompt-files
 * @see https://code.visualstudio.com/docs/agent-customization/migrate-customizations#convert-prompt-files-to-skills
 */
export class CopilotCommand extends FrontmatterMarkdownToolCommand<CopilotCommandFrontmatter> {
  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolCommandSettablePaths {
    if (global) {
      // Never scanned (see `skipGlobalToolFileScan`): the personal skills
      // tree commands are emitted into.
      return { relativeDirPath: COPILOT_SKILLS_GLOBAL_DIR_PATH };
    }
    return {
      relativeDirPath: COPILOT_PROMPTS_DIR_PATH,
    };
  }

  /** The skills tree commands are emitted into in the given scope. */
  private static getSkillsRelativeDirPath({ global }: { global: boolean }): string {
    return global ? COPILOT_SKILLS_GLOBAL_DIR_PATH : COPILOT_SKILLS_DIR_PATH;
  }

  protected static override getToolTarget(): ToolTarget {
    return "copilot";
  }

  protected static override getFrontmatterSchema() {
    return CopilotCommandFrontmatterSchema;
  }

  static override fromRulesyncCommand({
    outputRoot = process.cwd(),
    rulesyncCommand,
    validate = true,
    logger,
    global = false,
  }: ToolCommandFromRulesyncCommandParams): CopilotCommand {
    const name = copilotCommandSkillName(rulesyncCommand.getRelativeFilePath());
    const rulesyncFrontmatter = rulesyncCommand.getFrontmatter();
    const copilotSection: Record<string, unknown> = rulesyncFrontmatter.copilot ?? {};

    const droppedKeys = COPILOT_PROMPT_ONLY_KEYS.filter((key) => copilotSection[key] !== undefined);
    if (droppedKeys.length > 0) {
      logger?.warn(
        `Copilot command ${quoteForLog(name)} is emitted as a skill, which has no ` +
          `${droppedKeys.map((key) => `'${key}'`).join(", ")} field; dropped from the ` +
          `'copilot' section. Use a custom agent to pin an agent, model or tool set.`,
      );
    }

    const skillFields: Record<string, unknown> = {};
    for (const key of COPILOT_COMMAND_SKILL_KEYS) {
      if (copilotSection[key] !== undefined) {
        skillFields[key] = copilotSection[key];
      }
    }

    // VS Code requires a description; a blank one falls back like a missing one.
    const description = rulesyncFrontmatter.description?.trim() || `${name} command`;
    const frontmatter: FrontmatterMarkdownToolCommandFrontmatter = {
      name,
      description,
      // A command is a user-invoked prompt, so the agent must not load the
      // skill on its own unless the `copilot:` section says otherwise.
      "disable-model-invocation": true,
      ...skillFields,
    };

    return new this({
      outputRoot,
      frontmatter,
      body: rulesyncCommand.getBody().trim(),
      relativeDirPath: join(CopilotCommand.getSkillsRelativeDirPath({ global }), name),
      relativeFilePath: SKILL_FILE_NAME,
      validate,
    });
  }

  /**
   * The emitted `.github/skills/<name>/` (or `~/.copilot/skills/<name>/`)
   * directory, so a skills target sharing that tree (`copilot`, `copilotcli`)
   * does not sweep it as an orphan skill.
   */
  override getClaimedDirPaths(): string[] {
    if (this.relativeFilePath !== SKILL_FILE_NAME) {
      return [];
    }
    return [join(this.outputRoot, this.relativeDirPath)];
  }

  /**
   * A rulesync skill with the same name that is written to the same
   * `.github/skills/<name>/` (or `~/.copilot/skills/<name>/`) directory takes
   * precedence over the command.
   */
  static async getWriteBlockReason({
    rulesyncCommand,
    global = false,
    inputRoots,
  }: {
    rulesyncCommand: RulesyncCommand;
    global?: boolean;
    inputRoots: readonly string[];
  }): Promise<string | null> {
    const dirName = copilotCommandSkillName(rulesyncCommand.getRelativeFilePath());
    if (
      await rulesyncSkillTakesPrecedence({
        inputRoots,
        dirName,
        skillsRelativeDirPath: CopilotCommand.getSkillsRelativeDirPath({ global }),
        global,
      })
    ) {
      return "a rulesync skill with the same name targets the same skill directory and takes precedence; rename one of them to keep both";
    }
    return null;
  }

  protected override toRulesyncFrontmatter(): RulesyncCommandFrontmatter {
    const { mode, agent, description, ...restFields } = this.frontmatter;

    // Migrate the deprecated `mode` field to `agent`. If both are present, the
    // explicit `agent` value wins.
    const resolvedAgent = agent ?? mode;

    const copilotFields = {
      ...restFields,
      ...(resolvedAgent !== undefined && { agent: resolvedAgent }),
    };

    return {
      targets: ["*"],
      description,
      // Preserve extra copilot-specific fields (including the normalized `agent`;
      // the deprecated `mode` is dropped in favor of `agent`).
      ...(Object.keys(copilotFields).length > 0 && { copilot: copilotFields }),
    };
  }

  protected override getRulesyncOutputRoot(): string {
    return this.outputRoot;
  }

  // Strip .prompt.md extension and normalize to .md
  protected override toRulesyncRelativeFilePath(): string {
    return this.relativeFilePath.replace(/\.prompt\.md$/, ".md");
  }
}
