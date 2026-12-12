import { join } from "node:path";

import { AGENTSMD_SKILLS_DIR_PATH } from "./agentsmd-paths.js";

export const AMP_DIR = ".amp";
export const AMP_GLOBAL_DIR = join(".config", "amp");
export const AMP_AGENTS_DIR = ".agents";
export const AMP_SKILLS_PROJECT_DIR = AGENTSMD_SKILLS_DIR_PATH;
export const AMP_SKILLS_GLOBAL_DIR = join(".config", "agents", "skills");
export const AMP_SKILLS_NATIVE_GLOBAL_DIR = join(AMP_GLOBAL_DIR, "skills");
export const AMP_CHECKS_PROJECT_DIR = join(AMP_AGENTS_DIR, "checks");
export const AMP_CHECKS_GLOBAL_DIR = join(AMP_GLOBAL_DIR, "checks");
export const AMP_PLUGINS_PROJECT_DIR = join(AMP_DIR, "plugins");
export const AMP_PLUGINS_GLOBAL_DIR = join(AMP_GLOBAL_DIR, "plugins");
export const AMP_RULE_FILE_NAME = "AGENTS.md";
export const AMP_SETTINGS_FILE_NAME = "settings.json";
export const AMP_SETTINGS_JSONC_FILE_NAME = "settings.jsonc";
export const AMP_HOOKS_FILE_NAME = "rulesync-hooks.ts";
export const AMP_SUBAGENTS_FILE_NAME = "rulesync-subagents.ts";
export const AMP_PERMISSIONS_PLUGIN_FILE_NAME = "rulesync-permissions.ts";
