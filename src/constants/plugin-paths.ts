export const CLAUDECODE_PLUGIN_COMMANDS_DIR = "commands";
export const CLAUDECODE_PLUGIN_AGENTS_DIR = "agents";
export const CLAUDECODE_PLUGIN_SKILLS_DIR = "skills";
export const CLAUDECODE_PLUGIN_HOOKS_DIR = "hooks";
export const CLAUDECODE_PLUGIN_HOOKS_FILE_NAME = "hooks.json";
// Plugin workflows run as `/<plugin>:<meta.name>`.
// @see https://code.claude.com/docs/en/workflows#distribute-a-workflow-in-a-plugin
export const CLAUDECODE_PLUGIN_WORKFLOWS_DIR = "workflows";

export const ANTIGRAVITY_PLUGIN_RULES_DIR = "rules";
export const ANTIGRAVITY_PLUGIN_SKILLS_DIR = "skills";
// Plugin bundles may ship custom agents in `<plugin>/agents/`.
// @see https://antigravity.google/docs/cli/plugins
export const ANTIGRAVITY_PLUGIN_AGENTS_DIR = "agents";
export const ANTIGRAVITY_PLUGIN_MCP_FILE_NAME = "mcp_config.json";
export const ANTIGRAVITY_PLUGIN_HOOKS_FILE_NAME = "hooks.json";
// The manifest that marks a directory as an Antigravity plugin.
// @see https://antigravity.google/docs/plugins
export const ANTIGRAVITY_PLUGIN_MANIFEST_FILE_NAME = "plugin.json";
// Folders the Antigravity CLI (1.3.2+) also accepts as the manifest's home,
// as `<folder>/plugin.json` under the plugin root.
// @see https://github.com/google-antigravity/antigravity-cli/releases/tag/1.3.2
export const ANTIGRAVITY_PLUGIN_MANIFEST_FOLDERS = [
  ".antigravity-plugin",
  ".gemini-plugin",
] as const;

// Auggie plugin components live directly under the plugin root, in the same
// layout as a Claude Code plugin plus a `rules/` directory.
// @see https://docs.augmentcode.com/cli/plugins
export const AUGMENTCODE_PLUGIN_RULES_DIR = "rules";
export const AUGMENTCODE_PLUGIN_COMMANDS_DIR = "commands";
export const AUGMENTCODE_PLUGIN_AGENTS_DIR = "agents";
export const AUGMENTCODE_PLUGIN_SKILLS_DIR = "skills";
export const AUGMENTCODE_PLUGIN_HOOKS_DIR = "hooks";
export const AUGMENTCODE_PLUGIN_HOOKS_FILE_NAME = "hooks.json";

// ZCode plugin components live directly under the plugin root, in the Claude
// Code plugin layout; the manifest is `.zcode-plugin/plugin.json`.
// @see https://zcode.z.ai/en/docs/plugin
export const ZCODE_PLUGIN_COMMANDS_DIR = "commands";
export const ZCODE_PLUGIN_AGENTS_DIR = "agents";
export const ZCODE_PLUGIN_SKILLS_DIR = "skills";
export const ZCODE_PLUGIN_HOOKS_DIR = "hooks";
export const ZCODE_PLUGIN_HOOKS_FILE_NAME = "hooks.json";
export const ZCODE_PLUGIN_MCP_FILE_NAME = ".mcp.json";

// Vibe plugins follow Agent Plugins 1.0: `plugin.json`, `mcp.json` and
// `skills/` at the plugin root, and Vibe-specific components under the
// `ai.mistral.vibe/` extension directory.
// @see https://github.com/mistralai/mistral-vibe/blob/v2.25.8/vibe/core/plugins/_native.py
export const VIBE_PLUGIN_SKILLS_DIR = "skills";
export const VIBE_PLUGIN_MCP_FILE_NAME = "mcp.json";
export const VIBE_PLUGIN_EXTENSION_DIR = "ai.mistral.vibe";
export const VIBE_PLUGIN_AGENTS_DIR_NAME = "agents";
export const VIBE_PLUGIN_HOOKS_FILE_NAME = "hooks.toml";

// Devin plugin components live directly under the plugin root: an always-on
// `AGENTS.md`, triggered `rules/`, `agents/<name>/AGENT.md` subagents, a root
// `hooks.json`, `.mcp.json` and `skills/`. The manifest is
// `.devin-plugin/plugin.json`.
// @see https://docs.devin.ai/cli/extensibility/plugins/overview
export const DEVIN_PLUGIN_RULES_DIR = "rules";
export const DEVIN_PLUGIN_AGENTS_DIR = "agents";
export const DEVIN_PLUGIN_SKILLS_DIR = "skills";
export const DEVIN_PLUGIN_HOOKS_FILE_NAME = "hooks.json";
export const DEVIN_PLUGIN_MCP_FILE_NAME = ".mcp.json";
// Hook files Devin also loads, next to the root `hooks.json` rulesync writes:
// `hooks/hooks.json`, and the ones the manifest's `hooks` field names.
export const DEVIN_PLUGIN_MANIFEST_DIR = ".devin-plugin";
export const DEVIN_PLUGIN_MANIFEST_FILE_NAME = "plugin.json";
export const DEVIN_PLUGIN_EXTRA_HOOKS_FILE_PATH = "hooks/hooks.json";

