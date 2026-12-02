import { join } from "node:path";

/**
 * Maki (`tontinton/maki`) configuration-layout conventions.
 *
 * Maki keeps its project assets under a `.maki/` directory in the active Git
 * checkout (or the working directory outside Git) and, since v0.7.1, its user
 * assets under `~/.config/maki/` (`%APPDATA%\maki\` on Windows).
 *
 * The project `mcp.toml` and `permissions.toml` take effect only after the
 * folder is trusted; instruction files, commands and skills are not gated.
 *
 * @see https://maki.sh/docs/configuration/
 * @see https://maki.sh/docs/folder-trust/
 */
export const MAKI_DIR = ".maki";

const MAKI_NAMESPACE = "maki";

/**
 * Maki's user config directory, relative to the home directory (the processor
 * resolves the home directory through `outputRoot`).
 *
 * - Windows: `%APPDATA%\maki` (`~/AppData/Roaming/maki`)
 * - Linux, macOS and others: `~/.config/maki`
 *
 * Rulesync does not follow `$XDG_CONFIG_HOME` here; it assumes the default
 * location.
 */
export function makiGlobalConfigDir(): string {
  return process.platform === "win32"
    ? join("AppData", "Roaming", MAKI_NAMESPACE)
    : join(".config", MAKI_NAMESPACE);
}

// Rules. In a project, Maki loads the first of `AGENTS.md`, `CLAUDE.md`, ...
// per directory (the shared project-root `AGENTS.md`); the user file is
// `~/.config/maki/AGENTS.md`.
// @see https://maki.sh/docs/context/
export const MAKI_RULE_FILE_NAME = "AGENTS.md";

// Commands: Markdown files under `.maki/commands/` (project) and
// `~/.config/maki/commands/` (user).
// @see https://maki.sh/docs/commands/
export const MAKI_COMMANDS_DIR_NAME = "commands";

// Skills: `<name>/SKILL.md` directories under `.maki/skills/` (project) and
// `~/.config/maki/skills/` (user).
// @see https://maki.sh/docs/skills/
export const MAKI_SKILLS_DIR_NAME = "skills";

// MCP servers: `[mcp.<name>]` tables of `.maki/mcp.toml` (project) and
// `~/.config/maki/mcp.toml` (user).
// @see https://maki.sh/docs/mcp/
export const MAKI_MCP_FILE_NAME = "mcp.toml";
export const MAKI_MCP_KEY = "mcp";

// Permissions: `.maki/permissions.toml` (project) and
// `~/.config/maki/permissions.toml` (user).
// @see https://maki.sh/docs/permissions/
export const MAKI_PERMISSIONS_FILE_NAME = "permissions.toml";

/** The directory holding Maki's files in the given scope. */
export function makiConfigDir({ global = false }: { global?: boolean } = {}): string {
  return global ? makiGlobalConfigDir() : MAKI_DIR;
}
