import { basename, extname } from "node:path";

import { CLAUDECODE_COMMANDS_DIR_PATH } from "../../constants/claudecode-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { getClaudecodeRelativeDirPath } from "../../utils/claudecode-config-dir.js";
import * as v from "../../utils/valibot.js";
import { ClaudecodeArgumentHintSchema } from "../shared/claudecode-argument-hint.js";
import { warnOnOversizedClaudecodeFrontmatter } from "../shared/claudecode-frontmatter-size.js";
import { warnOnClaudecodeReservedName } from "../shared/claudecode-reserved-names.js";
import { FrontmatterMarkdownToolCommand } from "./frontmatter-markdown-command.js";
import type { RulesyncCommandFrontmatter } from "./rulesync-command.js";
import type {
  ToolCommandFromRulesyncCommandParams,
  ToolCommandSettablePaths,
} from "./tool-command.js";

// looseObject preserves unknown keys during parsing
export const ClaudecodeCommandFrontmatterSchema = v.looseObject({
  description: v.optional(v.string()),
  "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
  // Removes the listed tools from the model while the command is active.
  // Accepts the space/comma-separated string form or a YAML list, mirroring `allowed-tools`.
  "disallowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
  // A YAML list (the unquoted `[issue-number]` form) is joined back into the string form.
  "argument-hint": v.optional(ClaudecodeArgumentHintSchema),
  model: v.optional(v.string()),
  "disable-model-invocation": v.optional(v.boolean()),
});

export type ClaudecodeCommandFrontmatter = v.InferOutput<typeof ClaudecodeCommandFrontmatterSchema>;

export class ClaudecodeCommand extends FrontmatterMarkdownToolCommand<ClaudecodeCommandFrontmatter> {
  static getSettablePaths({ global }: { global?: boolean } = {}): ToolCommandSettablePaths {
    // `CLAUDE_CONFIG_DIR` relocates `~/.claude/commands/` in global scope.
    return {
      relativeDirPath: getClaudecodeRelativeDirPath({
        global,
        relativeDirPath: CLAUDECODE_COMMANDS_DIR_PATH,
      }),
    };
  }

  static override fromRulesyncCommand(
    params: ToolCommandFromRulesyncCommandParams,
  ): FrontmatterMarkdownToolCommand {
    const command = super.fromRulesyncCommand(params);
    const relativeFilePath = command.getRelativeFilePath();
    const name = basename(relativeFilePath, extname(relativeFilePath));
    if (this.warnsOnReservedNames()) {
      warnOnClaudecodeReservedName({ kind: "command", names: [name], logger: params.logger });
    }
    warnOnOversizedClaudecodeFrontmatter({
      kind: "command",
      name,
      frontmatter: command.getFrontmatter(),
      global: params.global,
      logger: params.logger,
    });
    return command;
  }

  /**
   * Whether generation warns about a name Claude Code reserves. Plugin
   * commands are namespaced (`plugin:command`), so the plugin subclass turns
   * it off.
   */
  protected static warnsOnReservedNames(): boolean {
    return true;
  }

  protected static override getToolTarget(): ToolTarget {
    return "claudecode";
  }

  protected static override getFrontmatterSchema() {
    return ClaudecodeCommandFrontmatterSchema;
  }

  protected override toRulesyncFrontmatter(): RulesyncCommandFrontmatter {
    const { description, ...extraFields } = this.frontmatter;
    // A field the schema normalized away (an empty-list `argument-hint`) is left
    // as an undefined key; drop it so it does not produce an empty section.
    const restFields = Object.fromEntries(
      Object.entries(extraFields).filter(([, value]) => value !== undefined),
    );

    return {
      targets: ["*"],
      description,
      // Preserve extra fields in claudecode section
      ...(Object.keys(restFields).length > 0 && { claudecode: restFields }),
    };
  }
}
