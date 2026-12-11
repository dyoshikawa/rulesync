import { join } from "node:path";

// ZCode (Z.ai's Agentic Development Environment for the GLM family) keeps every
// workspace-scoped asset under a `.zcode/` directory at the project root, and
// the matching user-scoped assets under `~/.zcode/`.
// @see https://zcode.z.ai/en/docs
export const ZCODE_DIR = ".zcode";

// Project instructions. ZCode reads the cross-tool `AGENTS.md` standard: the
// workspace file at the project root and the user file at `~/.zcode/AGENTS.md`,
// appended in that order. It explicitly does not merge `AGENTS.md` across
// directory levels and does not scan child directories, so — unlike the
// AGENTS.md standard itself — there is no nested rules surface to emit.
// @see https://zcode.z.ai/en/docs/agents
export const ZCODE_RULE_FILE_NAME = "AGENTS.md";

// Custom slash commands: Markdown files under `<project>/.zcode/commands/`
// (workspace scope) and `~/.zcode/commands/` (user scope), invoked with `/`.
// Only the user path is spelled out in the docs, which put workspace-level
// commands "in the project directory"; the `.zcode/commands/` path is inferred
// from that sentence and from the `.zcode/` layout every other workspace asset
// uses.
// @see https://zcode.z.ai/en/docs/commands
export const ZCODE_COMMANDS_DIR_PATH = join(ZCODE_DIR, "commands");

// Skills: Anthropic-style directory-layout skills, each `<name>/SKILL.md`,
// invoked with `$`. The documented path is the user one,
// `~/.zcode/skills/<name>/SKILL.md`; the workspace scope the import dialog
// offers ("Global … or the current Project") is taken to mirror it under the
// project's own `.zcode/`, the same way commands do — inferred from that
// dialog, not documented.
// @see https://zcode.z.ai/en/docs/skill
export const ZCODE_SKILLS_DIR_PATH = join(ZCODE_DIR, "skills");

// MCP servers live under the `mcp.servers` key of ZCode's own JSON config:
// `<project>/.zcode/config.json` (workspace) and `~/.zcode/cli/config.json`
// (user). The legacy `.agents/mcp.json` fallback is read only while no MCP
// server is found in the `.zcode` file of the same scope, so rulesync writes
// the native location and leaves the fallback alone.
// @see https://zcode.z.ai/en/docs/mcp-services
export const ZCODE_CONFIG_FILE_NAME = "config.json";
export const ZCODE_GLOBAL_CONFIG_DIR_PATH = join(ZCODE_DIR, "cli");
export const ZCODE_MCP_CONFIG_KEY = "mcp";
export const ZCODE_MCP_SERVERS_KEY = "servers";

// Hooks live under the `hooks` key of ZCode's config.json (the same files as
// MCP servers: `<project>/.zcode/config.json` and `~/.zcode/cli/config.json`),
// with the event map nested one level further under `hooks.events`:
// `{ enabled?: boolean, timeoutMs?: number, events: { <Event>: [...] } }`.
// Workspace hooks run only after the user trusts them in ZCode (the v3.8.1
// changelog announces workspace-level hooks; the hooks docs page still says
// they are ignored, but the v3.14.3 runtime executes trusted ones).
// Configuration-file hooks are disabled by default and must state
// `enabled: true` to run. `enabled` and `timeoutMs` are user-tunable siblings
// of `events`, so rulesync replaces `events` and carries the siblings over.
// @see https://zcode.z.ai/en/docs
// @see https://zcode.z.ai/en/changelog
export const ZCODE_HOOKS_CONFIG_KEY = "hooks";
export const ZCODE_HOOKS_EVENTS_KEY = "events";

// Subagents: Markdown files with YAML frontmatter, one per subagent, named
// after the agent, under `<project>/.zcode/agents/` and `~/.zcode/agents/`.
// The docs describe only the user directory (the Settings UI manages
// user-level subagents), but the agent runtime also loads the project one —
// observed in the v3.14.3 runtime, not yet documented.
// @see https://zcode.z.ai/en/docs/subagents
export const ZCODE_AGENTS_DIR_PATH = join(ZCODE_DIR, "agents");

// Permissions live under the `permission` key of the same config.json files
// (`<project>/.zcode/config.json` and `~/.zcode/cli/config.json`):
// `{ mode?, allowedTools?, disallowedTools?, autoApproveHighRisk?,
// allowMediumRiskInAuto? }`. The docs do not name these keys; they come from
// the config-file schema and the `PermissionService` of the shipped runtime
// (`resources/glm/zcode.cjs`, unchanged from v3.14.3 to v4.2.0 apart from the
// `guarded` mode added in v3.15.1). A project file's `permission` block is
// merged over the user one without a workspace trust step.
// @see https://zcode.z.ai/en/docs/safety-confirm
export const ZCODE_PERMISSION_CONFIG_KEY = "permission";
export const ZCODE_ALLOWED_TOOLS_KEY = "allowedTools";
export const ZCODE_DISALLOWED_TOOLS_KEY = "disallowedTools";

// Saved dynamic workflows: one `<name>.dwf.ts` script each, under
// `<project>/.zcode/workflows/` and `~/.zcode/workflows/`. The script format is
// the one Claude Code uses (`export const meta = {...}` followed by a body that
// calls `agent()` / `parallel()` / `pipeline()` / `phase()`). A project
// workflow wins over a global one of the same name.
// @see https://zcode.z.ai/en/docs/workflow
export const ZCODE_WORKFLOWS_DIR_PATH = join(ZCODE_DIR, "workflows");
export const ZCODE_WORKFLOW_FILE_EXTENSION = ".dwf.ts";
// A saved workflow file starts with a YAML metadata block wrapped in these
// markers (`description`, optional `whenToUse` and `args`), then the script.
// Observed in the v4.2.0 runtime (`resources/glm/zcode.cjs`,
// `serializeSavedWorkflow` / `parseSavedWorkflow`).
export const ZCODE_WORKFLOW_METADATA_BLOCK_START = "/* zcode-workflow";
export const ZCODE_WORKFLOW_METADATA_BLOCK_END = "*/";
