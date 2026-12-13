import { join } from "node:path";

const GOOSE_DIR = ".goose";
export const GOOSE_GLOBAL_DIR = join(".config", "goose");
export const GOOSE_RULE_FILE_NAME = ".goosehints";
export const GOOSE_MCP_FILE_NAME = "config.yaml";
// Goose persists per-tool permission overrides in the global user config dir.
// https://github.com/aaif-goose/goose/blob/main/crates/goose/src/config/permission.rs
export const GOOSE_PERMISSIONS_FILE_NAME = "permission.yaml";
export const GOOSE_HOOKS_DIR_PATH = join(".agents", "plugins", "rulesync", "hooks");
export const GOOSE_HOOKS_FILE_NAME = "hooks.json";

// Goose v1.39.0 (2026-06-25) discovers MCP extensions in open plugins at
// project scope `<project>/.agents/plugins/<name>/.mcp.json` and user scope
// `~/.agents/plugins/<name>/.mcp.json`, using the Claude-style manifest shape
// `{ "mcpServers": { "<name>": { command, args, env, cwd } } }`. The manifest is
// stdio-only (no `url`/`headers`). rulesync reuses the same `.agents/plugins/rulesync/`
// tree already used for Goose hooks.
// @see https://github.com/aaif-goose/goose/pull/9471
// @see https://github.com/aaif-goose/goose/releases/tag/v1.39.0
export const GOOSE_PLUGIN_MCP_DIR_PATH = join(".agents", "plugins", "rulesync");
export const GOOSE_PLUGIN_MCP_FILE_NAME = ".mcp.json";

// Goose discovers skills under `.goose/skills/<name>/SKILL.md`, each a directory
// containing a SKILL.md with `name`+`description` frontmatter. Its global roots
// are `~/.agents/skills/` (already served by the agentsskills target) and the
// Goose-specific `~/.config/goose/skills/` (`Paths::config_dir().join("skills")`),
// which the dedicated `goose` target writes in global mode.
//
// Upstream now recommends `.agents/skills/` (project) and `~/.agents/skills/`
// (global) as the standard, discovering `.goose/skills/` (and `.claude/skills/`)
// only "for backward compatibility". We deliberately keep this legacy
// project path: it is still discovered by current Goose, the recommended
// `.agents/skills/` location is already the canonical Goose skill target via
// `agentsskills`, and migrating the dedicated `goose` target would only
// duplicate that output. See the agentsskills target for the recommended path.
// @see https://goose-docs.ai/docs/mcp/skills-mcp/
// @see https://goose-docs.ai/docs/guides/context-engineering/using-skills/
// @see https://github.com/aaif-goose/goose/blob/v1.53.0/crates/goose/src/skills/mod.rs
export const GOOSE_SKILLS_DIR_PATH = join(GOOSE_DIR, "skills");
export const GOOSE_GLOBAL_SKILLS_DIR_PATH = join(GOOSE_GLOBAL_DIR, "skills");

// Recipes are reusable YAML workflow files. Goose discovers project recipes in
// `./.goose/recipes/` and global recipes in `~/.config/goose/recipes/`.
// rulesync maps commands → top-level recipes (here) and subagents → sub-recipe
// files under the `subagents/` subdirectory (referenced from a parent recipe via
// a relative `path`). Keeping subagents in a subdirectory makes the command and
// subagent file sets disjoint so import/orphan-deletion never cross over.
// @see https://goose-docs.ai/docs/guides/recipes/recipe-reference/
export const GOOSE_RECIPES_DIR_PATH = join(GOOSE_DIR, "recipes");
export const GOOSE_GLOBAL_RECIPES_DIR_PATH = join(GOOSE_GLOBAL_DIR, "recipes");
// Goose custom agents (Markdown + YAML frontmatter, v1.34.0+): the
// goose-specific discovery dirs are used so the output does not collide with a
// future shared `.agents/agents/` target.
// @see https://goose-docs.ai/docs/guides/context-engineering/custom-agents/
export const GOOSE_AGENTS_DIR_PATH = join(GOOSE_DIR, "agents");
export const GOOSE_GLOBAL_AGENTS_DIR_PATH = join(GOOSE_GLOBAL_DIR, "agents");

// Review checks. Goose v1.60.0 removed `goose review`, so these are only
// discovered and listed as agent sources. Rulesync writes only the global directory:
// the project directory is the cross-tool `.agents/checks/` the `amp` checks
// target already writes.
export const GOOSE_CHECKS_PROJECT_DIR = join(".agents", "checks");
export const GOOSE_CHECKS_GLOBAL_DIR = join(GOOSE_GLOBAL_DIR, "checks");

// Custom (declarative) providers: one JSON file per provider, named after the
// provider ID, in `~/.config/goose/custom_providers/`. Goose reads the directory
// from its config dir only, so the models feature is global-only for Goose.
// @see https://github.com/aaif-goose/goose/blob/main/crates/goose/src/config/declarative_providers.rs
// @see https://github.com/aaif-goose/goose/blob/main/documentation/docs/getting-started/providers.md
export const GOOSE_CONFIG_FILE_NAME = "config.yaml";
export const GOOSE_CUSTOM_PROVIDERS_DIR_PATH = join(GOOSE_GLOBAL_DIR, "custom_providers");
