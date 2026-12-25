import { QWENCODE_AGENTS_DIR_PATH } from "../../constants/qwencode-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import * as v from "../../utils/valibot.js";
import { FrontmatterMarkdownToolSubagent } from "./frontmatter-markdown-subagent.js";
import type { ToolSubagentSettablePaths } from "./tool-subagent.js";

const QwencodeSubagentFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.optional(v.string()),
  model: v.optional(v.string()),
  approvalMode: v.optional(v.string()),
  tools: v.optional(v.array(v.string())),
  disallowedTools: v.optional(v.array(v.string())),
  maxTurns: v.optional(v.number()),
  color: v.optional(v.string()),
  // Qwen Code documents per-agent `mcpServers` as a record of MCP server specs
  // (an object), but earlier rulesync versions only accepted an array of server
  // names. Accept both so per-agent MCP overrides round-trip either way. See
  // QwenLM/qwen-code docs/users/features/sub-agents.md.
  mcpServers: v.optional(v.union([v.array(v.string()), v.record(v.string(), v.looseObject({}))])),
  hooks: v.optional(v.unknown()),
});

type QwencodeSubagentFrontmatter = v.InferOutput<typeof QwencodeSubagentFrontmatterSchema>;

export class QwencodeSubagent extends FrontmatterMarkdownToolSubagent<QwencodeSubagentFrontmatter> {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolSubagentSettablePaths {
    return {
      relativeDirPath: QWENCODE_AGENTS_DIR_PATH,
    };
  }

  protected static override getToolTarget(): ToolTarget {
    return "qwencode";
  }

  protected static override getFrontmatterSchema() {
    return QwencodeSubagentFrontmatterSchema;
  }
}
