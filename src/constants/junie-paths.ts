import { join } from "node:path";

export const JUNIE_DIR = ".junie";
export const JUNIE_COMMANDS_DIR_PATH = join(JUNIE_DIR, "commands");
export const JUNIE_SKILLS_DIR_PATH = join(JUNIE_DIR, "skills");
export const JUNIE_AGENTS_DIR_PATH = join(JUNIE_DIR, "agents");
// Junie also discovers subagents from the cross-tool `.agents/` directory
// (project `.agents/` and user `~/.agents/`) in addition to `.junie/agents/`.
// This is an import-only discovery root; generation still targets
// `.junie/agents/`.
// @see https://junie.jetbrains.com/docs/junie-cli-subagents.html
export const JUNIE_ALT_AGENTS_DIR_PATH = ".agents";
// Junie's fallback when a command's or subagent's frontmatter has no
// `description`: the first non-heading paragraph of the body, truncated to
// this many characters.
// @see https://junie.jetbrains.com/docs/custom-slash-commands.html
// @see https://junie.jetbrains.com/docs/junie-cli-subagents.html
export const JUNIE_DERIVED_DESCRIPTION_MAX_LENGTH = 1024;
export const JUNIE_MCP_DIR_PATH = join(JUNIE_DIR, "mcp");
export const JUNIE_MCP_FILE_NAME = "mcp.json";
// Junie CLI's `config.json` (project `.junie/config.json`, user
// `~/.junie/config.json`): hooks live here, and so does the default `model`.
export const JUNIE_CONFIG_FILE_NAME = "config.json";
export const JUNIE_HOOKS_FILE_NAME = JUNIE_CONFIG_FILE_NAME;
// Custom model profiles, one JSON file per profile; the file name (without
// `.json`) is the profile ID.
// @see https://junie.jetbrains.com/docs/custom-llm-models.html
export const JUNIE_MODELS_DIR_PATH = join(JUNIE_DIR, "models");
export const JUNIE_PERMISSIONS_FILE_NAME = "allowlist.json";
export const JUNIE_IGNORE_FILE_NAME = ".aiignore";
export const JUNIE_RULE_FILE_NAME = "AGENTS.md";
export const JUNIE_LEGACY_RULE_FILE_NAME = "guidelines.md";
// Junie combines a project-root `AGENTS.md` with `.junie/playbook.md` and every
// `.junie/rules/*.md`, but only while `.junie/AGENTS.md` — the file rulesync
// generates — is absent. Both are therefore import-only read roots.
// @see https://junie.jetbrains.com/docs/guidelines-and-memory.html
export const JUNIE_RULES_DIR_NAME = "rules";
export const JUNIE_PLAYBOOK_FILE_NAME = "playbook.md";
