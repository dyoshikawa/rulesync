import { join } from "node:path";

/**
 * Kimchi (`getkimchi/kimchi`, Cast AI) configuration-layout conventions.
 *
 * Project files live in `.kimchi/` and are read only after the folder is
 * trusted. User files live in Kimchi's agent directory, `~/.config/kimchi/harness/`
 * on every platform, or the directory `KIMCHI_CODING_AGENT_DIR` names.
 *
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/docs/project-trust.md
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/src/agent-dir.ts
 */
export const KIMCHI_DIR = ".kimchi";
export const KIMCHI_GLOBAL_DIR = join(".config", "kimchi", "harness");

/** The environment variable that moves Kimchi's agent directory. */
export const KIMCHI_AGENT_DIR_ENV = "KIMCHI_CODING_AGENT_DIR";

/**
 * The marker Kimchi sets for its child processes when it derived
 * `KIMCHI_CODING_AGENT_DIR` from the home directory itself. The variable is an
 * override only when the two differ.
 */
export const KIMCHI_AGENT_DIR_DERIVED_ENV = "KIMCHI_CODING_AGENT_DIR_DERIVED";

// Rules: the first of `AGENTS.md` and `CLAUDE.md` in the working directory and
// each of its ancestors, plus the user file in the agent directory.
// https://github.com/getkimchi/kimchi/blob/v1.70.1/README.md#context-files
export const KIMCHI_RULE_FILE_NAME = "AGENTS.md";

// MCP servers: `mcpServers` in `mcp.json`, in both scopes.
// https://github.com/getkimchi/kimchi/blob/v1.70.1/docs/mcp-project-overrides.md
export const KIMCHI_MCP_FILE_NAME = "mcp.json";

// Subagents: `<name>.md` directly in `agents/`, in both scopes.
// https://github.com/getkimchi/kimchi/blob/v1.70.1/docs/agents.md
export const KIMCHI_AGENTS_DIR_NAME = "agents";

// Skills: `<name>/SKILL.md` directories. In a project, Kimchi also reads the
// cross-tool `.agents/skills/`, which is the project folder rulesync writes.
// https://docs.kimchi.dev/docs/coding-skills.md
export const KIMCHI_SKILLS_DIR_NAME = "skills";

// Permissions: `permissions.json`, in both scopes.
// https://github.com/getkimchi/kimchi/blob/v1.70.1/src/extensions/permissions/config.ts
export const KIMCHI_PERMISSIONS_FILE_NAME = "permissions.json";

// Hooks: `.kimchi/hooks.json`, project only.
// https://github.com/getkimchi/kimchi/blob/v1.70.1/src/extensions/kimchi-hooks/definition.ts
export const KIMCHI_HOOKS_FILE_NAME = "hooks.json";
