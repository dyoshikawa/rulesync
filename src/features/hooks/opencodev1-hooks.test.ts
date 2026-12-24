// cspell:ignore todoread -- OpenCode tool id
import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { Opencodev1Hooks } from "./opencodev1-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

/** The matcher regexes a generated plugin embeds, compiled in source order. */
function embeddedMatchers(content: string): RegExp[] {
  return [...content.matchAll(/new RegExp\(("(?:[^"\\]|\\.)*")\)/g)].map(
    ([, literal]) => new RegExp(JSON.parse(literal ?? '""') as string),
  );
}

describe("Opencodev1Hooks", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  describe("getSettablePaths", () => {
    it("should return .opencode/plugins and rulesync-hooks.js", () => {
      const paths = Opencodev1Hooks.getSettablePaths();
      expect(paths).toEqual({
        relativeDirPath: join(".opencode", "plugins"),
        relativeFilePath: "rulesync-hooks.js",
      });
    });

    it("should return .config/opencode/plugins for global mode", () => {
      const paths = Opencodev1Hooks.getSettablePaths({ global: true });
      expect(paths).toEqual({
        relativeDirPath: join(".config", "opencode", "plugins"),
        relativeFilePath: "rulesync-hooks.js",
      });
    });
  });

  describe("fromRulesyncHooks", () => {
    it("warns about a failClosed the V1 plugin ignores where it changes the outcome", () => {
      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [{ command: "guard.sh", failClosed: true }],
            // A V1-only event: OpenCode V2 has no `file.edited`.
            afterFileEdit: [{ command: "format.sh", failClosed: true }],
            // A V2-only event the V1 plugin never emits, so nothing is ignored.
            postToolUseFailure: [{ command: "report.sh", failClosed: true }],
            sessionStart: [{ command: "init.sh", failClosed: false }],
            // Hooks that run before their action always block on a failure, so only `false` is ignored.
            beforeShellExecution: [
              { command: "shell-guard.sh", failClosed: true },
              { command: "shell-audit.sh", failClosed: false },
            ],
            beforeSubmitPrompt: [{ command: "prompt-guard.sh", failClosed: false }],
          },
          opencodev1: { hooks: { stop: [{ command: "audit.sh", failClosed: true }] } },
        }),
        validate: false,
      });

      Opencodev1Hooks.fromRulesyncHooks({ outputRoot: testDir, rulesyncHooks, logger });

      expect(warnSpy.mock.calls).toEqual([
        [
          'failClosed on "afterFileEdit" hook will be ignored — the generated OpenCode V1 plugin only supports failClosed on preToolUse',
        ],
        [
          'failClosed: false on "beforeShellExecution" hook will be ignored — the generated OpenCode V1 plugin always blocks the action when this hook fails or times out, and only supports failClosed on preToolUse',
        ],
        [
          'failClosed: false on "beforeSubmitPrompt" hook will be ignored — the generated OpenCode V1 plugin always blocks the action when this hook fails or times out, and only supports failClosed on preToolUse',
        ],
        [
          'failClosed on "stop" hook will be ignored — the generated OpenCode V1 plugin only supports failClosed on preToolUse',
        ],
      ]);
      // A dropped `false` is the plugin's own behavior there, so it is not warned about.
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('"sessionStart"'));
    });

    it("should gate shell events on the bash tool inside the named hooks", () => {
      const config = {
        version: 1,
        hooks: {
          beforeShellExecution: [{ type: "command", command: "pre-shell.sh" }],
          afterShellExecution: [{ type: "command", command: "post-shell.sh" }],
          preToolUse: [{ type: "command", command: "pre-tool.sh", matcher: "bash|edit" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        relativeDirPath: ".rulesync",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
      });

      const content = Opencodev1Hooks.fromRulesyncHooks({
        rulesyncHooks,
      }).getFileContent();

      // Both shell events land in the named tool.execute.* hooks with an
      // implicit bash gate, alongside the matcher-driven preToolUse handler.
      // The preToolUse handler receives the stdin payload, so the before hook
      // also takes `output` (the tool arguments).
      expect(content).toContain('"tool.execute.before": async (input, output) =>');
      expect(content).toContain('"tool.execute.after": async (input) =>');
      const gateCount = content.split('if (input.tool === "bash")').length - 1;
      expect(gateCount).toBe(2);
      expect(content).toContain("pre-shell.sh");
      expect(content).toContain("post-shell.sh");
      expect(content).toContain("pre-tool.sh");
      expect(content).not.toContain("command.executed");
    });

    it("should filter shared hooks to OpenCode-supported events only", () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
          stop: [{ command: ".rulesync/hooks/audit.sh" }],
          afterFileEdit: [{ command: "format.sh" }],
          afterShellExecution: [{ command: "post-shell.sh" }],
          permissionRequest: [{ command: "perm-check.sh" }],
          // sessionEnd has no OpenCode equivalent
          sessionEnd: [{ command: "session-end.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const opencodeHooks = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = opencodeHooks.getFileContent();

      // Generic events should be in the event handler with event.type checks
      expect(content).toContain('event.type === "session.created"');
      expect(content).toContain(".rulesync/hooks/session-start.sh");
      expect(content).toContain('event.type === "session.idle"');
      expect(content).toContain(".rulesync/hooks/audit.sh");
      expect(content).toContain('event.type === "file.edited"');
      expect(content).toContain("format.sh");
      // afterShellExecution is a bash-gated named hook, not the slash-command
      // event `command.executed` it was once (wrongly) mapped to.
      expect(content).not.toContain("command.executed");
      expect(content).toContain('if (input.tool === "bash")');
      expect(content).toContain("post-shell.sh");

      // permissionRequest maps to generic event permission.asked
      expect(content).toContain('event.type === "permission.asked"');
      expect(content).toContain("perm-check.sh");

      // Unsupported events should not appear
      expect(content).not.toContain("session-end.sh");
    });

    it("emits the compaction, error and file-watcher events", () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            postCompact: [{ command: "after-compact.sh" }],
            afterError: [{ command: "on-error.sh" }],
            fileChanged: [{ command: "on-change.sh" }],
            // A named `(input, output)` hook, not an `event.type` dispatch.
            preCompact: [{ command: "before-compact.sh" }],
          },
        }),
        validate: false,
      });

      const content = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      }).getFileContent();

      expect(content).toContain('event.type === "session.compacted"');
      expect(content).toContain("after-compact.sh");
      expect(content).toContain('event.type === "session.error"');
      expect(content).toContain("on-error.sh");
      expect(content).toContain('event.type === "file.watcher.updated"');
      expect(content).toContain("on-change.sh");

      expect(content).toContain('"experimental.session.compacting": async (input) => {');
      expect(content).toContain("before-compact.sh");
      expect(content).not.toContain('event.type === "experimental.session.compacting"');
    });

    it("emits the toast, rejected-permission and chat-message events", () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            notification: [{ command: "notify.sh" }],
            permissionDenied: [{ command: "on-deny.sh" }],
            beforeSubmitPrompt: [{ command: "pre-prompt.sh" }],
          },
        }),
        validate: false,
      });

      const content = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      }).getFileContent();

      expect(content).toContain('event.type === "tui.toast.show"');
      expect(content).toContain("notify.sh");

      // permission.replied fires for every reply, so the handler is gated on a
      // rejecting one.
      expect(content).toContain('event.type === "permission.replied"');
      expect(content).toContain('if (event.properties.reply === "reject") {');
      expect(content).toContain("on-deny.sh");

      // chat.message is a named `(input, output)` hook, not a dispatch.
      expect(content).toContain('"chat.message": async (input) => {');
      expect(content).toContain("pre-prompt.sh");
      expect(content).not.toContain('event.type === "chat.message"');

      // The gate is composed into the emitted `if`, so make sure the result is
      // still syntactically valid JavaScript.
      execFileSync("node", ["--input-type=module", "--check"], {
        input: content,
      });
    });

    it("drops a matcher on the toast and rejected-permission events", () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            notification: [{ command: "notify.sh", matcher: "idle" }],
            permissionDenied: [{ command: "on-deny.sh", matcher: "bash" }],
          },
        }),
        validate: false,
      });

      const content = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      }).getFileContent();

      // Generic `event.type` dispatches expose no matchable subject, so a
      // matcher-carrying definition is skipped rather than run unconditionally.
      expect(content).not.toContain("notify.sh");
      expect(content).not.toContain("on-deny.sh");
      expect(content).not.toContain("new RegExp");
    });

    it("drops a matcher on the chat-message hook, which has nothing to match on", () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            beforeSubmitPrompt: [{ command: "pre-prompt.sh", matcher: "deploy" }],
          },
        }),
        validate: false,
      });

      const content = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      }).getFileContent();

      expect(content).not.toContain("pre-prompt.sh");
      expect(content).not.toContain("new RegExp");
    });

    it("drops a matcher on the compaction hook, which has nothing to match on", () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preCompact: [{ command: "before-compact.sh", matcher: "Edit" }],
          },
        }),
        validate: false,
      });

      const content = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      }).getFileContent();

      // `input.tool` does not exist on a compaction hook's input, so the
      // matcher cannot be honored; the definition is skipped (the processor
      // warns "Skipped matcher hook(s)") rather than run unconditionally.
      expect(content).not.toContain("before-compact.sh");
      expect(content).not.toContain("input.tool");
    });

    it("emits the session-deleted, slash-command and model-request events", () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            sessionDelete: [{ command: "on-delete.sh" }],
            userPromptExpansion: [
              { command: "any-command.sh" },
              { command: "deploy-command.sh", matcher: "^deploy$" },
            ],
            preModelInvocation: [{ command: "pre-model.sh" }],
          },
        }),
        validate: false,
      });

      const content = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      }).getFileContent();

      expect(content).toContain('event.type === "session.deleted"');
      expect(content).toContain("on-delete.sh");

      // command.execute.before is a named hook whose matcher is tested
      // against the slash command name.
      expect(content).toContain('"command.execute.before": async (input) => {');
      expect(content).toContain("any-command.sh");
      expect(content).toContain('const __re = new RegExp("^deploy$");');
      expect(content).toContain("if (__re.test(input.command)) {");
      expect(content).toContain("deploy-command.sh");
      expect(content).not.toContain('event.type === "command.execute.before"');

      // chat.params is a named hook fired before every LLM request.
      expect(content).toContain('"chat.params": async (input) => {');
      expect(content).toContain("pre-model.sh");
      expect(content).not.toContain('event.type === "chat.params"');

      execFileSync("node", ["--input-type=module", "--check"], {
        input: content,
      });
    });

    it("drops a matcher on the model-request hook, which has nothing to match on", () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preModelInvocation: [{ command: "pre-model.sh", matcher: "build" }],
          },
        }),
        validate: false,
      });

      const content = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      }).getFileContent();

      expect(content).not.toContain("pre-model.sh");
      expect(content).not.toContain("new RegExp");
    });

    it("should generate tool event handlers with matcher support", () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            {
              type: "command",
              command: ".rulesync/hooks/lint.sh",
              matcher: "Write|Edit",
            },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const opencodeHooks = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = opencodeHooks.getFileContent();
      expect(content).toContain('"tool.execute.before"');
      expect(content).toContain("input.tool");
      expect(content).toContain('new RegExp("^(?:write|edit)$")');
      expect(content).toContain(".rulesync/hooks/lint.sh");
    });

    it("should normalize only bare wildcard matcher to regex match-all pattern", () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            { type: "command", command: "all-tools.sh", matcher: "*" },
            { type: "command", command: "read-tools.sh", matcher: "Read*" },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const opencodeHooks = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = opencodeHooks.getFileContent();
      expect(content).toContain('new RegExp(".*")');
      expect(content).toContain('new RegExp("read*")');
      expect(content).toContain("all-tools.sh");
      expect(content).toContain("read-tools.sh");
    });

    it("should generate tool event handlers without matcher when not specified", () => {
      const config = {
        version: 1,
        hooks: {
          postToolUse: [{ type: "command", command: ".rulesync/hooks/post-tool.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const opencodeHooks = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = opencodeHooks.getFileContent();
      expect(content).toContain('"tool.execute.after"');
      expect(content).toContain(".rulesync/hooks/post-tool.sh");
      // Should not contain matcher logic
      expect(content).not.toContain(".test(input.tool)");
    });

    it("should skip prompt-type hooks", () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [
            { type: "command", command: ".rulesync/hooks/session-start.sh" },
            { type: "prompt", prompt: "Remember to use TypeScript" },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const opencodeHooks = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = opencodeHooks.getFileContent();
      // sessionStart is a generic event, routed through event handler
      expect(content).toContain('event.type === "session.created"');
      expect(content).toContain(".rulesync/hooks/session-start.sh");
      expect(content).not.toContain("Remember to use TypeScript");
    });

    it("should merge config.opencodev1.hooks on top of shared hooks", () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "shared.sh" }],
        },
        opencodev1: {
          hooks: {
            sessionStart: [{ type: "command", command: "opencode-override.sh" }],
            stop: [{ command: "opencode-only.sh" }],
          },
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const opencodeHooks = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = opencodeHooks.getFileContent();
      expect(content).toContain("opencode-override.sh");
      expect(content).not.toContain("shared.sh");
      expect(content).toContain("opencode-only.sh");
    });

    it("should handle empty hooks config", () => {
      const config = {
        version: 1,
        hooks: {},
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const opencodeHooks = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      expect(opencodeHooks.getFileContent()).toBe(
        [
          "export const RulesyncHooksPlugin = async ({ $ }) => {",
          "  return {",
          "  };",
          "};",
          "",
        ].join("\n"),
      );
    });

    it("should embed ${} in commands as authored", () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "echo ${HOME}" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const opencodeHooks = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = opencodeHooks.getFileContent();
      // A plain string literal: `${}` needs no escaping, and the shell would see any
      expect(content).toContain('command: "echo ${HOME}"');
    });

    it("should handle multiple handlers for the same event", () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            { type: "command", command: "lint.sh", matcher: "Write" },
            { type: "command", command: "format.sh", matcher: "Edit" },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const opencodeHooks = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = opencodeHooks.getFileContent();
      expect(content).toContain("lint.sh");
      expect(content).toContain("format.sh");
      expect(content).toContain('new RegExp("^(?:write)$")');
      expect(content).toContain('new RegExp("^(?:edit)$")');
    });

    it("should generate valid block-scoped regex declarations for multiple matcher handlers", () => {
      const config = {
        version: 1,
        hooks: {
          postToolUse: [
            { type: "command", command: "audit-read.sh", matcher: "Read" },
            { type: "command", command: "audit-write.sh", matcher: "Write" },
            { type: "command", command: "audit-edit.sh", matcher: "Edit" },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const opencodeHooks = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = opencodeHooks.getFileContent();
      expect(content).toContain(
        [
          "      {",
          '        const __re = new RegExp("^(?:read)$");',
          "        if (__re.test(input.tool)) {",
          '          await __rulesyncRunHook({ label: "postToolUse", command: "audit-read.sh", input: __rulesyncPostToolUseInput(), blocking: false, seconds: 600 });',
          "        }",
          "      }",
        ].join("\n"),
      );
      expect(content).toContain(
        [
          "      {",
          '        const __re = new RegExp("^(?:write)$");',
          "        if (__re.test(input.tool)) {",
          '          await __rulesyncRunHook({ label: "postToolUse", command: "audit-write.sh", input: __rulesyncPostToolUseInput(), blocking: false, seconds: 600 });',
          "        }",
          "      }",
        ].join("\n"),
      );
      expect(content).toContain(
        [
          "      {",
          '        const __re = new RegExp("^(?:edit)$");',
          "        if (__re.test(input.tool)) {",
          '          await __rulesyncRunHook({ label: "postToolUse", command: "audit-edit.sh", input: __rulesyncPostToolUseInput(), blocking: false, seconds: 600 });',
          "        }",
          "      }",
        ].join("\n"),
      );

      execFileSync("node", ["--input-type=module", "--check"], {
        input: content,
      });
    });

    it("should throw on invalid regex in matcher", () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ type: "command", command: "lint.sh", matcher: "[invalid" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      expect(() =>
        Opencodev1Hooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks,
          validate: false,
        }),
      ).toThrow("Invalid regex pattern in hook matcher");
    });

    it("should strip newline characters from matcher", () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ type: "command", command: "lint.sh", matcher: "Write\n|Edit\r" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const opencodeHooks = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = opencodeHooks.getFileContent();
      expect(content).toContain('new RegExp("^(?:write|edit)$")');
      // The matcher itself should not contain newline/CR (they were stripped)
      expect(content).not.toMatch(/\/write\n/);
      expect(content).not.toMatch(/edit\r/);
    });

    it("should strip NUL byte from matcher", () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ type: "command", command: "lint.sh", matcher: "Write\0|Edit" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const opencodeHooks = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = opencodeHooks.getFileContent();
      expect(content).toContain('new RegExp("^(?:write|edit)$")');
    });

    it("should escape double quotes in matcher", () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ type: "command", command: "lint.sh", matcher: 'Write"||true||"' }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const opencodeHooks = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = opencodeHooks.getFileContent();
      // Double quotes should be escaped in the RegExp string
      expect(content).toContain('new RegExp("write\\"||true||\\"")');
      // Should not contain unescaped double quotes that would break the JS string
      expect(content).not.toContain('new RegExp("write"');
    });

    it("translates canonical tool names in tool matchers to OpenCode 1.x tool ids", () => {
      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [
              { command: "guard.sh", matcher: "Read|Edit|Write" },
              { command: "shell.sh", matcher: "^Bash$" },
              { command: "partial.sh", matcher: "\\bRead\\b|ReadFile" },
              { command: "multi-1.sh", matcher: "Edit|MultiEdit" },
              { command: "multi-2.sh", matcher: "Edit|MultiEdit" },
            ],
            // The slash command name is not a tool name, so it stays as written.
            userPromptExpansion: [{ command: "deploy.sh", matcher: "Deploy" }],
          },
          opencodev1: { hooks: { postToolUse: [{ command: "fmt.sh", matcher: "Edit" }] } },
        }),
        validate: false,
      });

      const content = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      }).getFileContent();

      expect(content).toContain('new RegExp("^(?:read|edit|write)$")');
      expect(content).toContain('new RegExp("^bash$")');
      expect(content).toContain('new RegExp("\\\\bread\\\\b|ReadFile")');
      expect(content).toContain('new RegExp("^(?:edit|MultiEdit)$")');
      expect(content).toContain('new RegExp("^(?:edit)$")');
      expect(content).toContain('new RegExp("Deploy")');
      // One warning per distinct matcher, not per hook; none for the slash command.
      expect(warnSpy.mock.calls).toEqual([
        [expect.stringContaining('"ReadFile" in the "preToolUse" matcher')],
        [expect.stringContaining('"MultiEdit" in the "preToolUse" matcher')],
      ]);
      expect(warnSpy.mock.calls[1]?.[0]).toContain("OpenCode V1 matches hook matchers");
      expect(warnSpy.mock.calls[1]?.[0]).toContain("is not translated by rulesync");
    });

    it("anchors translated plain-name matchers so they match whole tool names only", () => {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [
              { command: "write.sh", matcher: "Write" },
              { command: "files.sh", matcher: "Read|Edit|Write" },
              { command: "regex.sh", matcher: "^Wr" },
            ],
          },
        }),
        validate: false,
      });

      const content = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      }).getFileContent();

      const [write, files, regex] = embeddedMatchers(content);
      expect(write?.test("write")).toBe(true);
      expect(write?.test("todowrite")).toBe(false);
      expect(["read", "edit", "write"].every((tool) => files?.test(tool))).toBe(true);
      expect(["todoread", "todowrite", "multiedit"].some((tool) => files?.test(tool))).toBe(false);
      // A regex-style matcher is written as-is.
      expect(regex?.source).toBe("^Wr");
    });

    it("should escape backslashes in matcher for JS string embedding", () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ type: "command", command: "lint.sh", matcher: "\\bWrite\\b" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const opencodeHooks = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = opencodeHooks.getFileContent();
      // \b should be double-escaped for embedding in a JS double-quoted string
      expect(content).toContain('new RegExp("\\\\bwrite\\\\b")');
    });

    it("should embed backticks in commands as authored", () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "echo `date`" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const opencodeHooks = Opencodev1Hooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = opencodeHooks.getFileContent();
      // A plain string literal: backticks need no escaping, and the shell would see any
      expect(content).toContain('command: "echo `date`"');
    });
  });

  describe("toRulesyncHooks", () => {
    it("should throw because OpenCode hooks cannot be converted back", () => {
      const opencodeHooks = new Opencodev1Hooks({
        outputRoot: testDir,
        relativeDirPath: join(".opencode", "plugins"),
        relativeFilePath: "rulesync-hooks.js",
        fileContent: "export const Plugin = async ({ $ }) => { return {} }",
        validate: false,
      });

      expect(() => opencodeHooks.toRulesyncHooks()).toThrow(
        "Not implemented because OpenCode hooks are generated as a plugin file.",
      );
    });
  });

  describe("fromFile", () => {
    it("should load from .opencode/plugins/rulesync-hooks.js", async () => {
      const pluginsDir = join(testDir, ".opencode", "plugins");
      await ensureDir(pluginsDir);
      const content = [
        "export const RulesyncHooksPlugin = async ({ $ }) => {",
        "  return {}",
        "}",
      ].join("\n");
      await writeFileContent(join(pluginsDir, "rulesync-hooks.js"), content);

      const opencodeHooks = await Opencodev1Hooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(opencodeHooks).toBeInstanceOf(Opencodev1Hooks);
      expect(opencodeHooks.getFileContent()).toBe(content);
    });
  });

  describe("forDeletion", () => {
    it("should return Opencodev1Hooks instance with empty content for deletion", () => {
      const hooks = Opencodev1Hooks.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".opencode", "plugins"),
        relativeFilePath: "rulesync-hooks.js",
      });
      expect(hooks).toBeInstanceOf(Opencodev1Hooks);
      expect(hooks.getFileContent()).toBe("");
    });
  });

  describe("isDeletable", () => {
    it("should return true (plugin file is standalone and deletable)", () => {
      const hooks = new Opencodev1Hooks({
        outputRoot: testDir,
        relativeDirPath: join(".opencode", "plugins"),
        relativeFilePath: "rulesync-hooks.js",
        fileContent: "",
        validate: false,
      });
      expect(hooks.isDeletable()).toBe(true);
    });
  });
});
