import type { Config } from "../config/config.js";
import { warnIfCopilotcliMcpShadowed } from "../features/mcp/copilotcli-mcp.js";
import type { Logger } from "../utils/logger.js";
import type { FeatureGenerateResult } from "../utils/result.js";

/**
 * Copilot CLI ignores a project's `.github/mcp.json` when a `.mcp.json` sits
 * next to it, so warn when that `.mcp.json` hides servers the project's
 * `.github/mcp.json` holds.
 *
 * `generate` calls this once, after every target has written and every sweep
 * has run, so a `.mcp.json` another target of the run rewrites (such as
 * `claudecode`) or a sweep removes is seen in its final state, whatever the
 * target order. It is skipped when the comparison would not reflect the run:
 * in global mode (only the project file has a `.mcp.json` sibling), in a
 * preview (`--dry-run` / `--check` write nothing), when `copilotcli` does not
 * generate `mcp`, and when the MCP sources failed to load (nothing was
 * written, so `.github/mcp.json` is from an earlier run).
 */
export async function warnCopilotcliMcpShadowing({
  config,
  logger,
  mcpResult,
}: {
  config: Config;
  logger: Logger;
  mcpResult: FeatureGenerateResult | undefined;
}): Promise<void> {
  if (config.getGlobal() || config.isPreviewMode()) {
    return;
  }
  if (mcpResult?.sourceLoadFailed === true) {
    return;
  }
  if (!config.getTargets().includes("copilotcli")) {
    return;
  }
  if (!config.getFeatures("copilotcli").includes("mcp")) {
    return;
  }
  // Project mode only, where a tool's output root is the configured root as is.
  for (const outputRoot of new Set(config.getOutputRoots("copilotcli"))) {
    await warnIfCopilotcliMcpShadowed({ outputRoot, logger });
  }
}
