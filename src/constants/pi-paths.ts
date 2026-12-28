import { join } from "node:path";

export const PI_DIR = ".pi";
const PI_AGENT_DIR = join(PI_DIR, "agent");
export const PI_AGENT_EXTENSIONS_DIR_PATH = join(PI_AGENT_DIR, "extensions");
export const PI_EXTENSIONS_DIR_PATH = join(PI_DIR, "extensions");
export const PI_RULE_FILE_NAME = "AGENTS.md";
// Pi's context-file discovery tries `AGENTS.override.md` first in every
// directory it scans, so it wins over a sibling `AGENTS.md` or `CLAUDE.md`
// deterministically (`loadContextFileFromDir` in
// `packages/coding-agent/src/core/resource-loader.ts`).
export const PI_RULE_OVERRIDE_FILE_NAME = "AGENTS.override.md";
export const PI_APPEND_SYSTEM_FILE_NAME = "APPEND_SYSTEM.md";
export const PI_HOOKS_FILE_NAME = "rulesync-hooks.ts";
export const PI_PERMISSIONS_EXTENSION_FILE_NAME = "rulesync-permissions.ts";
// Pi's settings file: `.pi/settings.json` (project) and
// `~/.pi/agent/settings.json` (global). It is hand-edited and holds many
// unrelated keys (`theme`, `defaultModel`, `packages`, `sessionDir`, ...), so
// every write goes through the shared-config gateway.
// https://pi.dev/docs/latest/settings
export const PI_SETTINGS_FILE_NAME = "settings.json";
export const PI_AGENT_DIR_PATH = PI_AGENT_DIR;
// Pi's built-in MCP config: `.pi/mcp.json` (project, read only once the
// project is trusted) and `~/.pi/agent/mcp.json` (global).
// https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md
export const PI_MCP_FILE_NAME = "mcp.json";
// Pi's custom providers and models: `~/.pi/agent/models.json`. Pi reads it
// from the agent directory only; there is no project-level models file.
// https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md
export const PI_MODELS_FILE_NAME = "models.json";
export const PI_MODELS_SCHEMA_URL = "https://pi.dev/schemas/models.schema.json";

/**
 * Directory layout shared by Pi and its forks (oh-my-pi reads the same
 * skill and command formats from `.omp/`, Gajae-Code from `.gjc/`), so their
 * skill and command classes subclass the Pi ones and override only this
 * layout.
 */
export type PiLayout = {
  /** The rulesync tool target (also the tool-scoped key in rulesync files). */
  toolTarget: "pi" | "omp" | "gajaecode";
  /** Project config directory (`.pi`). */
  dir: string;
  /** Global config directory, relative to the home directory (`.pi/agent`). */
  globalDir: string;
  /** Name of the Markdown command directory under both config directories. */
  commandsDirName: string;
};

export const PI_LAYOUT: PiLayout = {
  toolTarget: "pi",
  dir: PI_DIR,
  globalDir: PI_AGENT_DIR,
  commandsDirName: "prompts",
};
