import { join } from "node:path";

import { AGENTSMD_SKILLS_DIR_PATH } from "./agentsmd-paths.js";

export const KIMI_CODE_DIR = ".kimi-code";
export const KIMI_CODE_RULE_FILE_NAME = "AGENTS.md";
export const KIMI_CODE_MCP_FILE_NAME = "mcp.json";
export const KIMI_CODE_CONFIG_FILE_NAME = "config.toml";
/**
 * The project-local config file (`<project>/.kimi-code/local.toml`). Since Kimi
 * Code 2.6.0 it carries project `[[permission.rules]]`.
 */
export const KIMI_CODE_LOCAL_CONFIG_FILE_NAME = "local.toml";
export const KIMI_CODE_SKILLS_DIR_NAME = "skills";
export const KIMI_CODE_AGENTS_DIR_NAME = "agents";
export const KIMI_CODE_SKILLS_DIR_PATH = join(KIMI_CODE_DIR, KIMI_CODE_SKILLS_DIR_NAME);
export const KIMI_CODE_SHARED_SKILLS_DIR_PATH = AGENTSMD_SKILLS_DIR_PATH;
export const KIMI_CODE_SHARED_AGENTS_DIR_PATH = join(".agents", "agents");
