import { describe, expect, it } from "vite-plus/test";

import * as v from "../utils/valibot.js";
import { RulesyncPermissionsFileSchema } from "./permissions.js";

const withOverride = (override: Record<string, unknown>) => ({
  permission: {},
  ...override,
});

describe("RulesyncPermissionsFileSchema tool-scoped override enums", () => {
  describe("cursor.approvalMode", () => {
    it.each(["allowlist", "auto-review", "unrestricted"])("should accept %s", (value) => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ cursor: { approvalMode: value } }),
      );
      expect(result.success).toBe(true);
    });

    it("should reject an unknown value", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ cursor: { approvalMode: "yolo" } }),
      );
      expect(result.success).toBe(false);
    });
  });

  describe("codexcli config.toml keys", () => {
    it("should accept well-typed agents, skills, project_doc_* and mcp_oauth_callback_* keys", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          codexcli: {
            agents: {
              enabled: true,
              max_threads: 4,
              job_max_runtime_seconds: 3600,
              default_subagent_reasoning_effort: "high",
              researcher: { description: "Research role." },
            },
            skills: {
              bundled: { enabled: false },
              max_context_tokens: 4000,
              config: [{ name: "release-notes", enabled: false }],
            },
            project_doc_max_bytes: 0,
            project_doc_fallback_filenames: ["TEAM_GUIDE.md"],
            mcp_oauth_callback_port: 65_535,
            mcp_oauth_callback_url: "https://remote.example.com/callback",
          },
        }),
      );
      expect(result.success).toBe(true);
    });

    it.each([
      { project_doc_max_bytes: -1 },
      { project_doc_max_bytes: 1.5 },
      { project_doc_fallback_filenames: [1] },
      { mcp_oauth_callback_port: 65_536 },
      { mcp_oauth_callback_url: 8080 },
      { skills: { config: [{ name: "x" }] } },
      { skills: { max_context_tokens: 0 } },
      { agents: { enabled: "yes" } },
      { agents: { max_concurrent_threads_per_session: -1 } },
      { agents: { max_concurrent_threads_per_session: 0 } },
      { agents: { max_threads: 0 } },
      { agents: { max_threads: 4, max_concurrent_threads_per_session: 4 } },
      { agents: { max_thread: 4 } },
      { agents: { researcher: { description: 1 } } },
      { mcp_oauth_callback_url: "javascript:alert(1)" },
    ])("should reject %o", (value) => {
      const result = v.safeParse(RulesyncPermissionsFileSchema, withOverride({ codexcli: value }));
      expect(result.success).toBe(false);
    });
  });

  describe("codexcli.auto_review", () => {
    it.each([0, 90_000, 4_294_967_295])("should accept timeout_ms %s", (value) => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          codexcli: { auto_review: { policy: "Deny network calls.", timeout_ms: value } },
        }),
      );
      expect(result.success).toBe(true);
    });

    it.each([-1, 1.5, 4_294_967_296, "90000"])("should reject timeout_ms %s", (value) => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ codexcli: { auto_review: { timeout_ms: value } } }),
      );
      expect(result.success).toBe(false);
    });

    it.each([
      { circuit_break_action: "default" },
      { circuit_break_action: "strict" },
      { conversation_history_max_output_tokens: 4000 },
    ])("should accept %o", (value) => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ codexcli: { auto_review: value } }),
      );
      expect(result.success).toBe(true);
    });

    it.each([
      { circuit_break_action: "loose" },
      { conversation_history_max_output_tokens: 0 },
      { conversation_history_max_output_tokens: 1.5 },
    ])("should reject %o", (value) => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ codexcli: { auto_review: value } }),
      );
      expect(result.success).toBe(false);
    });

    it("should accept extra_policy, which Codex 0.169.0 removed but older Codex honors", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ codexcli: { auto_review: { extra_policy: "Extra rules." } } }),
      );
      expect(result.success).toBe(true);
    });

    it("should pass unmodeled keys through", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          codexcli: { auto_review: { experimental_policy_template: "{{ tenant_policy }}" } },
        }),
      );
      expect(result.success).toBe(true);
    });
  });

  describe("omp.approvalMode", () => {
    it.each(["always-ask", "always-ask-cached", "write", "yolo"])("should accept %s", (value) => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ omp: { approvalMode: value } }),
      );
      expect(result.success).toBe(true);
    });

    it("should reject an unknown value", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ omp: { approvalMode: "always-ask-remember" } }),
      );
      expect(result.success).toBe(false);
    });
  });

  describe("omp.restrictedFolders", () => {
    it("should accept a list of folders", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ omp: { restrictedFolders: ["~/secrets", "C:/work/payments"] } }),
      );
      expect(result.success).toBe(true);
    });

    it("should reject a non-list value", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ omp: { restrictedFolders: "~/secrets" } }),
      );
      expect(result.success).toBe(false);
    });

    it("should reject a list with a non-string entry", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ omp: { restrictedFolders: ["~/a", 42] } }),
      );
      expect(result.success).toBe(false);
    });
  });

  describe("omp.toolInterceptor", () => {
    it("should accept enabled and any rule shape", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          omp: {
            toolInterceptor: {
              enabled: true,
              rules: [{ tools: ["bash"], pattern: "^npm ", message: "Use pnpm." }, { path: "~/w" }],
            },
          },
        }),
      );
      expect(result.success).toBe(true);
    });

    it("should reject a non-boolean enabled or non-list rules", () => {
      for (const toolInterceptor of [{ enabled: "yes" }, { rules: "npm" }, true]) {
        const result = v.safeParse(
          RulesyncPermissionsFileSchema,
          withOverride({ omp: { toolInterceptor } }),
        );
        expect(result.success).toBe(false);
      }
    });
  });

  describe("warp.agent_mode_coding_permissions", () => {
    it.each(["always_ask_before_reading", "always_allow_reading", "allow_reading_specific_files"])(
      "should accept %s",
      (value) => {
        const result = v.safeParse(
          RulesyncPermissionsFileSchema,
          withOverride({ warp: { agent_mode_coding_permissions: value } }),
        );
        expect(result.success).toBe(true);
      },
    );

    it("should reject an unknown value", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ warp: { agent_mode_coding_permissions: "never_read" } }),
      );
      expect(result.success).toBe(false);
    });
  });

  describe("warp.execution_profile", () => {
    it.each(["agent_decides", "always_allow", "always_ask"])(
      "should accept action permission %s",
      (value) => {
        const result = v.safeParse(
          RulesyncPermissionsFileSchema,
          withOverride({
            warp: {
              execution_profile: {
                read_files: value,
                execute_commands: value,
                mcp_permissions: value,
              },
            },
          }),
        );
        expect(result.success).toBe(true);
      },
    );

    it("should accept the tool-specific enums and list keys", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          warp: {
            execution_profile: {
              write_to_pty: "ask_on_first_write",
              ask_user_question: "ask_except_in_auto_approve",
              run_agents: "never_allow",
              computer_use: "never",
              directory_allowlist: ["/home/me/projects"],
              mcp_allowlist: ["trusted"],
              mcp_denylist: ["untrusted"],
            },
          },
        }),
      );
      expect(result.success).toBe(true);
    });

    it("should reject an unknown action permission value", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ warp: { execution_profile: { read_files: "sometimes" } } }),
      );
      expect(result.success).toBe(false);
    });

    it.each(["warp", "warpcli"])(
      "should accept a boolean auto_approve_bypasses_command_denylist for %s",
      (target) => {
        const result = v.safeParse(
          RulesyncPermissionsFileSchema,
          withOverride({ [target]: { auto_approve_bypasses_command_denylist: false } }),
        );
        expect(result.success).toBe(true);
      },
    );

    it("should reject a non-boolean auto_approve_bypasses_command_denylist", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ warpcli: { auto_approve_bypasses_command_denylist: "no" } }),
      );
      expect(result.success).toBe(false);
    });
  });

  describe("antigravity-cli.toolPermission", () => {
    it.each(["request-review", "proceed-in-sandbox", "always-proceed", "strict"])(
      "should accept %s",
      (value) => {
        const result = v.safeParse(
          RulesyncPermissionsFileSchema,
          withOverride({ "antigravity-cli": { toolPermission: value } }),
        );
        expect(result.success).toBe(true);
      },
    );

    it("should reject an unknown value", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ "antigravity-cli": { toolPermission: "lenient" } }),
      );
      expect(result.success).toBe(false);
    });
  });

  describe("factorydroid.permissionRules", () => {
    const rule = (overrides: Record<string, unknown> = {}) => ({
      id: "allow-git-status",
      decision: "allow",
      match: { prefix: ["git", "status"] },
      tests: { match: ["git status"], noMatch: ["git push"] },
      ...overrides,
    });

    it.each(["allow", "ask", "block"])("should accept decision %s", (decision) => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          factorydroid: { permissionRules: { version: 1, rules: [rule({ decision })] } },
        }),
      );
      expect(result.success).toBe(true);
    });

    it("should reject an unknown decision", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          factorydroid: { permissionRules: { version: 1, rules: [rule({ decision: "deny" })] } },
        }),
      );
      expect(result.success).toBe(false);
    });

    it("should accept a nested list of alternative tokens at one prefix position", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          factorydroid: {
            permissionRules: {
              version: 1,
              rules: [rule({ match: { prefix: ["git", ["status", "diff", "log"]] } })],
            },
          },
        }),
      );
      expect(result.success).toBe(true);
    });

    it.each([
      ["an empty alternatives list", ["git", []]],
      ["an empty prefix", []],
    ])("should reject %s", (_label, prefix) => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          factorydroid: { permissionRules: { version: 1, rules: [rule({ match: { prefix } })] } },
        }),
      );
      expect(result.success).toBe(false);
    });

    it("should reject a container without a rules array", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ factorydroid: { permissionRules: { version: 1 } } }),
      );
      expect(result.success).toBe(false);
    });
  });

  describe("amp.permissions entries", () => {
    it.each(["allow", "ask", "reject", "delegate"])("should accept action %s", (action) => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ amp: { permissions: [{ tool: "Bash", action }] } }),
      );
      expect(result.success).toBe(true);
    });

    it.each(["thread", "subagent"])("should accept context %s", (context) => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ amp: { permissions: [{ tool: "Bash", action: "allow", context }] } }),
      );
      expect(result.success).toBe(true);
    });

    it("should reject an unknown action", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ amp: { permissions: [{ tool: "Bash", action: "deny" }] } }),
      );
      expect(result.success).toBe(false);
    });

    it("should reject an unknown context", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          amp: { permissions: [{ tool: "Bash", action: "allow", context: "global" }] },
        }),
      );
      expect(result.success).toBe(false);
    });
  });

  describe("amp.mcpPermissions entries", () => {
    it.each(["allow", "reject"])("should accept action %s", (action) => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          amp: { mcpPermissions: [{ matches: { url: "https://example.com" }, action }] },
        }),
      );
      expect(result.success).toBe(true);
    });

    it("should reject an unknown action", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          amp: { mcpPermissions: [{ matches: { url: "https://example.com" }, action: "ask" }] },
        }),
      );
      expect(result.success).toBe(false);
    });
  });

  describe("augmentcode.toolPermissions entries", () => {
    it.each(["allow", "deny", "ask-user", "webhook-policy", "script-policy"])(
      "should accept permission.type %s",
      (type) => {
        const result = v.safeParse(
          RulesyncPermissionsFileSchema,
          withOverride({
            augmentcode: { toolPermissions: [{ toolName: "view", permission: { type } }] },
          }),
        );
        expect(result.success).toBe(true);
      },
    );

    it.each(["tool-call", "tool-response"])("should accept eventType %s", (eventType) => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          augmentcode: {
            toolPermissions: [{ toolName: "view", eventType, permission: { type: "allow" } }],
          },
        }),
      );
      expect(result.success).toBe(true);
    });

    it("should reject an unknown permission.type", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          augmentcode: { toolPermissions: [{ toolName: "view", permission: { type: "ask" } }] },
        }),
      );
      expect(result.success).toBe(false);
    });

    it("should reject an unknown eventType", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          augmentcode: {
            toolPermissions: [
              { toolName: "view", eventType: "tool-error", permission: { type: "allow" } },
            ],
          },
        }),
      );
      expect(result.success).toBe(false);
    });
  });

  describe("takt.step_permission_overrides", () => {
    it.each(["readonly", "edit", "full"])("should accept %s", (value) => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ takt: { step_permission_overrides: { ai_review: value } } }),
      );
      expect(result.success).toBe(true);
    });

    it("should reject an unknown value", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ takt: { step_permission_overrides: { ai_review: "write" } } }),
      );
      expect(result.success).toBe(false);
    });
  });

  describe("junie.defaultBehavior", () => {
    it("rejects values outside allow/ask (verified against release 2383.10)", () => {
      // Junie's AllowListDecision accepts only allow/ask; a stray value fails
      // Junie's whole-file parse, which makes it discard and overwrite
      // allowlist.json — so the schema rejects it up front (issue #2411).
      expect(
        v.safeParse(
          RulesyncPermissionsFileSchema,
          withOverride({ junie: { defaultBehavior: "deny" } }),
        ).success,
      ).toBe(false);
      expect(
        v.safeParse(
          RulesyncPermissionsFileSchema,
          withOverride({ junie: { defaultBehavior: "ask" } }),
        ).success,
      ).toBe(true);
    });
  });

  describe("fields deliberately kept as free strings", () => {
    it("cursor.sandbox accepts arbitrary values (bounds are undocumented)", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({ cursor: { sandbox: { mode: "anything", networkAccess: "custom" } } }),
      );
      expect(result.success).toBe(true);
    });

    it("devin.sandbox accepts arbitrary values (Devin keeps adding sandbox keys)", () => {
      const result = v.safeParse(
        RulesyncPermissionsFileSchema,
        withOverride({
          devin: {
            sandbox: {
              network_mode: "anything",
              excluded: "not-an-object",
              some_future_key: { nested: 1 },
            },
          },
        }),
      );
      expect(result.success).toBe(true);
    });

    it("devin.permission_mode accepts only the documented modes", () => {
      for (const mode of ["normal", "accept-edits", "smart", "dangerous"]) {
        expect(
          v.safeParse(
            RulesyncPermissionsFileSchema,
            withOverride({ devin: { permission_mode: mode } }),
          ).success,
        ).toBe(true);
      }
      expect(
        v.safeParse(
          RulesyncPermissionsFileSchema,
          withOverride({ devin: { permission_mode: "yolo" } }),
        ).success,
      ).toBe(false);
    });
  });
});
