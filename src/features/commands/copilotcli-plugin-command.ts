import { join } from "node:path";

import { z } from "zod/mini";

import {
  COPILOTCLI_PLUGIN_COMMANDS_DIR_NAME,
  COPILOTCLI_PLUGIN_EXTENSION_DIR,
} from "../../constants/plugin-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { FrontmatterMarkdownToolCommand } from "./frontmatter-markdown-command.js";
import type { ToolCommandSettablePaths } from "./tool-command.js";

// looseObject preserves unknown keys during parsing (like passthrough in Zod 3)
const CopilotcliPluginCommandFrontmatterSchema = z.looseObject({
  description: z.optional(z.string()),
});

export type CopilotcliPluginCommandFrontmatter = z.infer<
  typeof CopilotcliPluginCommandFrontmatterSchema
>;

/**
 * Slash command inside a Copilot CLI Agent Plugins 1.0 bundle
 * (`<plugin>/com.github.copilot/commands/<name>.md`). A plugin is the only
 * documented place Copilot CLI loads custom commands from besides
 * `.claude/commands/`, so the plain `copilotcli` target has no commands. The
 * command is a Markdown file with an optional `description` in its
 * frontmatter, like the Claude-format commands Copilot CLI also reads; extra
 * keys come from the `copilotcli` section of the Rulesync command, matching the
 * section the other `copilotcli-plugin` features read.
 *
 * @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference
 */
export class CopilotcliPluginCommand extends FrontmatterMarkdownToolCommand<CopilotcliPluginCommandFrontmatter> {
  static override getSettablePaths(): ToolCommandSettablePaths {
    return {
      relativeDirPath: join(COPILOTCLI_PLUGIN_EXTENSION_DIR, COPILOTCLI_PLUGIN_COMMANDS_DIR_NAME),
    };
  }

  protected static override getToolTarget(): ToolTarget {
    return "copilotcli-plugin";
  }

  protected static override getSectionKey(): string {
    return "copilotcli";
  }

  protected static override getFrontmatterSchema() {
    return CopilotcliPluginCommandFrontmatterSchema;
  }

  protected static override getDeletionFrontmatter(): CopilotcliPluginCommandFrontmatter {
    return {};
  }
}
