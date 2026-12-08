import { CLAUDECODE_PLUGIN_WORKFLOWS_DIR } from "../../constants/plugin-paths.js";
import { ClaudecodeWorkflow } from "./claudecode-workflow.js";
import type { ToolWorkflowSettablePaths } from "./tool-workflow.js";

/**
 * Workflows shipped in a Claude Code plugin: `workflows/<name>.js` at the
 * plugin root, the default directory Claude Code discovers without a manifest
 * entry. They run as `/<plugin>:<meta.name>`.
 * @see https://code.claude.com/docs/en/workflows#distribute-a-workflow-in-a-plugin
 */
export class ClaudecodePluginWorkflow extends ClaudecodeWorkflow {
  static override getSettablePaths(): ToolWorkflowSettablePaths {
    return { relativeDirPath: CLAUDECODE_PLUGIN_WORKFLOWS_DIR };
  }
}
