import { join } from "node:path";

import {
  COPILOTCLI_PLUGIN_AGENTS_DIR_NAME,
  COPILOTCLI_PLUGIN_EXTENSION_DIR,
} from "../../constants/plugin-paths.js";
import { CopilotcliSubagent } from "./copilotcli-subagent.js";
import type { RulesyncSubagent } from "./rulesync-subagent.js";
import type { ToolSubagentSettablePaths } from "./tool-subagent.js";

/**
 * Custom agent inside a Copilot CLI Agent Plugins 1.0 bundle
 * (`<plugin>/com.github.copilot/agents/<name>.agent.md`). Copilot CLI reads
 * plugin agents with the same frontmatter as `.github/agents/`, so the
 * `copilotcli` section of a Rulesync subagent still applies. Inside a plugin
 * agent's `mcp-servers`, `${PLUGIN_ROOT}` expands to the plugin root.
 *
 * @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference
 */
export class CopilotcliPluginSubagent extends CopilotcliSubagent {
  static override isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean {
    return this.isTargetedByRulesyncSubagentDefault({
      rulesyncSubagent,
      toolTarget: "copilotcli-plugin",
    });
  }

  static override getSettablePaths(): ToolSubagentSettablePaths {
    return {
      relativeDirPath: join(COPILOTCLI_PLUGIN_EXTENSION_DIR, COPILOTCLI_PLUGIN_AGENTS_DIR_NAME),
    };
  }
}