// Kimi Code plugin components live directly under the plugin root. Only
// `agents/` is auto-discovered; `skills`, `commands` and `systemPromptPath` must
// be declared in the `kimi.plugin.json` manifest, which also carries the inline
// `mcpServers` and `hooks` (the only keys of it rulesync writes).
// @see https://github.com/MoonshotAI/kimi-code/blob/%40moonshot-ai/kimi-code%402.1.1/docs/en/customization/plugins.md
export const KIMI_CODE_PLUGIN_SYSTEM_PROMPT_FILE_NAME = "SYSTEM.md";
// Kimi ignores a `systemPromptPath` file larger than this (in UTF-8 bytes) and
// reports it only in the plugin diagnostics.
// @see https://github.com/MoonshotAI/kimi-code/blob/%40moonshot-ai/kimi-code%402.1.1/packages/agent-core-v2/src/app/plugin/manifest.ts
export const KIMI_CODE_PLUGIN_SYSTEM_PROMPT_MAX_BYTES = 32 * 1024;
export const KIMI_CODE_PLUGIN_COMMANDS_DIR = "commands";
export const KIMI_CODE_PLUGIN_AGENTS_DIR = "agents";
export const KIMI_CODE_PLUGIN_SKILLS_DIR = "skills";
// The manifest, at either location Kimi reads; `kimi.plugin.json` wins when
// both exist.
export const KIMI_CODE_PLUGIN_MANIFEST_FILE_NAME = "kimi.plugin.json";
export const KIMI_CODE_PLUGIN_ALT_MANIFEST_DIR = ".kimi-plugin";
export const KIMI_CODE_PLUGIN_ALT_MANIFEST_FILE_NAME = "plugin.json";

// Copilot CLI plugins in the Agent Plugins 1.0 layout: `plugin.json` (with the
// Agent Plugins `$schema`), `mcp.json` and `skills/` at the plugin root, and
// Copilot-specific components under the `com.github.copilot/` extension
// directory.
// @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference
export const COPILOTCLI_PLUGIN_SKILLS_DIR = "skills";
export const COPILOTCLI_PLUGIN_MCP_FILE_NAME = "mcp.json";
export const COPILOTCLI_PLUGIN_EXTENSION_DIR = "com.github.copilot";
export const COPILOTCLI_PLUGIN_AGENTS_DIR_NAME = "agents";
export const COPILOTCLI_PLUGIN_COMMANDS_DIR_NAME = "commands";
export const COPILOTCLI_PLUGIN_HOOKS_DIR_NAME = "hooks";
export const COPILOTCLI_PLUGIN_HOOKS_FILE_NAME = "hooks.json";

// GitLab Duo CLI plugin components live directly under the plugin root: skills
// in `skills/<name>/SKILL.md`, custom slash commands in `commands/*.md` and MCP
// servers in an Agent Plugins `mcp.json`. The `plugin.json` manifest is
// optional (`name` is its only required field).
// @see https://docs.gitlab.com/user/gitlab_duo_cli/customize/#create-a-plugin
export const GITLABDUO_PLUGIN_SKILLS_DIR = "skills";
export const GITLABDUO_PLUGIN_COMMANDS_DIR = "commands";
export const GITLABDUO_PLUGIN_MCP_FILE_NAME = "mcp.json";

// Command Code plugins in the Agent Plugins 1.0 layout: `plugin.json` (with
// the Agent Plugins `$schema`), `mcp.json` and `skills/` at the plugin root.
// Command Code documents no other plugin components.
// @see https://commandcode.ai/docs/plugins
export const COMMANDCODE_PLUGIN_SKILLS_DIR = "skills";
export const COMMANDCODE_PLUGIN_MCP_FILE_NAME = "mcp.json";

// Codex plugins in the Agent Plugins 1.0 layout: `plugin.json` (with the Agent
// Plugins `$schema`), `mcp.json` and `skills/` at the plugin root. Codex reads
// hooks from a root manifest only when its `extensions["com.openai"].hooks`
// names them, so the hooks file path is also written into a new manifest.
// @see https://developers.openai.com/plugins/build/plugins
// @see https://github.com/openai/codex/blob/640a5d9e2442628656617620ff45059c2c2aacc2/codex-rs/plugin-materialization/src/agent_plugin_manifest.rs
export const CODEXCLI_PLUGIN_SKILLS_DIR = "skills";
export const CODEXCLI_PLUGIN_MCP_FILE_NAME = "mcp.json";
export const CODEXCLI_PLUGIN_HOOKS_DIR = "hooks";
export const CODEXCLI_PLUGIN_HOOKS_FILE_NAME = "hooks.json";
// The `extensions` namespace Codex reads from an Agent Plugins manifest.
export const CODEXCLI_PLUGIN_EXTENSION_NAMESPACE = "com.openai";
