import { join } from "node:path";

/**
 * AiderDesk (`magiksoft/aider-desk`) configuration-layout conventions.
 *
 * AiderDesk keeps its project assets under `<project>/.aider-desk/` and its
 * user assets under `~/.aider-desk/`. Both trees share the same layout, so the
 * paths below are relative to the project root in project mode and to the
 * home directory in global mode.
 *
 * AiderDesk lets `AIDER_DESK_DIR` rename the directory and
 * `AIDER_DESK_HOME_DIR` move the user tree; rulesync assumes the defaults.
 *
 * @see https://github.com/magiksoft/aider-desk/blob/main/src/main/constants.ts
 */
export const AIDERDESK_DIR = ".aider-desk";

// Rules: every top-level `*.md` in `.aider-desk/rules/` (project) and
// `~/.aider-desk/rules/` (user) is added to the agent's context, alongside the
// project-root `AGENTS.md`. Subdirectories are not read.
// @see https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/configuration/project-specific-rules.md
// @see https://github.com/magiksoft/aider-desk/blob/main/src/main/task/task.ts
export const AIDERDESK_RULES_DIR_PATH = join(AIDERDESK_DIR, "rules");
// AiderDesk reads no global `AGENTS.md`, so the global root rule is written
// into `~/.aider-desk/rules/` under this name.
export const AIDERDESK_GLOBAL_ROOT_RULE_FILE_NAME = "AGENTS.md";

// MCP servers: `{ "mcpServers": { ... } }` in `.aider-desk/mcp-servers.json`
// (project) and `~/.aider-desk/mcp-servers.json` (user).
// @see https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/agent-mode/mcp-servers.md
export const AIDERDESK_MCP_FILE_NAME = "mcp-servers.json";

// Custom commands: Markdown files with YAML frontmatter under
// `.aider-desk/commands/` (project) and `~/.aider-desk/commands/` (user),
// read recursively.
// @see https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/core/commands.md
export const AIDERDESK_COMMANDS_DIR_PATH = join(AIDERDESK_DIR, "commands");

// Skills: Agent Skills directories (`<name>/SKILL.md`) under
// `.aider-desk/skills/` (project) and `~/.aider-desk/skills/` (user).
// @see https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/agent-mode/skills.md
export const AIDERDESK_SKILLS_DIR_PATH = join(AIDERDESK_DIR, "skills");

// Agent profiles: one `<profile>/config.json` per profile under
// `.aider-desk/agents/` (project) and `~/.aider-desk/agents/` (user). A
// profile with `subagent.enabled: true` can be used as a subagent.
// @see https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/agent-mode/agent-profiles.md
// @see https://github.com/magiksoft/aider-desk/blob/main/resources/skills/create-agent/references/agent-profile-schema.md
export const AIDERDESK_AGENTS_DIR_PATH = join(AIDERDESK_DIR, "agents");
export const AIDERDESK_AGENT_CONFIG_FILE_NAME = "config.json";
