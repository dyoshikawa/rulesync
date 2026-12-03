import { join } from "node:path";

/**
 * Grok Build CLI (xAI) configuration-layout conventions.
 *
 * Single source of truth for where Grok Build expects its files. Grok Build
 * stores MCP servers (and other settings) in a `config.toml` under `.grok/`,
 * with project/global scopes resolved by the directory the CLI runs in
 * (`./.grok/config.toml` vs `~/.grok/config.toml`).
 *
 * Verified against `grok` 0.2.54 (`grok mcp add --help`, `grok mcp add`):
 * `-s project` writes `./.grok/config.toml`, `-s user` writes
 * `~/.grok/config.toml`, both as a TOML `[mcp_servers.<name>]` table.
 * Re-checked against the `xai-org/grok-build` source at 1.0.45 (`2bdd1d6`,
 * 2026-09-29): `project_config_path` still joins `.grok/config.toml` onto the
 * project directory and the user config is `config.toml` under the Grok home.
 * @see https://docs.x.ai/build/overview
 * @see https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-shell/src/util/config/mcp.rs
 */

/** Root directory for Grok Build configuration, relative to the scope root. */
export const GROKBUILD_DIR = ".grok";

/** MCP servers and other settings live in `config.toml` under `.grok/`. */
export const GROKBUILD_MCP_FILE_NAME = "config.toml";

/**
 * Shared Grok Build config file (`config.toml`). MCP servers, the `[ui]`
 * permission mode, and other settings all live here; permissions reuse the same
 * file name as MCP since Grok consolidates everything into one config.
 */
export const GROKBUILD_CONFIG_FILE_NAME = "config.toml";

/** Skills directory under `.grok/` (project: `./.grok/skills`, global: `~/.grok/skills`). */
export const GROKBUILD_SKILLS_DIR_PATH = join(GROKBUILD_DIR, "skills");

/**
 * Hooks directory under `.grok/`. Grok Build discovers hook config files from
 * `.grok/hooks/*.json` (project) and `~/.grok/hooks/*.json` (global), each a
 * standalone JSON file using the Claude-Code-compatible nested `{ hooks: { … } }`
 * shape. rulesync writes all its hooks into a single `rulesync.json`.
 * @see https://docs.x.ai/build/features/hooks
 */
export const GROKBUILD_HOOKS_DIR_PATH = join(GROKBUILD_DIR, "hooks");

/** rulesync-managed Grok hooks file under `.grok/hooks/`. */
export const GROKBUILD_HOOKS_FILE_NAME = "rulesync.json";

/**
 * Subagents (agent profiles) directory under `.grok/`. Grok Build discovers
 * agent definitions from `.grok/agents/*.md` (project) and `~/.grok/agents/*.md`
 * (global), each a Markdown file with YAML frontmatter (verified via
 * `grok inspect`; format matches the bundled `~/.grok/bundled/agents/*.md`).
 */
export const GROKBUILD_AGENTS_DIR_PATH = join(GROKBUILD_DIR, "agents");

/**
 * Instruction file. Grok reads the AGENTS.md instruction-file family natively,
 * including the user-level `~/.grok/AGENTS.md` for global rules (verified via
 * `grok inspect`, consistent with the `.grok/` global discovery used by the
 * MCP/skills/subagents adapters).
 */
export const GROKBUILD_RULE_FILE_NAME = "AGENTS.md";

/**
 * Custom slash commands directory. Grok's `find_command_paths` scans
 * `commands/*.md` under every discovered config dir — `.grok/commands/`
 * (project, walked from cwd up to the git root) and `~/.grok/commands/`
 * (global). The scan is **flat and non-recursive**, so subdirectory
 * namespacing (`git/commit.md` → `/git:commit`) is not supported the way it is
 * for Claude Code.
 *
 * Skills are collected before commands and win name collisions, so a
 * `.grok/skills/<name>/` shadows `.grok/commands/<name>.md`.
 * @see https://docs.x.ai/build/features/skills-plugins-marketplaces
 */
export const GROKBUILD_COMMANDS_DIR_PATH = join(GROKBUILD_DIR, "commands");

/**
 * Non-root rules directory. Grok scans `*.md` here — flat, sorted by name —
 * alongside the AGENTS.md family: `.grok/rules/` in each project directory it
 * walks, and `~/.grok/rules/` in the home scope.
 * @see https://docs.x.ai/build/overview
 */
export const GROKBUILD_RULES_DIR_PATH = join(GROKBUILD_DIR, "rules");

/**
 * Sandbox profile file. Grok Build loads custom sandbox profiles from
 * `~/.grok/sandbox.toml` (global) and then `<workspace>/.grok/sandbox.toml`
 * (project); a profile name the user file already defines is not replaced by
 * the project file. A custom profile's `deny` list (paths or gitignore-style
 * globs) is kernel-enforced for reads and writes while that profile is active.
 *
 * Verified against `xai-org/grok-build` at `2bdd1d6` (2026-09-29):
 * `crates/codegen/xai-grok-sandbox/src/profiles.rs` (`load_sandbox_config`,
 * `merge_project_profiles`) and `user-guide/18-sandbox.md`.
 * @see https://docs.x.ai/build/features/sandbox
 */
export const GROKBUILD_SANDBOX_FILE_NAME = "sandbox.toml";

/**
 * Name of the rulesync-owned custom sandbox profile (`[profiles.rulesync]`).
 * Grok rejects a custom profile that reuses a built-in profile name.
 */
export const GROKBUILD_SANDBOX_PROFILE_NAME = "rulesync";
