import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { KiloHooks } from "./kilo-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

describe("KiloHooks", () => {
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
    it("should return .kilo/plugins and rulesync-hooks.js", () => {
      const paths = KiloHooks.getSettablePaths();
      expect(paths).toEqual({
        relativeDirPath: join(".kilo", "plugins"),
        relativeFilePath: "rulesync-hooks.js",
      });
    });

    it("should return .config/kilo/plugins for global mode", () => {
      const paths = KiloHooks.getSettablePaths({ global: true });
      expect(paths).toEqual({
        relativeDirPath: join(".config", "kilo", "plugins"),
        relativeFilePath: "rulesync-hooks.js",
      });
    });
  });

  describe("fromRulesyncHooks", () => {
    it("warns that a failClosed: true is ignored on every event but preToolUse", () => {
      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [{ command: "guard.sh", failClosed: false }],
            sessionStart: [{ command: "init.sh", failClosed: true }],
            postToolUse: [{ command: "format.sh", failClosed: false }],
            stop: [{ command: "shared-audit.sh", failClosed: false }],
          },
          // The tool-scoped override replaces the shared list for its event.
          kilo: { hooks: { stop: [{ command: "audit.sh", failClosed: true }] } },
        }),
        validate: false,
      });

      KiloHooks.fromRulesyncHooks({ outputRoot: testDir, rulesyncHooks, logger });

      expect(warnSpy.mock.calls).toEqual([
        [
          'failClosed on "sessionStart" hook will be ignored — the generated Kilo Code plugin only supports failClosed on preToolUse',
        ],
        [
          'failClosed on "stop" hook will be ignored — the generated Kilo Code plugin only supports failClosed on preToolUse',
        ],
      ]);
      // A dropped `false` is the plugin's own behavior there, so it is not warned about.
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('"postToolUse"'));
    });

    it("should filter shared hooks to Kilo-supported events only", () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
          stop: [{ command: ".rulesync/hooks/audit.sh" }],
          afterFileEdit: [{ command: "format.sh" }],
          afterShellExecution: [{ command: "post-shell.sh" }],
          permissionRequest: [{ command: "perm-check.sh" }],
          // sessionEnd has no Kilo equivalent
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

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = kiloHooks.getFileContent();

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

    it("emits the rejected-permission and chat-message events, but not the toast", () => {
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

      const content = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      }).getFileContent();

      // Kilo's plugin docs document no TUI events, so `notification` is not
      // part of its supported surface.
      expect(content).not.toContain("tui.toast.show");
      expect(content).not.toContain("notify.sh");
      expect(content).toContain('event.type === "permission.replied"');
      expect(content).toContain('if (event.properties.reply === "reject") {');
      expect(content).toContain("on-deny.sh");
      expect(content).toContain('"chat.message": async (input) => {');
      expect(content).toContain("pre-prompt.sh");
      expect(content).not.toContain('event.type === "chat.message"');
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
            userPromptExpansion: [{ command: "deploy-command.sh", matcher: "^deploy$" }],
            preModelInvocation: [{ command: "pre-model.sh" }],
          },
        }),
        validate: false,
      });

      const content = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      }).getFileContent();

      // Kilo's plugin docs list `session.deleted`, `command.execute.before`
      // and `chat.params` alongside the rest of OpenCode's surface.
      expect(content).toContain('event.type === "session.deleted"');
      expect(content).toContain("on-delete.sh");
      expect(content).toContain('"command.execute.before": async (input) => {');
      expect(content).toContain("if (__re.test(input.command)) {");
      expect(content).toContain("deploy-command.sh");
      expect(content).toContain('"chat.params": async (input) => {');
      expect(content).toContain("pre-model.sh");
    });

    it("should generate tool event handlers with matcher support", () => {
      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            { type: "command", command: ".rulesync/hooks/lint.sh", matcher: "Write|Edit" },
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

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = kiloHooks.getFileContent();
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

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = kiloHooks.getFileContent();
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

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = kiloHooks.getFileContent();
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

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = kiloHooks.getFileContent();
      // sessionStart is a generic event, routed through event handler
      expect(content).toContain('event.type === "session.created"');
      expect(content).toContain(".rulesync/hooks/session-start.sh");
      expect(content).not.toContain("Remember to use TypeScript");
    });

    it("should merge config.kilo.hooks on top of shared hooks", () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "shared.sh" }],
        },
        kilo: {
          hooks: {
            sessionStart: [{ type: "command", command: "kilo-override.sh" }],
            stop: [{ command: "kilo-only.sh" }],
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

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = kiloHooks.getFileContent();
      expect(content).toContain("kilo-override.sh");
      expect(content).not.toContain("shared.sh");
      expect(content).toContain("kilo-only.sh");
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

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      expect(kiloHooks.getFileContent()).toBe(
        [
          "export default {",
          '  id: "rulesync-hooks",',
          "  server: async ({ $ }) => {",
          "    return {",
          "    };",
          "  },",
          "};",
          "",
        ].join("\n"),
      );
    });

    it("should emit a canonical default-export { id, server } plugin descriptor", () => {
      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
          preToolUse: [{ type: "command", command: "lint.sh", matcher: "Write" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = kiloHooks.getFileContent();
      // Canonical Kilo plugin shape: default export with id + server descriptor.
      expect(content).toContain("export default {");
      expect(content).toContain('  id: "rulesync-hooks",');
      expect(content).toContain("  server: async ({ directory }) => {");
      // Must NOT emit the legacy named export used by the OpenCode target.
      expect(content).not.toContain("export const RulesyncHooksPlugin");
      // Handlers are still present, just nested under `server`.
      expect(content).toContain('event.type === "session.created"');
      expect(content).toContain('new RegExp("^(?:write)$")');
      // Generated module must be syntactically valid ESM.
      execFileSync("node", ["--input-type=module", "--check"], { input: content });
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

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = kiloHooks.getFileContent();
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

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = kiloHooks.getFileContent();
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

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = kiloHooks.getFileContent();
      expect(content).toContain(
        [
          "        {",
          '          const __re = new RegExp("^(?:read)$");',
          "          if (__re.test(input.tool)) {",
          '            await __rulesyncRunHook({ label: "postToolUse", command: "audit-read.sh", input: __rulesyncPostToolUseInput(), blocking: false, seconds: 600 });',
          "          }",
          "        }",
        ].join("\n"),
      );
      expect(content).toContain(
        [
          "        {",
          '          const __re = new RegExp("^(?:write)$");',
          "          if (__re.test(input.tool)) {",
          '            await __rulesyncRunHook({ label: "postToolUse", command: "audit-write.sh", input: __rulesyncPostToolUseInput(), blocking: false, seconds: 600 });',
          "          }",
          "        }",
        ].join("\n"),
      );
      expect(content).toContain(
        [
          "        {",
          '          const __re = new RegExp("^(?:edit)$");',
          "          if (__re.test(input.tool)) {",
          '            await __rulesyncRunHook({ label: "postToolUse", command: "audit-edit.sh", input: __rulesyncPostToolUseInput(), blocking: false, seconds: 600 });',
          "          }",
          "        }",
        ].join("\n"),
      );

      execFileSync("node", ["--input-type=module", "--check"], { input: content });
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
        KiloHooks.fromRulesyncHooks({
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

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = kiloHooks.getFileContent();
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

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = kiloHooks.getFileContent();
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

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = kiloHooks.getFileContent();
      // Double quotes should be escaped in the RegExp string
      expect(content).toContain('new RegExp("write\\"||true||\\"")');
      // Should not contain unescaped double quotes that would break the JS string
      expect(content).not.toContain('new RegExp("write"');
    });

    it("translates canonical tool names in tool matchers to Kilo tool ids", () => {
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
              { command: "shell.sh", matcher: "Bash" },
              { command: "glob.sh", matcher: "Glob" },
            ],
          },
        }),
        validate: false,
      });

      const content = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      }).getFileContent();

      expect(content).toContain('new RegExp("^(?:read|edit|write)$")');
      expect(content).toContain('new RegExp("^(?:bash)$")');
      expect(content).toContain('new RegExp("Glob")');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain("Kilo Code matches hook matchers");
      expect(warnSpy.mock.calls[0]?.[0]).toContain('"Glob" in the "preToolUse" matcher');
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

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = kiloHooks.getFileContent();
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

      const kiloHooks = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = kiloHooks.getFileContent();
      // A plain string literal: backticks need no escaping, and the shell would see any
      expect(content).toContain('command: "echo `date`"');
    });
  });

  describe("toRulesyncHooks", () => {
    it("should throw because Kilo hooks cannot be converted back", () => {
      const kiloHooks = new KiloHooks({
        outputRoot: testDir,
        relativeDirPath: join(".kilo", "plugins"),
        relativeFilePath: "rulesync-hooks.js",
        fileContent: "export const Plugin = async ({ $ }) => { return {} }",
        validate: false,
      });

      expect(() => kiloHooks.toRulesyncHooks()).toThrow(
        "Not implemented because Kilo hooks are generated as a plugin file.",
      );
    });
  });

  describe("fromFile", () => {
    it("should load from .kilo/plugins/rulesync-hooks.js", async () => {
      const pluginsDir = join(testDir, ".kilo", "plugins");
      await ensureDir(pluginsDir);
      const content = [
        "export const RulesyncHooksPlugin = async ({ $ }) => {",
        "  return {}",
        "}",
      ].join("\n");
      await writeFileContent(join(pluginsDir, "rulesync-hooks.js"), content);

      const kiloHooks = await KiloHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(kiloHooks).toBeInstanceOf(KiloHooks);
      expect(kiloHooks.getFileContent()).toBe(content);
    });

    it("should load from the singular .kilo/plugin/ directory when the plural one is absent", async () => {
      const pluginDir = join(testDir, ".kilo", "plugin");
      await ensureDir(pluginDir);
      const content = [
        "export default {",
        '  id: "rulesync-hooks",',
        "  server: async ({ $ }) => {",
        "    return {}",
        "  },",
        "}",
      ].join("\n");
      await writeFileContent(join(pluginDir, "rulesync-hooks.js"), content);

      const kiloHooks = await KiloHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(kiloHooks).toBeInstanceOf(KiloHooks);
      expect(kiloHooks.getFileContent()).toBe(content);
      expect(kiloHooks.getRelativeDirPath()).toBe(join(".kilo", "plugin"));
    });

    it("should prefer the plural .kilo/plugins/ directory over the singular one", async () => {
      const pluralDir = join(testDir, ".kilo", "plugins");
      const singularDir = join(testDir, ".kilo", "plugin");
      await ensureDir(pluralDir);
      await ensureDir(singularDir);
      await writeFileContent(join(pluralDir, "rulesync-hooks.js"), "// plural");
      await writeFileContent(join(singularDir, "rulesync-hooks.js"), "// singular");

      const kiloHooks = await KiloHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(kiloHooks.getFileContent()).toBe("// plural");
      expect(kiloHooks.getRelativeDirPath()).toBe(join(".kilo", "plugins"));
    });
  });

  describe("forDeletion", () => {
    it("should return KiloHooks instance with empty content for deletion", () => {
      const hooks = KiloHooks.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".kilo", "plugins"),
        relativeFilePath: "rulesync-hooks.js",
      });
      expect(hooks).toBeInstanceOf(KiloHooks);
      expect(hooks.getFileContent()).toBe("");
    });
  });

  describe("isDeletable", () => {
    it("should return true (plugin file is standalone and deletable)", () => {
      const hooks = new KiloHooks({
        outputRoot: testDir,
        relativeDirPath: join(".kilo", "plugins"),
        relativeFilePath: "rulesync-hooks.js",
        fileContent: "",
        validate: false,
      });
      expect(hooks.isDeletable()).toBe(true);
    });
  });
  describe("shared OpenCode event surface", () => {
    it("emits the compaction, error and file-watcher events in Kilo's default export shape", () => {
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
            preCompact: [{ command: "before-compact.sh" }],
          },
        }),
        validate: false,
      });

      const content = KiloHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      }).getFileContent();

      expect(content).toContain('event.type === "session.compacted"');
      expect(content).toContain('event.type === "session.error"');
      expect(content).toContain('event.type === "file.watcher.updated"');
      // The compaction hook is a named `(input, output)` hook, and Kilo wraps
      // the handlers in its `{ id, server }` module descriptor.
      expect(content).toContain('"experimental.session.compacting": async (input) => {');
      expect(content).toContain("export default {");
      expect(content).toContain('id: "rulesync-hooks",');
    });
  });
});
