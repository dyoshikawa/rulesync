import { join } from "node:path";

import { z } from "zod/mini";

import { MAKI_COMMANDS_DIR_NAME, makiConfigDir } from "../../constants/maki-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { FrontmatterMarkdownToolCommand } from "./frontmatter-markdown-command.js";
import type { ToolCommandSettablePaths } from "./tool-command.js";

/**
 * Maki custom slash commands are Markdown files under `.maki/commands/`
 * (project) and `~/.config/maki/commands/` (user). The optional frontmatter
 * accepts `name`, `description` and `argument-hint`, and the body uses
 * `$ARGUMENTS`, the same placeholder rulesync's universal command syntax uses.
 *
 * @see https://maki.sh/docs/commands/
 */
// looseObject preserves unknown keys during parsing (like passthrough in Zod 3)
export const MakiCommandFrontmatterSchema = z.looseObject({
  name: z.optional(z.string()),
  description: z.optional(z.string()),
  "argument-hint": z.optional(z.string()),
});

export type MakiCommandFrontmatter = z.infer<typeof MakiCommandFrontmatterSchema>;

export class MakiCommand extends FrontmatterMarkdownToolCommand<MakiCommandFrontmatter> {
  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolCommandSettablePaths {
    return {
      relativeDirPath: join(makiConfigDir({ global }), MAKI_COMMANDS_DIR_NAME),
    };
  }

  protected static override getToolTarget(): ToolTarget {
    return "maki";
  }

  protected static override getFrontmatterSchema() {
    return MakiCommandFrontmatterSchema;
  }
}
