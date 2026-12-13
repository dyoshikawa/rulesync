import { join } from "node:path";

/**
 * Claude Code configuration-layout conventions.
 *
 * Single source of truth for where Claude Code expects its files
 * (directories, file names, scope-specific paths). Every feature module
 * (rules, commands, skills, subagents, ignore, mcp, permissions, hooks)
 * and the gitignore entry registry import from here, so a change in the
 * Claude Code conventions is a change to this file only.
 */

/** Root directory for Claude Code configuration, relative to the scope root. */
export const CLAUDECODE_DIR = ".claude";

// Rules (memory) files. The root memory file lives at the project root
// (or under `.claude/` as an alternative root / in global scope).
export const CLAUDECODE_RULE_FILE_NAME = "CLAUDE.md";
export const CLAUDECODE_LOCAL_RULE_FILE_NAME = "CLAUDE.local.md";
/** Modular rules directory name under `.claude/` (current format). */
export const CLAUDECODE_RULES_DIR_NAME = "rules";
/** Memories directory name under `.claude/` (legacy format). */
export const CLAUDECODE_MEMORIES_DIR_NAME = "memories";
/**
 * Directory under `.claude/` where Claude Code keeps the memory of a subagent
 * declared with `memory: local`; documented as not checked into version control.
 * @see https://code.claude.com/docs/en/sub-agents#enable-persistent-memory
 */
export const CLAUDECODE_AGENT_MEMORY_LOCAL_DIR_NAME = "agent-memory-local";

/**
 * The default prompt of a bare `/loop`: plain Markdown, `.claude/loop.md`
 * (project, takes precedence) or `~/.claude/loop.md` (user). The same path
 * under the project and the home directory. Content beyond
 * {@link CLAUDECODE_LOOP_MAX_BYTES} bytes is truncated.
 * @see https://code.claude.com/docs/en/scheduled-tasks#customize-the-default-prompt-with-loop-md
 */
export const CLAUDECODE_LOOP_FILE_NAME = "loop.md";
export const CLAUDECODE_LOOP_MAX_BYTES = 25_000;
/**
 * Custom output styles, read from the direct `.md` children of
 * `.claude/output-styles/` (project) and `~/.claude/output-styles/` (user).
 * @see https://code.claude.com/docs/en/output-styles
 */
export const CLAUDECODE_OUTPUT_STYLES_DIR_PATH = join(CLAUDECODE_DIR, "output-styles");

// Feature directories under `.claude/`.
export const CLAUDECODE_COMMANDS_DIR_PATH = join(CLAUDECODE_DIR, "commands");
export const CLAUDECODE_AGENTS_DIR_PATH = join(CLAUDECODE_DIR, "agents");
export const CLAUDECODE_SKILLS_DIR_PATH = join(CLAUDECODE_DIR, "skills");
export const CLAUDECODE_SCHEDULED_TASKS_DIR_PATH = join(CLAUDECODE_DIR, "scheduled-tasks");
/**
 * Saved dynamic workflows (v2.1.154+): self-contained JavaScript files that run
 * as `/<meta.name>`. The same path under the project and the home directory.
 * @see https://code.claude.com/docs/en/workflows#save-the-workflow-for-reuse
 */
export const CLAUDECODE_WORKFLOWS_DIR_PATH = join(CLAUDECODE_DIR, "workflows");

/**
 * Review-only instructions at the repository root, read by the Code Review
 * service and by the local `/code-review` (v2.1.333+). The same file Kilo Code
 * Reviews reads; the checks adapters use it as `ROOT_REVIEW_MD_FILE_NAME`.
 * @see https://code.claude.com/docs/en/code-review-customize
 */
export const CLAUDECODE_REVIEW_FILE_NAME = "REVIEW.md";

// Settings files under `.claude/`, shared by the hooks, permissions and
// ignore (permissions deny list) features.
export const CLAUDECODE_SETTINGS_FILE_NAME = "settings.json";
export const CLAUDECODE_SETTINGS_LOCAL_FILE_NAME = "settings.local.json";
/**
 * The published JSON Schema for both settings files (SchemaStore). Written as
 * the `$schema` key of every settings file rulesync generates, when the file
 * does not already state one, so editors offer completion, hover
 * documentation and validation for the keys around the ones rulesync writes.
 */
export const CLAUDECODE_SETTINGS_SCHEMA_URL =
  "https://json.schemastore.org/claude-code-settings.json";

// MCP configuration files. Both live at the scope root, not under `.claude/`:
// `.mcp.json` at the project root, `.claude.json` at the home directory.
export const CLAUDECODE_MCP_FILE_NAME = ".mcp.json";
export const CLAUDECODE_GLOBAL_MCP_FILE_NAME = ".claude.json";
