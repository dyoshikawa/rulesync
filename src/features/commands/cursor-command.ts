import { CURSOR_COMMANDS_DIR_PATH } from "../../constants/cursor-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { stringifyFrontmatter } from "../../utils/frontmatter.js";
import * as v from "../../utils/valibot.js";
import { FrontmatterMarkdownToolCommand } from "./frontmatter-markdown-command.js";
import type { RulesyncCommandFrontmatter } from "./rulesync-command.js";
import type { ToolCommandSettablePaths } from "./tool-command.js";

// looseObject preserves unknown keys during parsing
export const CursorCommandFrontmatterSchema = v.looseObject({
  description: v.optional(v.string()),
  handoffs: v.optional(
    v.array(
      v.looseObject({
        label: v.string(),
        agent: v.optional(v.string()),
        prompt: v.optional(v.string()),
        send: v.optional(v.boolean()),
      }),
    ),
  ),
});

export type CursorCommandFrontmatter = v.InferOutput<typeof CursorCommandFrontmatterSchema>;

export class CursorCommand extends FrontmatterMarkdownToolCommand<CursorCommandFrontmatter> {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolCommandSettablePaths {
    return {
      relativeDirPath: CURSOR_COMMANDS_DIR_PATH,
    };
  }

  protected static override getToolTarget(): ToolTarget {
    return "cursor";
  }

  protected static override getFrontmatterSchema() {
    return CursorCommandFrontmatterSchema;
  }

  protected static override stringifyFileContent({
    body,
    frontmatter,
  }: {
    body: string;
    frontmatter: Record<string, unknown>;
  }): string {
    return stringifyFrontmatter(body, frontmatter, { avoidBlockScalars: true });
  }

  protected static override toToolFrontmatter(
    rulesyncFrontmatter: RulesyncCommandFrontmatter,
  ): CursorCommandFrontmatter {
    // Merge cursor-specific fields from rulesync frontmatter
    const cursorFields = rulesyncFrontmatter.cursor ?? {};

    return {
      ...(rulesyncFrontmatter.description && { description: rulesyncFrontmatter.description }),
      ...cursorFields,
    };
  }

  protected static override getDeletionFrontmatter(): CursorCommandFrontmatter {
    return {};
  }
}
