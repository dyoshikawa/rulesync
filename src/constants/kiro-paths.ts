import { join } from "node:path";

export const KIRO_DIR = ".kiro";
export const KIRO_STEERING_DIR_NAME = "steering";
/**
 * Root steering file name used in global scope. Kiro does not read `~/AGENTS.md`,
 * so the root rule is written to `~/.kiro/steering/product.md` instead of the
 * project-scope root `AGENTS.md`.
 */
export const KIRO_GLOBAL_ROOT_STEERING_FILE_NAME = "product.md";
export const KIRO_PROMPTS_DIR_PATH = join(KIRO_DIR, "prompts");
export const KIRO_SKILLS_DIR_PATH = join(KIRO_DIR, "skills");
export const KIRO_SETTINGS_DIR_PATH = join(KIRO_DIR, "settings");
export const KIRO_AGENTS_DIR_PATH = join(KIRO_DIR, "agents");
export const KIRO_HOOKS_FILE_NAME = "default.json";
/**
 * Kiro stores hooks as structured JSON files in `.kiro/hooks/` (workspace) and
 * `~/.kiro/hooks/` (user) — the format the IDE reads and the one Kiro CLI 3.0
 * migrated to. A single file may declare multiple
 * hooks in its `hooks` array, so rulesync emits all generated hooks into one
 * `rulesync.json` file per scope.
 * @see https://kiro.dev/docs/hooks/
 */
export const KIRO_IDE_HOOKS_DIR_PATH = join(KIRO_DIR, "hooks");
export const KIRO_IDE_HOOKS_FILE_NAME = "rulesync.json";
export const KIRO_MCP_FILE_NAME = "mcp.json";
export const KIRO_IGNORE_FILE_NAME = ".kiroignore";
export const KIRO_GLOBAL_IGNORE_FILE_NAME = "kiroignore";
/**
 * Kiro's capability-based permission rules (IDE 1.0, CLI V3). The user-level
 * file lives at `~/.kiro/settings/permissions.yaml`; the workspace-level file
 * sits under a hash-derived `~/.kiro/workspace-roots/<hash>/` directory outside
 * the repository, so only the user-level file is generated.
 * @see https://kiro.dev/docs/permissions/
 */
export const KIRO_PERMISSIONS_FILE_NAME = "permissions.yaml";
/**
 * Kiro's local command sandbox (IDE 1.3, CLI 2.31), in `.kiro/settings/` of the
 * project and of the home directory.
 * @see https://kiro.dev/docs/sandbox/
 */
export const KIRO_SANDBOX_FILE_NAME = "sandbox.json";
/**
 * Kiro reviewer's enforced review rules, read from the repository root (at the
 * merge base of a pull request).
 * @see https://github.com/kirodotdev/kiro-reviewer-action#give-kiro-repository-specific-guidance
 */
export const KIRO_REVIEW_RULES_FILE_NAME = "REVIEW_RULES.yaml";
