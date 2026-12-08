import { posix } from "node:path";

import type { Feature } from "../types/features.js";

const { join } = posix;

export const RULESYNC_CONFIG_RELATIVE_FILE_PATH = "rulesync.jsonc";
export const RULESYNC_LOCAL_CONFIG_RELATIVE_FILE_PATH = "rulesync.local.jsonc";
// User-level defaults read by `rulesync init` (never by `generate`): the
// directory is relative to `$XDG_CONFIG_HOME`, which defaults to `~/.config`.
export const RULESYNC_USER_CONFIG_DIR_NAME = "rulesync";
export const RULESYNC_XDG_CONFIG_HOME_DEFAULT_DIR_NAME = ".config";
export const RULESYNC_RELATIVE_DIR_PATH = ".rulesync";

// Feature subdirectory names WITHIN a rulesync source tree. Processors use
// these when they have a source-tree path (`inputRoots[i]`) directly and
// want to look up its feature subdirectory without hardcoding the
// `.rulesync/` prefix; the "…_RELATIVE_DIR_PATH" variants below still
// include `.rulesync/` for legacy call sites that anchor at the project
// root (`init`/`add`/`import`).
export const RULES_FEATURE_SUBDIR = "rules";
export const CURATED_RULES_FEATURE_SUBDIR = join(RULES_FEATURE_SUBDIR, ".curated");
export const COMMANDS_FEATURE_SUBDIR = "commands";
export const CURATED_COMMANDS_FEATURE_SUBDIR = join(COMMANDS_FEATURE_SUBDIR, ".curated");
export const SUBAGENTS_FEATURE_SUBDIR = "subagents";
export const CURATED_SUBAGENTS_FEATURE_SUBDIR = join(SUBAGENTS_FEATURE_SUBDIR, ".curated");
export const CHECKS_FEATURE_SUBDIR = "checks";
export const WORKFLOWS_FEATURE_SUBDIR = "workflows";
export const SKILLS_FEATURE_SUBDIR = "skills";
export const CURATED_SKILLS_FEATURE_SUBDIR = join(SKILLS_FEATURE_SUBDIR, ".curated");

export const RULESYNC_RULES_RELATIVE_DIR_PATH = join(
  RULESYNC_RELATIVE_DIR_PATH,
  RULES_FEATURE_SUBDIR,
);
export const RULESYNC_CURATED_RULES_RELATIVE_DIR_PATH = join(
  RULESYNC_RELATIVE_DIR_PATH,
  CURATED_RULES_FEATURE_SUBDIR,
);
export const RULESYNC_COMMANDS_RELATIVE_DIR_PATH = join(
  RULESYNC_RELATIVE_DIR_PATH,
  COMMANDS_FEATURE_SUBDIR,
);
export const RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH = join(
  RULESYNC_RELATIVE_DIR_PATH,
  CURATED_COMMANDS_FEATURE_SUBDIR,
);
export const RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH = join(
  RULESYNC_RELATIVE_DIR_PATH,
  SUBAGENTS_FEATURE_SUBDIR,
);
export const RULESYNC_CURATED_SUBAGENTS_RELATIVE_DIR_PATH = join(
  RULESYNC_RELATIVE_DIR_PATH,
  CURATED_SUBAGENTS_FEATURE_SUBDIR,
);
export const RULESYNC_CHECKS_RELATIVE_DIR_PATH = join(
  RULESYNC_RELATIVE_DIR_PATH,
  CHECKS_FEATURE_SUBDIR,
);
export const RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH = join(
  RULESYNC_RELATIVE_DIR_PATH,
  WORKFLOWS_FEATURE_SUBDIR,
);
export const RULESYNC_MCP_RELATIVE_FILE_PATH = join(RULESYNC_RELATIVE_DIR_PATH, "mcp.jsonc");
export const RULESYNC_HOOKS_RELATIVE_FILE_PATH = join(RULESYNC_RELATIVE_DIR_PATH, "hooks.jsonc");
export const RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH = join(
  RULESYNC_RELATIVE_DIR_PATH,
  "permissions.jsonc",
);
// Legacy JSON variants remain readable and writable for existing projects.
// When both variants exist, the recommended JSONC file takes precedence.
export const RULESYNC_MCP_LEGACY_RELATIVE_FILE_PATH = join(RULESYNC_RELATIVE_DIR_PATH, "mcp.json");
export const RULESYNC_HOOKS_LEGACY_RELATIVE_FILE_PATH = join(
  RULESYNC_RELATIVE_DIR_PATH,
  "hooks.json",
);
export const RULESYNC_PERMISSIONS_LEGACY_RELATIVE_FILE_PATH = join(
  RULESYNC_RELATIVE_DIR_PATH,
  "permissions.json",
);
export const RULESYNC_MODELS_RELATIVE_FILE_PATH = join(RULESYNC_RELATIVE_DIR_PATH, "models.jsonc");
export const RULESYNC_AIIGNORE_FILE_NAME = ".aiignore";
export const RULESYNC_AIIGNORE_RELATIVE_FILE_PATH = join(RULESYNC_RELATIVE_DIR_PATH, ".aiignore");
export const RULESYNC_IGNORE_RELATIVE_FILE_PATH = ".rulesyncignore";
export const RULESYNC_OVERVIEW_FILE_NAME = "overview.md";
export const RULESYNC_SKILLS_RELATIVE_DIR_PATH = join(
  RULESYNC_RELATIVE_DIR_PATH,
  SKILLS_FEATURE_SUBDIR,
);
export const RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH = join(
  RULESYNC_RELATIVE_DIR_PATH,
  CURATED_SKILLS_FEATURE_SUBDIR,
);
export const RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH = "rulesync.lock";
export const RULESYNC_NPM_SOURCES_LOCK_RELATIVE_FILE_PATH = "rulesync-npm.lock.json";

