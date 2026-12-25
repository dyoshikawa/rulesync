import { QWENCODE_COMMANDS_DIR_PATH } from "../../constants/qwencode-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import * as v from "../../utils/valibot.js";
import { FrontmatterMarkdownToolCommand } from "./frontmatter-markdown-command.js";
import type { ToolCommandSettablePaths } from "./tool-command.js";

// looseObject preserves unknown keys during parsing
export const QwencodeCommandFrontmatterSchema = v.looseObject({
  description: v.optional(v.string()),
  // Read by Qwen Code's FileCommandLoader alongside `description` (only
  // `description` is in the docs page, but all four are parsed): invocation
  // guidance, completion hint, and the model-invocation opt-out. Declared so
  // the surface is typed and validated like every peer command adapter.
  when_to_use: v.optional(v.string()),
  "argument-hint": v.optional(v.string()),
  "disable-model-invocation": v.optional(v.boolean()),
});

export type QwencodeCommandFrontmatter = v.InferOutput<typeof QwencodeCommandFrontmatterSchema>;

export class QwencodeCommand extends FrontmatterMarkdownToolCommand<QwencodeCommandFrontmatter> {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolCommandSettablePaths {
    return {
      relativeDirPath: QWENCODE_COMMANDS_DIR_PATH,
    };
  }

  protected static override getToolTarget(): ToolTarget {
    return "qwencode";
  }

  protected static override getFrontmatterSchema() {
    return QwencodeCommandFrontmatterSchema;
  }
}
