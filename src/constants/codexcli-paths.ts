import { join } from "node:path";

import { AGENTSMD_SKILLS_DIR_PATH } from "./agentsmd-paths.js";

export const CODEXCLI_DIR = ".codex";
export const CODEXCLI_PROMPTS_DIR_PATH = join(CODEXCLI_DIR, "prompts");
export const CODEXCLI_RULES_DIR_PATH = join(CODEXCLI_DIR, "rules");
export const CODEXCLI_AGENTS_DIR_PATH = join(CODEXCLI_DIR, "agents");
export const CODEXCLI_SKILLS_DIR_PATH = AGENTSMD_SKILLS_DIR_PATH;
export const CODEXCLI_HOOKS_FILE_NAME = "hooks.json";
export const CODEXCLI_MCP_FILE_NAME = "config.toml";
// Codex CLI's default `project_doc_max_bytes`: the combined byte budget for the
// project `AGENTS.md` files on one root-to-cwd chain (32 KiB).
// https://github.com/openai/codex/blob/main/codex-rs/config/defaults.toml
export const CODEXCLI_PROJECT_DOC_MAX_BYTES = 32 * 1024;
export const CODEXCLI_BASH_RULES_FILE_NAME = "rulesync.rules";
export const CODEXCLI_SIDECAR_DIR_NAME = "agents";
export const CODEXCLI_OPENAI_YAML_FILE_NAME = "openai.yaml";
export const CODEXCLI_OPENAI_YAML_RELATIVE_PATH = join(
  CODEXCLI_SIDECAR_DIR_NAME,
  CODEXCLI_OPENAI_YAML_FILE_NAME,
);

// Top-level `.codex/config.toml` keys the `codexcli` permission override may
// author and round-trip (see computeCodexcliOverridePatch in
// codexcli-permissions.ts), so the override can never clobber a feature-owned
// surface: `permissions` / `default_permissions` are owned by the canonical
// permissions model (codexcli-permissions.ts), and `mcp_servers.*` per-MCP
// gating is owned by the MCP feature (codexcli-mcp.ts).
// https://developers.openai.com/codex/config-reference
// Named here (rather than inline in codexcli-permissions.ts) so
// shared-config-gateway.ts can reference the same list in its
// `SHARED_CONFIG_OWNERSHIP` declaration without an import cycle.
export const CODEXCLI_OVERRIDE_KEYS = [
  "approval_policy",
  "sandbox_mode",
  "sandbox_workspace_write",
  "apps",
  "approvals_reviewer",
  "auto_review",
  "tui",
  "tools",
  "agents",
  "skills",
  "project_doc_max_bytes",
  "project_doc_fallback_filenames",
  "mcp_oauth_callback_port",
  "mcp_oauth_callback_url",
] as const;
