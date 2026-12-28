import { DSH_HOME_ENV } from "../constants/dsh-paths.js";
import { FREEHAND_HOME_ENV } from "../constants/freehand-paths.js";
import { KIMCHI_AGENT_DIR_ENV } from "../constants/kimchi-paths.js";
import type { Feature } from "../types/features.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { CLAUDE_CONFIG_DIR_ENV, getClaudecodeConfigDir } from "./claudecode-config-dir.js";
import { CODEX_HOME_ENV, followsCodexHome, getCodexHome } from "./codex-home.js";
import { getDeepagentsHome } from "./deepagents.js";
import { getDshHome } from "./dsh.js";
import { formatError } from "./error.js";
import { validateOutputRoot } from "./file.js";
import { getFreehandHome } from "./freehand.js";
import { resolveHermesagentOutputRoot } from "./hermesagent.js";
import { getKimchiAgentDir } from "./kimchi.js";
import { getKimiCodeHome } from "./kimi-code.js";
import { getKiroCliHome, KIRO_HOME_ENV } from "./kiro.js";
import { getOmpAgentDir, OMP_AGENT_DIR_ENV_VARS } from "./omp.js";

/** The environment variable each tool reads for its profile root. */
const TOOL_HOME_ENV_VARS: Partial<Record<ToolTarget, string>> = {
  claudecode: CLAUDE_CONFIG_DIR_ENV,
  "claudecode-legacy": CLAUDE_CONFIG_DIR_ENV,
  codexcli: CODEX_HOME_ENV,
  deepagents: "DEEPAGENTS_HOME",
  dsh: DSH_HOME_ENV,
  freehand: FREEHAND_HOME_ENV,
  hermesagent: "HERMES_HOME",
  kimchi: KIMCHI_AGENT_DIR_ENV,
  "kimi-code": "KIMI_CODE_HOME",
  "kiro-cli": KIRO_HOME_ENV,
  omp: OMP_AGENT_DIR_ENV_VARS.join(" / "),
};

/** The home each tool's override names, or `undefined` when it is unset. */
const TOOL_HOME_RESOLVERS: Partial<Record<ToolTarget, () => string | undefined>> = {
  claudecode: getClaudecodeConfigDir,
  "claudecode-legacy": getClaudecodeConfigDir,
  codexcli: getCodexHome,
  deepagents: getDeepagentsHome,
  dsh: getDshHome,
  freehand: getFreehandHome,
  kimchi: getKimchiAgentDir,
  "kimi-code": getKimiCodeHome,
  "kiro-cli": getKiroCliHome,
  omp: getOmpAgentDir,
};

/**
 * Substitute a tool's home override (`DEEPAGENTS_HOME`, `DSH_HOME`, `FREEHAND_HOME`, `HERMES_HOME`,
 * `KIMI_CODE_HOME`, Kimchi's `KIMCHI_CODING_AGENT_DIR`, oh-my-pi's agent directory from `OMP_PROFILE` /
 * `PI_PROFILE` / `PI_CODING_AGENT_DIR` / `PI_CONFIG_DIR`, the Kiro CLI's
 * `KIRO_HOME`, Claude Code's `CLAUDE_CONFIG_DIR`, Codex CLI's `CODEX_HOME`) for
 * the output root in global scope.
 *
 * `feature` matters for Codex CLI alone: its skills, and the commands emitted
 * as skills, stay in `~/.agents/skills/`, which does not follow `CODEX_HOME`.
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
  feature,
  global,
}: {
  outputRoot: string;
  toolTarget: ToolTarget;
  feature: Feature;
  global: boolean;
}): string {
  if (!global) return outputRoot;
  if (toolTarget === "codexcli" && !followsCodexHome(feature)) return outputRoot;
  const resolved =
    toolTarget === "hermesagent"
      ? resolveHermesagentOutputRoot({ outputRoot, global })
      : (TOOL_HOME_RESOLVERS[toolTarget]?.() ?? outputRoot);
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
