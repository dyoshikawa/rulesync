import { join } from "node:path";

/**
 * OpenHands configuration-layout conventions.
 *
 * The root rule and skills are not written here: OpenHands already reads the
 * shared `AGENTS.md` and `.agents/skills/` files the `agentsmd` and
 * `agentsskills` targets write.
 */
export const OPENHANDS_DIR = ".openhands";

// Hooks: `.openhands/hooks.json` in the conversation's working folder (the
// repository root), and the user-level `~/.openhands/hooks.json`
// (`$OH_PERSISTENCE_DIR/hooks.json`), which the SDK loader reads only when the
// project has no `.openhands/hooks.json`. OpenHands does not search parent
// folders.
// @see https://docs.openhands.dev/openhands/usage/customization/hooks
// @see https://github.com/OpenHands/software-agent-sdk/blob/v1.65.0/openhands-sdk/openhands/sdk/hooks/config.py
export const OPENHANDS_HOOKS_FILE_NAME = "hooks.json";

// MCP: `~/.openhands/mcp.json` (user scope only), an `mcpServers` object in the
// FastMCP configuration format.
// @see https://docs.openhands.dev/openhands/usage/cli/mcp-servers
export const OPENHANDS_MCP_FILE_NAME = "mcp.json";

// Rules: non-root rules are written as legacy OpenHands skill files (plain
// `<name>.md`, not `SKILL.md`) under `.openhands/skills/rules/`. A `paths:`
// list makes one a path-triggered rule; without it the file is always loaded.
// The dedicated `rules/` subdirectory keeps rulesync's `--delete` sweep away
// from hand-written skills in `.openhands/skills/` and from the `agentsskills`
// output in `.agents/skills/`. The SDK scans the skills directory recursively.
// @see https://docs.openhands.dev/overview/skills/path
// @see https://github.com/OpenHands/software-agent-sdk/blob/v1.65.0/openhands-sdk/openhands/sdk/skills/skill.py
export const OPENHANDS_RULES_DIR_PATH = join(OPENHANDS_DIR, "skills", "rules");

// Subagents: file-based agents in `.openhands/agents/*.md` (project) and
// `~/.openhands/agents/*.md` (user, `$OH_PERSISTENCE_DIR/agents`). OpenHands
// also reads `.agents/agents/`, but that directory is shared with the
// `agentsmd` and Antigravity subagent output, so rulesync uses the
// OpenHands-specific one.
// @see https://docs.openhands.dev/sdk/guides/agent-file-based
// @see https://github.com/OpenHands/software-agent-sdk/blob/v1.65.0/openhands-sdk/openhands/sdk/subagent/load.py
export const OPENHANDS_AGENTS_DIR_PATH = join(OPENHANDS_DIR, "agents");

/**
 * Environment variable that replaces OpenHands' `~/.openhands` user directory.
 * rulesync always writes the default location in global mode.
 */
export const OPENHANDS_PERSISTENCE_DIR_ENV = "OH_PERSISTENCE_DIR";
