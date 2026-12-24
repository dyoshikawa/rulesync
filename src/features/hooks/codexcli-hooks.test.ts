import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { ClaudecodeHooks } from "./claudecode-hooks.js";
import { CodexcliConfigToml, CodexcliHooks } from "./codexcli-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

function createMockAiFileParams(
  override: Partial<ConstructorParameters<typeof RulesyncHooks>[0]> = {},
) {
  return {
    outputRoot: "/mock",
    relativeDirPath: ".rulesync",
    relativeFilePath: "hooks.json",
    fileContent: "{}",
    ...override,
  };
}

describe("CodexcliHooks", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  describe("fromRulesyncHooks", () => {
    it("should convert canonical hooks to Codex CLI format with PascalCase event names", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [{ command: "echo start" }],
              preToolUse: [{ command: "./scripts/lint.sh", matcher: "Bash", timeout: 30 }],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks).toBeDefined();
      expect(parsed.hooks.SessionStart).toBeDefined();
      expect(parsed.hooks.SessionStart[0].hooks[0].command).toBe("echo start");
      expect(parsed.hooks.SessionStart[0].hooks[0].type).toBe("command");
      expect(parsed.hooks.PreToolUse).toBeDefined();
      expect(parsed.hooks.PreToolUse[0].matcher).toBe("Bash");
      expect(parsed.hooks.PreToolUse[0].hooks[0].command).toBe("./scripts/lint.sh");
      expect(parsed.hooks.PreToolUse[0].hooks[0].timeout).toBe(30);
    });

    // https://github.com/dyoshikawa/rulesync/issues/3171 — Codex CLI does not
    // set CLAUDE_PROJECT_DIR, so a Claude Code hook imported and regenerated for
    // Codex must not carry the variable anywhere in its command.
    it("should not leak $CLAUDE_PROJECT_DIR from imported Claude Code hooks", async () => {
      const claudeCommands = [
        '"$CLAUDE_PROJECT_DIR"/.claude/hooks/a.sh',
        '"$CLAUDE_PROJECT_DIR/.claude/hooks/b.sh"',
        "$CLAUDE_PROJECT_DIR/.claude/hooks/c.sh",
        "${CLAUDE_PROJECT_DIR}/.claude/hooks/d.sh",
        'python3 "$CLAUDE_PROJECT_DIR/.claude/hooks/e.py"',
        'python3 "$CLAUDE_PROJECT_DIR"/.claude/hooks/f.py',
        "node $CLAUDE_PROJECT_DIR/.claude/hooks/g.js",
      ];
      const claudecodeHooks = new ClaudecodeHooks({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: claudeCommands.map((command) => ({ type: "command", command })),
              },
            ],
          },
        }),
        validate: false,
      });

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: claudecodeHooks.toRulesyncHooks(),
        validate: true,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      const commands = parsed.hooks.PreToolUse[0].hooks.map(
        (hook: { command: string }) => hook.command,
      );
      expect(commands).toEqual([
        "./.claude/hooks/a.sh",
        '"./.claude/hooks/b.sh"',
        "./.claude/hooks/c.sh",
        "./.claude/hooks/d.sh",
        'python3 "./.claude/hooks/e.py"',
        "python3 ./.claude/hooks/f.py",
        "node ./.claude/hooks/g.js",
      ]);
      expect(codexHooks.getFileContent()).not.toContain("CLAUDE_PROJECT_DIR");
    });

    it("should filter unsupported events", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [{ command: "echo start" }],
              preModelInvocation: [{ command: "echo before-model" }],
              subagentStop: [{ command: "echo sub" }],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.SessionStart).toBeDefined();
      // Codex CLI has no equivalent of the canonical preModelInvocation event.
      expect(parsed.hooks.PreModelInvocation).toBeUndefined();
      expect(parsed.hooks.SubagentStop).toBeDefined();
    });

    it("should emit sessionEnd, commandWindows and statusMessage", async () => {
      // SessionEnd landed in Codex CLI 0.145.0; commandWindows (0.131.0) is the
      // Windows-only override for `command`, and statusMessage is the TUI label
      // shown while the hook runs. https://learn.chatgpt.com/docs/hooks
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionEnd: [
                {
                  command: "./scripts/teardown.sh",
                  commandWindows: "powershell -File ./scripts/teardown.ps1",
                  statusMessage: "Saving notes",
                },
              ],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const hook = JSON.parse(codexHooks.getFileContent()).hooks.SessionEnd[0].hooks[0];
      expect(hook.command).toBe("./scripts/teardown.sh");
      expect(hook.commandWindows).toBe("powershell -File ./scripts/teardown.ps1");
      expect(hook.statusMessage).toBe("Saving notes");
    });

    it("should emit additionalContextLimit", async () => {
      // The token threshold above which Codex saves the hook's additional
      // context to a file and passes the path instead of the text (default
      // 2500). https://learn.chatgpt.com/docs/hooks
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [{ command: "./scripts/context.sh", additionalContextLimit: 8000 }],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const hook = JSON.parse(codexHooks.getFileContent()).hooks.SessionStart[0].hooks[0];
      expect(hook.additionalContextLimit).toBe(8000);
    });

    it("should emit a zero additionalContextLimit and drop a non-numeric one", async () => {
      // Zero is meaningful (always spill to a file), so unlike the string
      // passthrough's empty-string rule it must survive. A non-numeric value —
      // `null` is what JSON.stringify writes for a non-finite number — is
      // dropped rather than emitted into a file Codex would reject.
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [
                { command: "./scripts/zero.sh", additionalContextLimit: 0 },
                { command: "./scripts/bad.sh", additionalContextLimit: null },
              ],
            },
          }),
          validate: false,
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const hooks = JSON.parse(codexHooks.getFileContent()).hooks.SessionStart[0].hooks;
      expect(hooks[0].additionalContextLimit).toBe(0);
      expect(hooks[1]).not.toHaveProperty("additionalContextLimit");
    });

    it("should round-trip additionalContextLimit back to canonical", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [{ command: "./scripts/context.sh", additionalContextLimit: 8000 }],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      expect(codexHooks.toRulesyncHooks().getJson().hooks.sessionStart?.[0]).toEqual({
        type: "command",
        command: "./scripts/context.sh",
        additionalContextLimit: 8000,
      });
    });

    it("should round-trip async, which runs a command hook in the background", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [{ command: "./scripts/notify.sh", async: true }],
              sessionEnd: [{ command: "./scripts/teardown.sh", async: false }],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.SessionStart[0].hooks[0].async).toBe(true);
      expect(parsed.hooks.SessionEnd[0].hooks[0].async).toBe(false);

      const json = codexHooks.toRulesyncHooks().getJson();
      expect(json.hooks.sessionStart?.[0]).toEqual({
        type: "command",
        command: "./scripts/notify.sh",
        async: true,
      });
      expect(json.hooks.sessionEnd?.[0]?.async).toBe(false);
    });

    it("should write failClosed as onFailure on blocking command and mcp_tool hooks only", async () => {
      const logger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [
                { type: "command", command: "./check.sh", failClosed: true },
                { type: "command", command: "./fail-open.sh", failClosed: false },
                // Upstream: Codex runs async handlers in the background, so
                // onFailure has no effect on them.
                { type: "command", command: "./bg.sh", async: true, failClosed: true },
                { type: "mcp_tool", server: "policy", tool: "check", failClosed: true },
              ],
              stop: [{ type: "command", command: "./on-stop.sh", failClosed: true }],
              // Upstream: SessionEnd, Interrupt and the model-request events
              // cannot block, so Codex ignores onFailure there.
              sessionEnd: [{ type: "command", command: "./end.sh", failClosed: true }],
              stopCancelled: [{ type: "command", command: "./interrupt.sh", failClosed: true }],
              preModelInvocation: [{ type: "command", command: "./pre.sh", failClosed: true }],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
        logger,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      const [check, failOpen, background, mcpTool] = parsed.hooks.PreToolUse[0].hooks;
      expect(check.onFailure).toBe("block");
      expect(failOpen).not.toHaveProperty("onFailure");
      expect(background).not.toHaveProperty("onFailure");
      expect(background.async).toBe(true);
      expect(mcpTool.onFailure).toBe("block");
      expect(parsed.hooks.Stop[0].hooks[0].onFailure).toBe("block");
      expect(parsed.hooks.SessionEnd[0].hooks[0]).not.toHaveProperty("onFailure");
      expect(parsed.hooks.Interrupt[0].hooks[0]).not.toHaveProperty("onFailure");
      expect(parsed.hooks.PreModelRequest[0].hooks[0]).not.toHaveProperty("onFailure");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('ignores "onFailure" on a hook that sets "async"'),
      );
      for (const event of ["sessionEnd", "stopCancelled", "preModelInvocation"]) {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`Dropping "failClosed" from a "command" hook on "${event}"`),
        );
      }
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('Dropping "failClosed" from a "mcp_tool" hook'),
      );
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('Dropping "failClosed" from a "command" hook on "stop"'),
      );
    });

    it("should convert subagentStart, subagentStop, and preCompact to PascalCase", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              subagentStart: [{ command: "echo agent-start" }],
              subagentStop: [{ command: "echo agent-stop" }],
              preCompact: [{ command: "echo compact" }],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.SubagentStart).toBeDefined();
      expect(parsed.hooks.SubagentStart[0].hooks[0].command).toBe("echo agent-start");
      expect(parsed.hooks.SubagentStop).toBeDefined();
      expect(parsed.hooks.SubagentStop[0].hooks[0].command).toBe("echo agent-stop");
      expect(parsed.hooks.PreCompact).toBeDefined();
      expect(parsed.hooks.PreCompact[0].hooks[0].command).toBe("echo compact");
    });

    it("should convert postCompact to PostCompact with a trigger matcher", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              postCompact: [{ command: "echo post-compact", matcher: "auto" }],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.PostCompact).toBeDefined();
      expect(parsed.hooks.PostCompact[0].matcher).toBe("auto");
      expect(parsed.hooks.PostCompact[0].hooks[0].command).toBe("echo post-compact");
      expect(parsed.hooks.PreCompact).toBeUndefined();
    });

    it("should convert stopCancelled to Interrupt, forwarding the timeout as authored", async () => {
      // Codex ignores any `matcher` on Interrupt and caps command timeouts at
      // 3s; neither is enforced here, they are forwarded as authored.
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              stopCancelled: [{ command: "./scripts/on-interrupt.sh", timeout: 2 }],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.Interrupt).toBeDefined();
      expect(parsed.hooks.Interrupt[0].hooks[0]).toEqual({
        type: "command",
        command: "./scripts/on-interrupt.sh",
        timeout: 2,
      });
      expect(parsed.hooks.Stop).toBeUndefined();
      expect(parsed.hooks.StopCancelled).toBeUndefined();
    });

    it("should convert preModelInvocation/postModelInvocation to PreModelRequest/PostModelRequest", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preModelInvocation: [{ command: "./scripts/before-model.sh" }],
              postModelInvocation: [{ command: "./scripts/after-model.sh", timeout: 5 }],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.PreModelRequest[0].hooks[0]).toEqual({
        type: "command",
        command: "./scripts/before-model.sh",
      });
      expect(parsed.hooks.PostModelRequest[0].hooks[0]).toEqual({
        type: "command",
        command: "./scripts/after-model.sh",
        timeout: 5,
      });
    });

    it("should not prefix commands with a project dir variable", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [{ command: "./hooks/start.sh" }],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.SessionStart[0].hooks[0].command).toBe("./hooks/start.sh");
    });

    it("should process tool-specific overrides", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [{ command: "echo shared" }],
            },
            codexcli: {
              hooks: {
                sessionStart: [{ command: "echo override" }],
                stop: [{ command: "echo stop" }],
              },
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.SessionStart[0].hooks[0].command).toBe("echo override");
      expect(parsed.hooks.Stop[0].hooks[0].command).toBe("echo stop");
    });

    it("should support permissionRequest event with matcher", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              permissionRequest: [
                { command: ".rulesync/hooks/perm.sh", matcher: "Bash", timeout: 30 },
              ],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.PermissionRequest).toBeDefined();
      expect(parsed.hooks.PermissionRequest[0].matcher).toBe("Bash");
      expect(parsed.hooks.PermissionRequest[0].hooks[0].command).toBe(".rulesync/hooks/perm.sh");
      expect(parsed.hooks.PermissionRequest[0].hooks[0].type).toBe("command");
      expect(parsed.hooks.PermissionRequest[0].hooks[0].timeout).toBe(30);
    });

    it("should preserve apply_patch and MCP tool matchers on permissionRequest", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              permissionRequest: [
                { command: "./scripts/audit-patch.sh", matcher: "apply_patch" },
                { command: "./scripts/audit-mcp.sh", matcher: "mcp__fs__read" },
              ],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.PermissionRequest).toHaveLength(2);
      const byMatcher = Object.fromEntries(
        parsed.hooks.PermissionRequest.map((entry: { matcher: string }) => [entry.matcher, entry]),
      );
      expect(byMatcher.apply_patch.hooks[0].command).toBe("./scripts/audit-patch.sh");
      expect(byMatcher.mcp__fs__read.hooks[0].command).toBe("./scripts/audit-mcp.sh");
    });

    it("should not write config.toml as a side effect", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [{ command: "echo start" }],
            },
          }),
        }),
      );

      await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const { readFileContentOrNull } = await import("../../utils/file.js");
      const configContent = await readFileContentOrNull(join(testDir, ".codex", "config.toml"));
      expect(configContent).toBeNull();
    });

    it("should filter out non-command hook types", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [
                { type: "command", command: "echo start" },
                { type: "prompt", command: "summarize" },
              ],
              preToolUse: [{ type: "prompt", command: "review" }],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.SessionStart).toBeDefined();
      expect(parsed.hooks.SessionStart[0].hooks).toHaveLength(1);
      expect(parsed.hooks.SessionStart[0].hooks[0].type).toBe("command");
      expect(parsed.hooks.SessionStart[0].hooks[0].command).toBe("echo start");
      // preToolUse had only prompt hooks, so it should be excluded entirely
      expect(parsed.hooks.PreToolUse).toBeUndefined();
    });

    it("should emit mcp_tool hooks with server, tool, input, timeout and statusMessage", async () => {
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              postToolUse: [
                {
                  type: "mcp_tool",
                  matcher: "apply_patch",
                  server: "scanner",
                  tool: "scan_patch",
                  input: { patch: "${tool_input.command}" },
                  timeout: 30,
                  statusMessage: "Scanning edited files",
                },
              ],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.PostToolUse).toEqual([
        {
          matcher: "apply_patch",
          hooks: [
            {
              type: "mcp_tool",
              server: "scanner",
              tool: "scan_patch",
              input: { patch: "${tool_input.command}" },
              timeout: 30,
              statusMessage: "Scanning edited files",
            },
          ],
        },
      ]);
    });

    it("should drop command-only fields from mcp_tool hooks with a warning", async () => {
      const logger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              stop: [
                {
                  type: "mcp_tool",
                  server: "scanner",
                  tool: "summarize",
                  commandWindows: "scan.cmd",
                  async: true,
                },
              ],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
        logger,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.Stop[0].hooks[0]).toEqual({
        type: "mcp_tool",
        server: "scanner",
        tool: "summarize",
      });
      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      for (const field of ["commandWindows", "async"]) {
        expect(warnings.some((message) => message.includes(`"${field}"`))).toBe(true);
      }
    });

    it("should emit additionalContextLimit on mcp_tool hooks without a warning", async () => {
      // Codex accepts it on `mcp_tool` handlers since rust-v0.174.0
      // (openai/codex#63922), with a 1..=10000 range.
      const logger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [
                { type: "mcp_tool", server: "memory", tool: "recall", additionalContextLimit: 1 },
                {
                  type: "mcp_tool",
                  server: "memory",
                  tool: "recall_more",
                  additionalContextLimit: 10000,
                },
              ],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
        logger,
      });

      const hooks = JSON.parse(codexHooks.getFileContent()).hooks.SessionStart[0].hooks;
      expect(hooks[0].additionalContextLimit).toBe(1);
      expect(hooks[1].additionalContextLimit).toBe(10000);
      expect(logger.warn).not.toHaveBeenCalled();
      expect(codexHooks.toRulesyncHooks().getJson().hooks.sessionStart?.[0]).toEqual({
        type: "mcp_tool",
        server: "memory",
        tool: "recall",
        additionalContextLimit: 1,
      });
    });

    it("should round-trip includeWorkspaceRoots on command and mcp_tool hooks", async () => {
      const logger = createMockLogger();
      const mcp = { type: "mcp_tool", server: "guard", tool: "check" };
      const hooks = {
        preToolUse: [
          { type: "command", command: "guard.sh", includeWorkspaceRoots: true },
          { ...mcp, includeWorkspaceRoots: true },
        ],
        postToolUse: [{ type: "command", command: "post.sh", includeWorkspaceRoots: false }],
        stop: [{ type: "command", command: "stop.sh", async: true, includeWorkspaceRoots: true }],
        subagentStop: [{ ...mcp, includeWorkspaceRoots: true }],
      };
      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: new RulesyncHooks(
          createMockAiFileParams({ fileContent: JSON.stringify({ hooks }) }),
        ),
        validate: true,
        logger,
      });

      const written = JSON.parse(codexHooks.getFileContent()).hooks;
      expect(written.PreToolUse[0].hooks).toEqual(hooks.preToolUse);
      expect(written.PostToolUse[0].hooks).toEqual(hooks.postToolUse);
      expect(written.Stop[0].hooks).toEqual(hooks.stop);
      expect(written.SubagentStop[0].hooks).toEqual(hooks.subagentStop);
      expect(logger.warn).not.toHaveBeenCalled();
      expect(codexHooks.toRulesyncHooks().getJson().hooks).toEqual(hooks);
    });

    it("should drop includeWorkspaceRoots where Codex does not use it", async () => {
      const logger = createMockLogger();
      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: new RulesyncHooks(
          createMockAiFileParams({
            fileContent: JSON.stringify({
              hooks: {
                sessionStart: [{ command: "start.sh", includeWorkspaceRoots: true }],
                stop: [{ type: "prompt", prompt: "Done?", includeWorkspaceRoots: true }],
              },
            }),
          }),
        ),
        validate: true,
        logger,
      });

      const written = JSON.parse(codexHooks.getFileContent()).hooks;
      expect(written).toEqual({
        SessionStart: [{ hooks: [{ type: "command", command: "start.sh" }] }],
      });
      // The hooks processor warns about the skipped `prompt` hook itself.
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(String(logger.warn.mock.calls[0]?.[0])).toContain(
        'Dropping "includeWorkspaceRoots" from a "command" hook on "sessionStart"',
      );
    });

    it("should write an mcp_tool additionalContextLimit Codex clamps but warn about it", async () => {
      // On `mcp_tool` handlers Codex replaces `0` or a value above 10000 with
      // 10000 (and warns); on `command` handlers `0` is a valid value.
      const logger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionStart: [
                { type: "mcp_tool", server: "memory", tool: "zero", additionalContextLimit: 0 },
                { type: "mcp_tool", server: "memory", tool: "big", additionalContextLimit: 10001 },
                { command: "./scripts/zero.sh", additionalContextLimit: 0 },
              ],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
        logger,
      });

      const hooks = JSON.parse(codexHooks.getFileContent()).hooks.SessionStart[0].hooks;
      expect(
        hooks.map((hook: { additionalContextLimit?: number }) => hook.additionalContextLimit),
      ).toEqual([0, 10001, 0]);
      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain('"additionalContextLimit" 0 is outside the 1..=10000 range');
      expect(warnings[1]).toContain(
        '"additionalContextLimit" 10001 is outside the 1..=10000 range',
      );
      expect(warnings[1]).toContain("uses 10000 instead");
      expect(warnings[1]).toContain('A "mcp_tool" hook on Codex CLI "SessionStart"');
      expect(warnings[1]).toContain('range Codex accepts on "mcp_tool" hooks, so Codex warns');
    });

    it("should skip mcp_tool hooks Codex cannot load, keeping the rest of the file", async () => {
      const logger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [
                { type: "mcp_tool", tool: "scan" },
                { type: "mcp_tool", server: "scanner" },
                { type: "mcp_tool", server: "scanner", tool: "scan", input: { a: [1, null] } },
              ],
              stop: [{ type: "mcp_tool", server: "scanner", tool: "scan", input: { a: null } }],
              sessionStart: [{ command: "echo start" }],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
        logger,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.PreToolUse).toBeUndefined();
      expect(parsed.hooks.Stop).toBeUndefined();
      expect(parsed.hooks.SessionStart[0].hooks[0].command).toBe("echo start");
      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      const skipped = warnings.filter((message) => message.includes('Skipping a "mcp_tool" hook'));
      expect(skipped).toHaveLength(4);
      expect(skipped.every((message) => message.includes("whole hooks file"))).toBe(true);
    });

    it("should skip an mcp_tool hook with an empty server or tool as unresolvable", async () => {
      const logger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [
                { type: "mcp_tool", server: "", tool: "scan" },
                { type: "mcp_tool", server: "scanner", tool: "" },
              ],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
        logger,
      });

      expect(JSON.parse(codexHooks.getFileContent()).hooks.PreToolUse).toBeUndefined();
      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      const skipped = warnings.filter((message) => message.includes("can never resolve"));
      expect(skipped).toHaveLength(2);
      expect(skipped.some((message) => message.includes("whole hooks file"))).toBe(false);
    });

    it("should skip hooks whose timeout Codex cannot read as a non-negative integer", async () => {
      const logger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              preToolUse: [
                { type: "mcp_tool", server: "scanner", tool: "scan", timeout: 1.5 },
                { type: "mcp_tool", server: "scanner", tool: "scan", timeout: -1 },
                { command: "echo pre", timeout: 2.5 },
                { type: "mcp_tool", server: "scanner", tool: "kept", timeout: 0 },
              ],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
        logger,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.PreToolUse[0].hooks).toEqual([
        { type: "mcp_tool", server: "scanner", tool: "kept", timeout: 0 },
      ]);
      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      expect(warnings.filter((message) => message.includes('"timeout"'))).toHaveLength(3);
    });

    it("should warn that Codex skips mcp_tool hooks on SessionEnd", async () => {
      const logger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: {
              sessionEnd: [
                { type: "mcp_tool", server: "scanner", tool: "flush" },
                { type: "mcp_tool", server: "scanner", tool: "close" },
              ],
            },
          }),
        }),
      );

      const codexHooks = await CodexcliHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: true,
        logger,
      });

      const parsed = JSON.parse(codexHooks.getFileContent());
      expect(parsed.hooks.SessionEnd[0].hooks.map((h: { tool: string }) => h.tool)).toEqual([
        "flush",
        "close",
      ]);
      const sessionEndWarnings = logger.warn.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes('"SessionEnd"'));
      expect(sessionEndWarnings).toHaveLength(1);
      expect(sessionEndWarnings[0]).toContain("scanner/flush, scanner/close");
      expect(sessionEndWarnings[0]).toMatch(/^Codex skips "mcp_tool" hooks on "SessionEnd"/);
    });

    it("should keep an existing third-party command when preserveUnowned is set", async () => {
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(
        join(testDir, ".codex", "hooks.json"),
        JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  { type: "command", command: "echo start" },
                  { type: "command", command: "other-tool-hook codex-hook" },
                ],
              },
            ],
          },
        }),
      );

      const rulesyncHooks = new RulesyncHooks(
        createMockAiFileParams({
          fileContent: JSON.stringify({
            hooks: { sessionStart: [{ command: "echo start" }] },
          }),
        }),
      );

      const parsed = JSON.parse(
        (
          await CodexcliHooks.fromRulesyncHooks({
            outputRoot: testDir,
            rulesyncHooks,
            preserveUnowned: true,
            validate: true,
          })
        ).getFileContent(),
      );
      const commands = parsed.hooks.SessionStart[0].hooks.map(
        (handler: { command: string }) => handler.command,
      );
      expect(commands).toEqual(["echo start", "other-tool-hook codex-hook"]);
    });
  });

  describe("toRulesyncHooks", () => {
    it("should import SessionEnd along with commandWindows and statusMessage", () => {
      const codexHooks = new CodexcliHooks(
        createMockAiFileParams({
          relativeDirPath: ".codex",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            hooks: {
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: "command",
                      command: "./scripts/teardown.sh",
                      commandWindows: "powershell -File ./scripts/teardown.ps1",
                      statusMessage: "Saving notes",
                    },
                  ],
                },
              ],
            },
          }),
        }),
      );

      expect(codexHooks.toRulesyncHooks().getJson().hooks.sessionEnd?.[0]).toEqual({
        type: "command",
        command: "./scripts/teardown.sh",
        commandWindows: "powershell -File ./scripts/teardown.ps1",
        statusMessage: "Saving notes",
      });
    });

    it("should import additionalContextLimit and ignore a non-numeric one", () => {
      const codexHooks = new CodexcliHooks(
        createMockAiFileParams({
          relativeDirPath: ".codex",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            hooks: {
              SessionStart: [
                {
                  hooks: [
                    {
                      type: "command",
                      command: "./scripts/context.sh",
                      additionalContextLimit: 8000,
                    },
                    {
                      type: "command",
                      command: "./scripts/other.sh",
                      additionalContextLimit: "8000",
                    },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const imported = codexHooks.toRulesyncHooks().getJson().hooks.sessionStart;
      expect(imported?.[0]).toEqual({
        type: "command",
        command: "./scripts/context.sh",
        additionalContextLimit: 8000,
      });
      expect(imported?.[1]).toEqual({ type: "command", command: "./scripts/other.sh" });
    });

    it("should convert Codex CLI format to canonical format", () => {
      const codexHooks = new CodexcliHooks(
        createMockAiFileParams({
          relativeDirPath: ".codex",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            hooks: {
              SessionStart: [
                {
                  matcher: "init",
                  hooks: [
                    {
                      type: "command",
                      command: "echo start",
                      timeout: 1000,
                    },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const rulesyncHooks = codexHooks.toRulesyncHooks();
      const parsed = rulesyncHooks.getJson();

      expect(parsed.hooks.sessionStart).toBeDefined();
      expect(parsed.hooks.sessionStart?.[0]).toEqual({
        type: "command",
        command: "echo start",
        timeout: 1000,
        matcher: "init",
      });
    });

    it("should handle missing optional fields", () => {
      const codexHooks = new CodexcliHooks(
        createMockAiFileParams({
          relativeDirPath: ".codex",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            hooks: {
              Stop: [
                {
                  hooks: [{ command: "echo done" }],
                },
              ],
            },
          }),
        }),
      );

      const rulesyncHooks = codexHooks.toRulesyncHooks();
      const parsed = rulesyncHooks.getJson();

      expect(parsed.hooks.stop).toBeDefined();
      expect(parsed.hooks.stop?.[0]).toEqual({
        type: "command",
        command: "echo done",
      });
    });

    it("should convert PermissionRequest to canonical permissionRequest", () => {
      const codexHooks = new CodexcliHooks(
        createMockAiFileParams({
          relativeDirPath: ".codex",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            hooks: {
              PermissionRequest: [
                {
                  matcher: "Bash",
                  hooks: [
                    {
                      type: "command",
                      command: ".rulesync/hooks/perm.sh",
                    },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const rulesyncHooks = codexHooks.toRulesyncHooks();
      const parsed = rulesyncHooks.getJson();

      expect(parsed.hooks.permissionRequest).toBeDefined();
      expect(parsed.hooks.permissionRequest?.[0]).toEqual({
        type: "command",
        command: ".rulesync/hooks/perm.sh",
        matcher: "Bash",
      });
    });

    it("should convert SubagentStart, SubagentStop, and PreCompact to canonical names", () => {
      const codexHooks = new CodexcliHooks(
        createMockAiFileParams({
          relativeDirPath: ".codex",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            hooks: {
              SubagentStart: [{ hooks: [{ command: "echo agent-start" }] }],
              SubagentStop: [{ hooks: [{ command: "echo agent-stop" }] }],
              PreCompact: [{ hooks: [{ command: "echo compact" }] }],
            },
          }),
        }),
      );

      const rulesyncHooks = codexHooks.toRulesyncHooks();
      const parsed = rulesyncHooks.getJson();

      expect(parsed.hooks.subagentStart?.[0]?.command).toBe("echo agent-start");
      expect(parsed.hooks.subagentStop?.[0]?.command).toBe("echo agent-stop");
      expect(parsed.hooks.preCompact?.[0]?.command).toBe("echo compact");
    });

    it("should convert PostCompact to canonical postCompact preserving the trigger matcher", () => {
      const codexHooks = new CodexcliHooks(
        createMockAiFileParams({
          relativeDirPath: ".codex",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            hooks: {
              PostCompact: [{ matcher: "manual", hooks: [{ command: "echo post-compact" }] }],
            },
          }),
        }),
      );

      const rulesyncHooks = codexHooks.toRulesyncHooks();
      const parsed = rulesyncHooks.getJson();

      expect(parsed.hooks.postCompact?.[0]).toEqual({
        type: "command",
        command: "echo post-compact",
        matcher: "manual",
      });
    });

    it("should convert Interrupt to canonical stopCancelled", () => {
      const codexHooks = new CodexcliHooks(
        createMockAiFileParams({
          relativeDirPath: ".codex",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            hooks: {
              Interrupt: [{ hooks: [{ command: "./scripts/on-interrupt.sh", timeout: 2 }] }],
            },
          }),
        }),
      );

      const rulesyncHooks = codexHooks.toRulesyncHooks();
      const parsed = rulesyncHooks.getJson();

      expect(parsed.hooks.stopCancelled?.[0]).toEqual({
        type: "command",
        command: "./scripts/on-interrupt.sh",
        timeout: 2,
      });
      expect(parsed.hooks.stop).toBeUndefined();
    });

    it("should convert PreModelRequest/PostModelRequest to canonical preModelInvocation/postModelInvocation", () => {
      const codexHooks = new CodexcliHooks(
        createMockAiFileParams({
          relativeDirPath: ".codex",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            hooks: {
              PreModelRequest: [{ hooks: [{ command: "./scripts/before-model.sh" }] }],
              PostModelRequest: [{ hooks: [{ command: "./scripts/after-model.sh" }] }],
            },
          }),
        }),
      );

      const parsed = codexHooks.toRulesyncHooks().getJson();

      expect(parsed.hooks.preModelInvocation?.[0]).toEqual({
        type: "command",
        command: "./scripts/before-model.sh",
      });
      expect(parsed.hooks.postModelInvocation?.[0]).toEqual({
        type: "command",
        command: "./scripts/after-model.sh",
      });
    });

    it("should import mcp_tool hooks", () => {
      const codexHooks = new CodexcliHooks(
        createMockAiFileParams({
          relativeDirPath: ".codex",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            hooks: {
              PostToolUse: [
                {
                  matcher: "apply_patch",
                  hooks: [
                    {
                      type: "mcp_tool",
                      server: "scanner",
                      tool: "scan_patch",
                      input: { patch: "${tool_input.command}" },
                      timeout: 30,
                      statusMessage: "Scanning edited files",
                      additionalContextLimit: 6000,
                    },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const parsed = codexHooks.toRulesyncHooks().getJson();
      expect(parsed.hooks.postToolUse?.[0]).toEqual({
        type: "mcp_tool",
        server: "scanner",
        tool: "scan_patch",
        input: { patch: "${tool_input.command}" },
        timeout: 30,
        statusMessage: "Scanning edited files",
        additionalContextLimit: 6000,
        matcher: "apply_patch",
      });
    });

    it("should read onFailure back as failClosed", () => {
      const logger = createMockLogger();
      const codexHooks = new CodexcliHooks(
        createMockAiFileParams({
          relativeDirPath: ".codex",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  matcher: "Bash",
                  hooks: [
                    { type: "command", command: "./block.sh", onFailure: "block" },
                    { type: "command", command: "./continue.sh", onFailure: "continue" },
                    { type: "command", command: "./typo.sh", onFailure: "Block" },
                    { type: "command", command: "./bg.sh", async: true, onFailure: "block" },
                    { type: "mcp_tool", server: "policy", tool: "check", onFailure: "block" },
                  ],
                },
              ],
            },
          }),
        }),
      );

      const parsed = codexHooks.toRulesyncHooks({ logger }).getJson();
      const [block, cont, typo, background, mcpTool] = parsed.hooks.preToolUse ?? [];
      expect(block?.failClosed).toBe(true);
      expect(cont?.failClosed).toBe(false);
      expect(typo).not.toHaveProperty("failClosed");
      expect(background).not.toHaveProperty("failClosed");
      expect(background?.async).toBe(true);
      expect(mcpTool?.failClosed).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"Block" is not a value this tool documents for it'),
      );
    });

    it("should ignore invalid entries", () => {
      const codexHooks = new CodexcliHooks(
        createMockAiFileParams({
          relativeDirPath: ".codex",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            hooks: {
              SessionStart: "invalid",
              Stop: ["invalid", { hooks: "invalid" }],
            },
          }),
        }),
      );

      const rulesyncHooks = codexHooks.toRulesyncHooks();
      const parsed = rulesyncHooks.getJson();

      expect(parsed.hooks.sessionStart).toBeUndefined();
      expect(parsed.hooks.stop).toBeUndefined();
    });
  });

  describe("fromFile", () => {
    it("should load from .codex/hooks.json when it exists", async () => {
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(
        join(testDir, ".codex", "hooks.json"),
        JSON.stringify({
          hooks: {
            SessionStart: [{ hooks: [{ type: "command", command: "echo start" }] }],
          },
        }),
      );

      const codexHooks = await CodexcliHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(codexHooks).toBeInstanceOf(CodexcliHooks);
      const content = codexHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks.SessionStart).toHaveLength(1);
    });

    it("should initialize empty hooks when hooks.json does not exist", async () => {
      const codexHooks = await CodexcliHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(codexHooks).toBeInstanceOf(CodexcliHooks);
      const content = codexHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks).toEqual({});
    });

    it("should append the hooks declared inline under [hooks] in config.toml", async () => {
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(
        join(testDir, ".codex", "hooks.json"),
        JSON.stringify({
          hooks: {
            SessionStart: [{ hooks: [{ type: "command", command: "echo from-json" }] }],
          },
        }),
      );
      await writeFileContent(
        join(testDir, ".codex", "config.toml"),
        [
          "[[hooks.SessionStart]]",
          "[[hooks.SessionStart.hooks]]",
          'type = "command"',
          'command = "echo from-toml"',
          "",
          "[[hooks.PreToolUse]]",
          'matcher = "^Bash$"',
          "[[hooks.PreToolUse.hooks]]",
          'type = "command"',
          'command = "./check.sh"',
          "timeout = 30",
          "",
          '[hooks.state."hash"]',
          "trusted = true",
          "",
        ].join("\n"),
      );
      const logger = createMockLogger();

      const codexHooks = await CodexcliHooks.fromFile({ outputRoot: testDir, logger });

      const imported = JSON.parse(codexHooks.toRulesyncHooks().getFileContent());
      expect(imported.hooks.sessionStart.map((hook: { command: string }) => hook.command)).toEqual([
        "echo from-json",
        "echo from-toml",
      ]);
      expect(imported.hooks.preToolUse).toEqual([
        { type: "command", command: "./check.sh", matcher: "^Bash$", timeout: 30 },
      ]);
      expect(JSON.stringify(imported)).not.toContain("state");
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("declared inline under [hooks]"),
      );
    });

    it("should read inline [hooks] when there is no hooks.json", async () => {
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(
        join(testDir, ".codex", "config.toml"),
        '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "echo stop"\n',
      );

      const codexHooks = await CodexcliHooks.fromFile({ outputRoot: testDir });

      const imported = JSON.parse(codexHooks.toRulesyncHooks().getFileContent());
      expect(imported.hooks.stop).toEqual([{ type: "command", command: "echo stop" }]);
    });

    it("should ignore a config.toml that holds only hook trust state or is not valid TOML", async () => {
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(
        join(testDir, ".codex", "config.toml"),
        '[hooks.state."hash"]\ntrusted = true\n',
      );
      const logger = createMockLogger();

      const stateOnly = await CodexcliHooks.fromFile({ outputRoot: testDir, logger });
      expect(JSON.parse(stateOnly.getFileContent())).toEqual({ hooks: {} });
      expect(logger.info).not.toHaveBeenCalled();

      await writeFileContent(join(testDir, ".codex", "config.toml"), "[hooks");
      const invalid = await CodexcliHooks.fromFile({ outputRoot: testDir, logger });
      expect(JSON.parse(invalid.getFileContent())).toEqual({ hooks: {} });
    });
  });

  describe("isDeletable", () => {
    it("should return true", () => {
      const hooks = new CodexcliHooks(
        createMockAiFileParams({
          relativeDirPath: ".codex",
          relativeFilePath: "hooks.json",
        }),
      );
      expect(hooks.isDeletable()).toBe(true);
    });
  });

  describe("forDeletion", () => {
    it("should create instance with empty hooks", () => {
      const hooks = CodexcliHooks.forDeletion({
        relativeDirPath: ".codex",
        relativeFilePath: "hooks.json",
      });
      const parsed = JSON.parse(hooks.getFileContent());
      expect(parsed.hooks).toEqual({});
    });
  });
});

describe("CodexcliConfigToml", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  it("should not force-write [features] hooks = true (hooks are GA/default-on)", async () => {
    const configToml = await CodexcliConfigToml.fromOutputRoot({ outputRoot: testDir });
    expect(configToml.getFileContent()).not.toContain("hooks = true");
    expect(configToml.getFileContent()).not.toContain("codex_hooks");
  });

  it("should preserve existing config.toml content", async () => {
    await ensureDir(join(testDir, ".codex"));
    await writeFileContent(
      join(testDir, ".codex", "config.toml"),
      '[mcp_servers.myserver]\ncommand = "node"\n',
    );

    const configToml = await CodexcliConfigToml.fromOutputRoot({ outputRoot: testDir });
    const content = configToml.getFileContent();
    expect(content).not.toContain("hooks = true");
    expect(content).not.toContain("codex_hooks");
    expect(content).toContain("mcp_servers");
    expect(content).toContain("myserver");
  });

  it("should preserve existing [features] values without adding hooks = true", async () => {
    await ensureDir(join(testDir, ".codex"));
    await writeFileContent(join(testDir, ".codex", "config.toml"), "[features]\nverbose = true\n");

    const configToml = await CodexcliConfigToml.fromOutputRoot({ outputRoot: testDir });
    const content = configToml.getFileContent();
    expect(content).not.toContain("hooks = true");
    expect(content).toContain("verbose = true");
  });

  it("should not strip a user-set [features] hooks = true value", async () => {
    await ensureDir(join(testDir, ".codex"));
    await writeFileContent(
      join(testDir, ".codex", "config.toml"),
      "[features]\nhooks = true\nverbose = true\n",
    );

    const configToml = await CodexcliConfigToml.fromOutputRoot({ outputRoot: testDir });
    const content = configToml.getFileContent();
    expect(content).toContain("hooks = true");
    expect(content).toContain("verbose = true");
  });

  it("should remove deprecated codex_hooks without adding hooks = true", async () => {
    await ensureDir(join(testDir, ".codex"));
    await writeFileContent(
      join(testDir, ".codex", "config.toml"),
      "[features]\ncodex_hooks = true\nverbose = true\n",
    );

    const configToml = await CodexcliConfigToml.fromOutputRoot({ outputRoot: testDir });
    const content = configToml.getFileContent();
    expect(content).not.toContain("hooks = true");
    expect(content).toContain("verbose = true");
    expect(content).not.toContain("codex_hooks");
  });

  it("should throw a readable error when existing config.toml is invalid", async () => {
    await ensureDir(join(testDir, ".codex"));
    await writeFileContent(join(testDir, ".codex", "config.toml"), "[features");

    await expect(CodexcliConfigToml.fromOutputRoot({ outputRoot: testDir })).rejects.toThrow(
      "Failed to parse existing Codex CLI config",
    );
  });

  it("should warn, and keep the table, when config.toml declares hooks inline", async () => {
    await ensureDir(join(testDir, ".codex"));
    await writeFileContent(
      join(testDir, ".codex", "config.toml"),
      '[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "./check.sh"\n',
    );
    const logger = createMockLogger();

    const configToml = await CodexcliConfigToml.fromOutputRoot({ outputRoot: testDir, logger });

    expect(configToml.getFileContent()).toContain("./check.sh");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("declares hooks inline under [hooks] (PreToolUse)"),
    );
  });

  it("should not warn about [hooks.state], which holds hook trust state rather than hooks", async () => {
    await ensureDir(join(testDir, ".codex"));
    await writeFileContent(
      join(testDir, ".codex", "config.toml"),
      '[hooks.state."hash"]\ntrusted = true\n',
    );
    const logger = createMockLogger();

    await CodexcliConfigToml.fromOutputRoot({ outputRoot: testDir, logger });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should set correct file paths", async () => {
    const configToml = await CodexcliConfigToml.fromOutputRoot({ outputRoot: testDir });
    expect(configToml.getRelativeDirPath()).toBe(".codex");
    expect(configToml.getRelativeFilePath()).toBe("config.toml");
  });
});
