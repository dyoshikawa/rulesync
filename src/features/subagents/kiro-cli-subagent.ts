import { isPlainObject, isRecord } from "../../utils/type-guards.js";
import { KiroSubagent } from "./kiro-subagent.js";
import type { ToolSubagent, ToolSubagentFromRulesyncSubagentParams } from "./tool-subagent.js";

// CLI 2.x permission fields that Kiro IDE 1.0 / CLI V3 do not read.
const KIRO_V2_PERMISSION_FIELDS = ["allowedTools", "toolsSettings"] as const;

function hasRules(permissions: unknown): boolean {
  return isRecord(permissions) && Array.isArray(permissions.rules) && permissions.rules.length > 0;
}

/**
 * Subagent generator for the **Kiro CLI**.
 *
 * The Kiro CLI reads agent definitions as JSON agent-config files under
 * `.kiro/agents/<name>.json`, which is exactly what {@link KiroSubagent} emits,
 * so this target reuses it verbatim and only narrows targeting to `kiro-cli`.
 * (The Kiro IDE, by contrast, reads Markdown subagents — see
 * {@link import("./kiro-ide-subagent.js").KiroIdeSubagent}.)
 *
 * A generated agent holds only `name`, `description` and `prompt` plus the
 * fields authored in the `kiro` section, so it is already valid in both CLI
 * 2.x and V3 unless that section carries the CLI 2.x `allowedTools` /
 * `toolsSettings` fields. Kiro's agent configuration reference says such a
 * profile without a `permissions` block "is skipped by V3 until /upgrade-agent
 * converts it" (and CLI 2.37+ rewrites it on launch), so generation warns and
 * points to the `kiro.permissions` block that makes the file universal.
 * Rulesync does not translate those fields itself: CLI 2.x command lists are
 * regexes and V3 matches globs, a conversion Kiro documents as lossy.
 * https://kiro.dev/docs/custom-agents/configuration-reference/
 * https://kiro.dev/docs/cli/v3/upgrade-agent/
 */
export class KiroCliSubagent extends KiroSubagent {
  protected static getToolTarget(): "kiro-cli" {
    return "kiro-cli";
  }

  static override fromRulesyncSubagent(
    params: ToolSubagentFromRulesyncSubagentParams,
  ): ToolSubagent {
    // `super.fromRulesyncSubagent` reports a non-mapping `kiro` section, so it is
    // only skipped here to keep the warning from being logged twice.
    const rawKiroSection: unknown = params.rulesyncSubagent.getFrontmatter().kiro;
    const kiroSection = isPlainObject(rawKiroSection) ? rawKiroSection : {};
    const v2Fields = KIRO_V2_PERMISSION_FIELDS.filter((field) => kiroSection[field] !== undefined);
    const permissions = kiroSection.permissions;
    if (v2Fields.length > 0 && permissions === undefined) {
      params.logger?.warn(
        `Kiro CLI subagent '${params.rulesyncSubagent.getRelativeFilePath()}' sets ${v2Fields.join(" and ")} ` +
          `without a 'permissions' block. Kiro IDE 1.0 and CLI V3 skip such an agent (CLI 2.37+ rewrites it on ` +
          `launch with a .json.bak backup); add the matching rules under 'kiro.permissions.rules' to make it valid in both.`,
      );
    } else if (v2Fields.length > 0 && !hasRules(permissions)) {
      params.logger?.warn(
        `Kiro CLI subagent '${params.rulesyncSubagent.getRelativeFilePath()}' sets ${v2Fields.join(" and ")} ` +
          `but its 'kiro.permissions' block has no rules, so Kiro IDE 1.0 and CLI V3 enforce none of them; ` +
          `add the matching rules under 'kiro.permissions.rules'.`,
      );
    }
    return super.fromRulesyncSubagent(params);
  }
}
