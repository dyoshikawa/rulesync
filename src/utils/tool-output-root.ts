import { FREEHAND_HOME_ENV } from "../constants/freehand-paths.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { CLAUDE_CONFIG_DIR_ENV, getClaudecodeConfigDir } from "./claudecode-config-dir.js";
import { getDeepagentsHome } from "./deepagents.js";
import { formatError } from "./error.js";
import { validateOutputRoot } from "./file.js";
import { getFreehandHome } from "./freehand.js";
import { resolveHermesagentOutputRoot } from "./hermesagent.js";
import { getKimiCodeHome } from "./kimi-code.js";
import { getKiroCliHome, KIRO_HOME_ENV } from "./kiro.js";
import { getOmpAgentDir, OMP_AGENT_DIR_ENV_VARS } from "./omp.js";

/** The environment variable each tool reads for its profile root. */
const TOOL_HOME_ENV_VARS: Partial<Record<ToolTarget, string>> = {
  claudecode: CLAUDE_CONFIG_DIR_ENV,
  "claudecode-legacy": CLAUDE_CONFIG_DIR_ENV,
  deepagents: "DEEPAGENTS_HOME",
  freehand: FREEHAND_HOME_ENV,
  hermesagent: "HERMES_HOME",
  "kimi-code": "KIMI_CODE_HOME",
  "kiro-cli": KIRO_HOME_ENV,
  omp: OMP_AGENT_DIR_ENV_VARS.join(" / "),
};

/**
 * Substitute a tool's home override (`DEEPAGENTS_HOME`, `FREEHAND_HOME`, `HERMES_HOME`,
 * `KIMI_CODE_HOME`, oh-my-pi's agent directory from `OMP_PROFILE` /
 * `PI_PROFILE` / `PI_CODING_AGENT_DIR` / `PI_CONFIG_DIR`, the Kiro CLI's
 * `KIRO_HOME`, Claude Code's `CLAUDE_CONFIG_DIR`) for the output root in
 * global scope.
 *
 * The override wins over `--output-roots`: it names where the tool itself reads
 * its profile, so writing anywhere else would produce files the tool ignores.
 *
 * A substituted value goes through the same `validateOutputRoot` the CLI and
 * config paths use, so an override of `/` or an unnormalized path is rejected
 * instead of silently becoming the output root. The rejection is re-thrown
 * naming the variable, since the user never passed an `--output-roots` flag.
 */
export function resolveToolOutputRoot({
  outputRoot,
  toolTarget,
  global,
}: {
  outputRoot: string;
  toolTarget: ToolTarget;
  global: boolean;
}): string {
  if (!global) return outputRoot;
  const resolved =
    toolTarget === "hermesagent"
      ? resolveHermesagentOutputRoot({ outputRoot, global })
      : toolTarget === "kimi-code"
        ? (getKimiCodeHome() ?? outputRoot)
        : toolTarget === "deepagents"
          ? (getDeepagentsHome() ?? outputRoot)
          : toolTarget === "freehand"
            ? (getFreehandHome() ?? outputRoot)
            : toolTarget === "omp"
              ? (getOmpAgentDir() ?? outputRoot)
              : toolTarget === "kiro-cli"
                ? (getKiroCliHome() ?? outputRoot)
                : toolTarget === "claudecode" || toolTarget === "claudecode-legacy"
                  ? (getClaudecodeConfigDir() ?? outputRoot)
                  : outputRoot;
  if (resolved === outputRoot) return resolved;

  try {
    validateOutputRoot(resolved);
  } catch (error) {
    throw new Error(
      `${TOOL_HOME_ENV_VARS[toolTarget] ?? "The tool home override"} is not a usable output root: ${formatError(error)}`,
      { cause: error },
    );
  }
  return resolved;
}
