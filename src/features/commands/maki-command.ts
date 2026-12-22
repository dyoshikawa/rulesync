import { join } from "node:path";

import { MAKI_COMMANDS_DIR_NAME, makiConfigDir } from "../../constants/maki-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import * as v from "../../utils/valibot.js";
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
// looseObject preserves unknown keys during parsing
export const MakiCommandFrontmatterSchema = v.looseObject({
  name: v.optional(v.string()),
  description: v.optional(v.string()),
  "argument-hint": v.optional(v.string()),
});

export type MakiCommandFrontmatter = v.InferOutput<typeof MakiCommandFrontmatterSchema>;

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