// Recommended file names (without path)
export const RULESYNC_MCP_FILE_NAME = "mcp.jsonc";
export const RULESYNC_HOOKS_FILE_NAME = "hooks.jsonc";
export const RULESYNC_PERMISSIONS_FILE_NAME = "permissions.jsonc";
export const RULESYNC_MODELS_FILE_NAME = "models.jsonc";
export const RULESYNC_MCP_LEGACY_FILE_NAME = "mcp.json";
export const RULESYNC_HOOKS_LEGACY_FILE_NAME = "hooks.json";
export const RULESYNC_PERMISSIONS_LEGACY_FILE_NAME = "permissions.json";
// Deprecated dotfile spelling of the MCP config, still read for compatibility.
export const RULESYNC_MCP_DEPRECATED_DOTFILE_NAME = ".mcp.json";

// Top-level entries of a rulesync source tree, per feature.
export const FEATURE_SOURCE_TREE_ENTRIES: Record<Feature, readonly string[]> = {
  rules: [RULES_FEATURE_SUBDIR],
  commands: [COMMANDS_FEATURE_SUBDIR],
  subagents: [SUBAGENTS_FEATURE_SUBDIR],
  skills: [SKILLS_FEATURE_SUBDIR],
  checks: [CHECKS_FEATURE_SUBDIR],
  workflows: [WORKFLOWS_FEATURE_SUBDIR],
  ignore: [RULESYNC_AIIGNORE_FILE_NAME],
  mcp: [
    RULESYNC_MCP_FILE_NAME,
    RULESYNC_MCP_LEGACY_FILE_NAME,
    RULESYNC_MCP_DEPRECATED_DOTFILE_NAME,
  ],
  models: [RULESYNC_MODELS_FILE_NAME],
  hooks: [RULESYNC_HOOKS_FILE_NAME, RULESYNC_HOOKS_LEGACY_FILE_NAME],
  permissions: [RULESYNC_PERMISSIONS_FILE_NAME, RULESYNC_PERMISSIONS_LEGACY_FILE_NAME],
};

// JSON Schema URLs (published as GitHub release assets)
export const RULESYNC_CONFIG_SCHEMA_URL =
  "https://github.com/dyoshikawa/rulesync/releases/latest/download/config-schema.json";
export const RULESYNC_MCP_SCHEMA_URL =
  "https://github.com/dyoshikawa/rulesync/releases/latest/download/mcp-schema.json";
export const RULESYNC_PERMISSIONS_SCHEMA_URL =
  "https://github.com/dyoshikawa/rulesync/releases/latest/download/permissions-schema.json";

// Size limits
export const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
export const MAX_FILE_SIZE_MB = MAX_FILE_SIZE / 1024 / 1024;

/** Formats a byte count as megabytes with two decimals, for size-limit messages. */
export const formatMegabytes = (bytes: number): string => (bytes / 1024 / 1024).toFixed(2);

// Concurrency limits
export const FETCH_CONCURRENCY_LIMIT = 10;
/**
 * How many declared sources `rulesync install` downloads at once ahead of the
 * serial pass that writes them. Requests across those sources still share one
 * `FETCH_CONCURRENCY_LIMIT` budget.
 */
export const SOURCE_PREFETCH_CONCURRENCY_LIMIT = 4;
