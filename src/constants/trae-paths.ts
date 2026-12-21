import { join } from "node:path";

/**
 * Trae (ByteDance's AI IDE, "TraeCode" in its current docs) keeps project
 * configuration under `.trae/` and user configuration under `~/.trae/`.
 *
 * @see https://docs.trae.ai/ide/rules?_lang=en
 * @see https://docs.trae.ai/ide/skills?_lang=en
 * @see https://docs.trae.ai/ide/add-mcp-servers?_lang=en
 * @see https://docs.trae.ai/ide/slash-commands?_lang=en
 * @see https://docs.trae.ai/ide/ignore-files?_lang=en
 * @see https://docs.trae.ai/ide/permission-and-approval?_lang=en
 * @see https://docs.trae.ai/ide/hook-configuration-reference?_lang=en
 * @see https://docs.trae.ai/ide/subagents?_lang=en
 */
export const TRAE_DIR = ".trae";

/**
 * Global rules: Markdown files under `~/.trae/user_rules/` (read recursively, up to
 * three nested directory levels), with the same frontmatter as project rules. The
 * docs give only the path; the directory layout comes from Trae's own rule loader
 * (`MultiRuleService` in the shipped workbench bundle), which also still reads a
 * legacy single `~/.trae/user_rules.md` file.
 */
export const TRAE_USER_RULES_DIR_PATH = join(TRAE_DIR, "user_rules");

/**
 * TRAE CN (the mainland China build) keeps project configuration under the same
 * `.trae/` directory, but its user data folder (`dataFolderName`) is `~/.trae-cn/`,
 * so global rules go to `~/.trae-cn/user_rules/`.
 *
 * @see https://docs.trae.cn/ide_rules
 */
export const TRAECN_DIR = ".trae-cn";
export const TRAECN_USER_RULES_DIR_PATH = join(TRAECN_DIR, "user_rules");

/** Project MCP servers (`mcpServers` object), project scope only. */
export const TRAE_MCP_FILE_NAME = "mcp.json";

/** Hooks: `.trae/hooks.json` (project) and `~/.trae/hooks.json` (global). */
export const TRAE_HOOKS_FILE_NAME = "hooks.json";

/** Skills: `.trae/skills/<name>/SKILL.md` (project) and `~/.trae/skills/` (global). */
export const TRAE_SKILLS_DIR_PATH = join(TRAE_DIR, "skills");

/**
 * Custom commands: Markdown files under `.trae/commands/` (project, up to three nested
 * directory levels) and `~/.trae/commands/` (global).
 */
export const TRAE_COMMANDS_DIR_PATH = join(TRAE_DIR, "commands");

/**
 * Subagents: `.trae/agents/<name>.md`, project scope only. Trae reads the directory
 * only while Settings > Beta > Subagents > "Enable Subagents Directory" is on, and
 * documents the user directory only as `~/.trae-cn/agents/` (the CN build).
 */
export const TRAE_AGENTS_DIR_PATH = join(TRAE_DIR, "agents");

/** Indexing ignore list (gitignore syntax), `.trae/.ignore`, project scope only. */
export const TRAE_IGNORE_FILE_NAME = ".ignore";

/**
 * Global permission policy: `~/.trae/permission/global.json`, user scope only. It
 * also holds the custom permission mode (`customProfiles`), so it is edited in
 * place rather than owned outright.
 */
export const TRAE_PERMISSION_DIR_PATH = join(TRAE_DIR, "permission");
export const TRAE_PERMISSION_FILE_NAME = "global.json";
