import { join } from "node:path";

/**
 * fx (`vercel-labs/fx`) configuration-layout conventions.
 *
 * fx keeps its user assets under `~/.fx/` (or `$FX_HOME`) and a few project
 * assets under `<workspace>/.fx/`. Project rules, MCP servers and skills use
 * files other targets already write (`AGENTS.md`, `.mcp.json`,
 * `.agents/skills/`), so only hooks and subagents have an fx project file. The
 * user tree shares the `.fx/` layout, so the paths below are relative to the
 * project root in project mode and to the home directory in global mode.
 *
 * Rulesync does not follow `$FX_HOME`; it assumes the default `~/.fx`.
 *
 * @see https://fx.sh/docs/configure-fx/configuration.md
 */
export const FX_DIR = ".fx";

// Rules: the user instructions file `~/.fx/AGENTS.md`. In a project fx reads
// the shared `AGENTS.md` files the agentsmd target writes.
// @see https://fx.sh/docs/configure-fx/project-instructions.md
export const FX_RULE_FILE_NAME = "AGENTS.md";

// MCP servers: `{ "mcpServers": { ... } }` in `~/.fx/mcp.json`. In a project
// fx reads the shared `.mcp.json`.
// @see https://fx.sh/docs/capabilities/mcp.md
export const FX_MCP_FILE_NAME = "mcp.json";

// Skills: `<name>/SKILL.md` directories under `~/.fx/skills/`. In a project
// fx also reads `.agents/skills/` and `.claude/skills/`.
// @see https://fx.sh/docs/capabilities/skills.md
export const FX_SKILLS_DIR_PATH = join(FX_DIR, "skills");

// Hooks: Claude Code's `hooks` shape in `.fx/hooks.json` (project, run only in
// a trusted folder) and `~/.fx/hooks.json` (user).
// @see https://github.com/vercel-labs/fx/blob/v0.0.20/src/core/hooks_host/loader.zig
export const FX_HOOKS_FILE_NAME = "hooks.json";

// Permissions: the global `permission` object of the user settings file
// `~/.fx/settings.json`. A project `.fx.json` cannot define permission rules,
// so the file is user-only for this feature.
// @see https://fx.sh/docs/configure-fx/permissions
export const FX_SETTINGS_FILE_NAME = "settings.json";

// Subagents: agent profiles `.fx/agents/<name>/profile.json` plus an optional
// `prompt.md` (project) and the same under `~/.fx/agents/` (user).
// @see https://fx.sh/docs/configure-fx/agent-profiles.md
export const FX_AGENTS_DIR_PATH = join(FX_DIR, "agents");
export const FX_AGENT_PROFILE_FILE_NAME = "profile.json";
export const FX_AGENT_PROMPT_FILE_NAME = "prompt.md";
