// cspell:ignore todoread -- OpenCode tool id
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { OpencodeHooks } from "./opencode-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

/** The matcher regexes a generated plugin embeds, compiled in source order. */
function embeddedMatchers(content: string): RegExp[] {
  return [...content.matchAll(/new RegExp\(("(?:[^"\\]|\\.)*")\)/g)].map(
    ([, literal]) => new RegExp(JSON.parse(literal ?? '""') as string),
  );
}

describe("OpencodeHooks (OpenCode V2)", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const generate = (
    config: Record<string, unknown>,
    logger?: ReturnType<typeof createMockLogger>,
  ): string => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({ version: 1, ...config }),
      validate: false,
    });
    return OpencodeHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: false,
      logger,
    }).getFileContent();
  };

  describe("getSettablePaths", () => {
    it("should return .opencode/plugins and rulesync-hooks.js", () => {
      expect(OpencodeHooks.getSettablePaths()).toEqual({
        relativeDirPath: join(".opencode", "plugins"),
        relativeFilePath: "rulesync-hooks.js",
      });
    });

    it("should return .config/opencode/plugins for global mode", () => {
      expect(OpencodeHooks.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: join(".config", "opencode", "plugins"),
        relativeFilePath: "rulesync-hooks.js",
      });
    });
  });

  describe("fromRulesyncHooks", () => {
    it("warns about a failClosed the plugin ignores where it changes the outcome", () => {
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
            beforeShellExecution: [{ command: "shell-guard.sh", failClosed: false }],
            preCompact: [{ command: "compact-guard.sh", failClosed: true }],
            postToolUse: [{ command: "format.sh", failClosed: true }],
            stop: [{ command: "audit.sh", failClosed: false }],
          },
        }),
        validate: false,
      });

      OpencodeHooks.fromRulesyncHooks({ outputRoot: testDir, rulesyncHooks, logger });

      // A hook that runs before its action always blocks on a failure, so there only a `false`
      // is ignored; elsewhere a failure is only logged, so only a `true` is.
      expect(warnSpy.mock.calls).toEqual([
        [
          'failClosed: false on "beforeShellExecution" hook will be ignored — the generated OpenCode plugin always blocks the action when this hook fails or times out, and only supports failClosed on preToolUse',
        ],
        [
          'failClosed on "postToolUse" hook will be ignored — the generated OpenCode plugin only supports failClosed on preToolUse',
        ],
      ]);
    });

    it("warns about an unquoted Windows path, which the shell reads without its backslashes", () => {
      const warningsFor = (command: string) => {
        const logger = createMockLogger();
        const rulesyncHooks = new RulesyncHooks({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({ version: 1, hooks: { stop: [{ command }] } }),
          validate: false,
        });
        OpencodeHooks.fromRulesyncHooks({ outputRoot: testDir, rulesyncHooks, logger });
        return vi.mocked(logger.warn).mock.calls.flat();
      };

      for (const command of [
        String.raw`.\scripts\x.js`,
        String.raw`node C:\hooks\x.js`,
        String.raw`echo "a" && node ..\x.js`,
        String.raw`node .\.opencode\hooks\x.js`,
        String.raw`..\..\scripts\x.js`,
      ]) {
        expect(warningsFor(command)).toEqual([
          expect.stringContaining("OpenCode hook commands have an unquoted Windows path"),
        ]);
      }
      for (const command of [
        String.raw`node ".\scripts\x.js"`,
        String.raw`node 'C:\hooks\x.js'`,
        "node ./scripts/x.js",
        String.raw`echo \"hi\" a\ b`,
        String.raw`find . -name x -exec cat {} \;`,
        String.raw`node C:\\hooks\\x.js`,
        String.raw`echo a:\ b`,
      ]) {
        expect(warningsFor(command)).toEqual([]);
      }
    });

    it("emits a V2 `{ id, setup }` plugin instead of the V1 module", () => {
      const content = generate({
        hooks: { preToolUse: [{ command: "echo pre" }] },
      });

      expect(content.startsWith("export default {\n")).toBe(true);
      expect(content).toContain('id: "rulesync-hooks:" + import.meta.url,');
      expect(content).toContain("setup: async (ctx) => {");
      expect(content).toContain("cwd: directory,");
      expect(content).not.toContain("RulesyncHooksPlugin");
      expect(content).not.toContain("server:");
      execFileSync("node", ["--input-type=module", "--check"], {
        input: content,
      });
    });

    it("registers every supported event on its V2 hook point or event type", () => {
      const content = generate({
        hooks: {
          sessionStart: [{ command: "echo session-start" }],
          sessionDelete: [{ command: "echo session-delete" }],
          preToolUse: [{ command: "echo pre-tool" }],
          postToolUse: [{ command: "echo post-tool" }],
          postToolUseFailure: [{ command: "echo post-tool-failure" }],
          beforeShellExecution: [{ command: "echo before-shell" }],
          afterShellExecution: [{ command: "echo after-shell" }],
          beforeSubmitPrompt: [{ command: "echo prompt" }],
          preModelInvocation: [{ command: "echo model" }],
          preCompact: [{ command: "echo pre-compact" }],
          postCompact: [{ command: "echo post-compact" }],
          stop: [{ command: "echo stop" }],
          afterError: [{ command: "echo error" }],
          permissionRequest: [{ command: "echo permission-asked" }],
          permissionDenied: [{ command: "echo permission-denied" }],
        },
      });

      for (const hook of [
        'ctx.tool.hook("execute.before"',
        'ctx.tool.hook("execute.after"',
        'ctx.session.hook("prompt"',
        'ctx.session.hook("compaction"',
        'ctx.session.hook("experimental.idle"',
      ]) {
        expect(content.split(hook).length - 1).toBe(1);
      }
      // preModelInvocation's, and the one that adds sessionStart context to the system prompt.
      expect(content.split('ctx.session.hook("context"').length - 1).toBe(2);
      for (const eventType of [
        "session.created",
        "session.deleted",
        "session.compaction.ended",
        "session.execution.failed",
        "permission.asked",
        "permission.replied",
      ]) {
        expect(content).toContain(`(event.type === "${eventType}")`);
      }
      expect(content).toContain(
        [
          "for await (const event of ctx.event.subscribe({",
          '        types: ["session.created", "session.deleted", "session.compaction.ended", "session.execution.failed", "permission.asked", "permission.replied", "session.execution.succeeded", "session.execution.interrupted"],',
          "        signal: __rulesyncEvents.signal,",
          "      })) {",
        ].join("\n"),
      );
      expect(content).toContain("__rulesyncEvents.abort();");
      execFileSync("node", ["--input-type=module", "--check"], {
        input: content,
      });
    });

    it("defines the block-reason sanitizer once when preToolUse, postToolUse and stop all use it", () => {
      const content = generate({
        hooks: {
          preToolUse: [{ command: "echo pre" }],
          postToolUse: [{ command: "echo post" }],
          stop: [{ command: "echo stop" }],
        },
      });

      expect(content.split("function sanitizeBlockReason(raw) {").length - 1).toBe(1);
      execFileSync("node", ["--input-type=module", "--check"], { input: content });
    });

    it("routes postToolUse, and only it, through the helper that reports exit code 2 to the model", () => {
      const content = generate({
        hooks: {
          postToolUse: [{ matcher: "Write", command: "./lint.sh", timeout: 30 }],
          postToolUseFailure: [{ command: "./failed.sh" }],
          afterShellExecution: [{ command: "./after-shell.sh" }],
        },
      });

      expect(content).toContain(
        '__rulesyncAppendToolResult(event, await __rulesyncRunPostToolUseHook({ command: "./lint.sh", input: __rulesyncPostToolUseInput(), seconds: 30 }));',
      );
      expect(content.split("__rulesyncRunPostToolUseHook({").length - 1).toBe(1);
      expect(content).toContain(
        'await __rulesyncRunHook({ label: "postToolUseFailure", command: "./failed.sh", input: __rulesyncPostToolUseFailureInput(), blocking: false, seconds: 600 });',
      );
      expect(content).toContain(
        'await __rulesyncRunHook({ label: "afterShellExecution", command: "./after-shell.sh", input: "", blocking: false, seconds: 600 });',
      );
      // Without a preToolUse or stop hook, the postToolUse helper defines the sanitizer itself.
      expect(content.split("function sanitizeBlockReason(raw) {").length - 1).toBe(1);
      execFileSync("node", ["--input-type=module", "--check"], { input: content });

      const withoutPostToolUse = generate({
        hooks: { postToolUseFailure: [{ command: "./x.sh" }] },
      });
      expect(withoutPostToolUse).not.toContain("__rulesyncRunPostToolUseHook");
      expect(withoutPostToolUse).not.toContain("sanitizeBlockReason");
    });

    it("gates the shell events on the V2 `shell` tool and splits execute.after by status", () => {
      const content = generate({
        hooks: {
          beforeShellExecution: [{ command: "echo before-shell" }],
          afterShellExecution: [{ command: "echo after-shell" }],
          postToolUse: [{ command: "echo ok" }],
          postToolUseFailure: [{ command: "echo failed" }],
          permissionDenied: [{ command: "echo denied" }],
        },
      });

      expect(content.split('if (event.tool === "shell")').length - 1).toBe(2);
      expect(content).not.toContain('"bash"');
      expect(content).toContain('if (event.status === "completed")');
      expect(content).toContain('if (event.status === "error")');
      expect(content).toContain('if (event.data?.reply === "reject")');
    });

    it("skips events without a verified OpenCode V2 counterpart", () => {
      const content = generate({
        hooks: {
          afterFileEdit: [{ command: "echo file-edit" }],
          fileChanged: [{ command: "echo file-changed" }],
          notification: [{ command: "echo toast" }],
          userPromptExpansion: [{ command: "echo expansion" }],
        },
      });

      expect(content).not.toContain("file-edit");
      expect(content).not.toContain("file-changed");
      expect(content).not.toContain("toast");
      expect(content).not.toContain("expansion");
      expect(content).toBe(
        [
          "export default {",
          '  id: "rulesync-hooks:" + import.meta.url,',
          "  setup: async () => {",
          "  },",
          "};",
          "",
        ].join("\n"),
      );
    });

    it("honors matchers on the tool hooks against the tool name", () => {
      const content = generate({
        hooks: {
          postToolUse: [{ matcher: "write|edit", command: "echo formatted" }],
        },
      });

      expect(content).toContain(
        'if (event.status === "completed" && __rulesyncMatchesTool(new RegExp("write|edit"), event.tool)) {',
      );
    });

    it("translates canonical tool names in matchers to the names OpenCode reports", () => {
      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const content = generate(
        {
          hooks: {
            preToolUse: [
              { matcher: "Read|Edit|Write", command: "echo guarded" },
              { matcher: "^Bash$", command: "echo shell-guarded" },
              { matcher: "mcp__srv__Read|webfetch", command: "echo untouched" },
            ],
          },
        },
        logger,
      );

      expect(content).toContain(
        '__rulesyncMatchesTool(new RegExp("^(?:read|edit|write)$"), event.tool)',
      );
      expect(content).toContain('__rulesyncMatchesTool(new RegExp("^shell$"), event.tool)');
      expect(content).toContain(
        '__rulesyncMatchesTool(new RegExp("mcp__srv__Read|webfetch"), event.tool)',
      );
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("warns about a capitalized matcher name with no OpenCode equivalent", () => {
      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const content = generate(
        { hooks: { postToolUse: [{ matcher: "Edit|MultiEdit", command: "echo fmt" }] } },
        logger,
      );

      expect(content).toContain(
        '__rulesyncMatchesTool(new RegExp("^(?:edit|MultiEdit)$"), event.tool)',
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain('"MultiEdit"');
      expect(warnSpy.mock.calls[0]?.[0]).toContain('"postToolUse" matcher');
    });

    it("translates whole names only, override matchers too, and warns once per matcher", () => {
      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const content = generate(
        {
          hooks: {
            preToolUse: [
              { matcher: "\\bRead\\b|ReadFile", command: "echo partial" },
              { matcher: "Glob", command: "echo glob-1" },
              { matcher: "Glob", command: "echo glob-2" },
            ],
          },
          opencode: { hooks: { postToolUse: [{ matcher: "Write", command: "echo override" }] } },
        },
        logger,
      );

      expect(content).toContain(
        '__rulesyncMatchesTool(new RegExp("\\\\bread\\\\b|ReadFile"), event.tool)',
      );
      expect(content).toContain('__rulesyncMatchesTool(new RegExp("^(?:write)$"), event.tool)');
      expect(warnSpy.mock.calls).toEqual([
        [expect.stringContaining('"ReadFile" in the "preToolUse" matcher')],
        [expect.stringContaining('"Glob" in the "preToolUse" matcher')],
      ]);
      expect(warnSpy.mock.calls[1]?.[0]).toContain("is not translated by rulesync");
    });

    it("anchors translated plain-name matchers so they match whole tool names only", () => {
      const content = generate({
        hooks: {
          preToolUse: [
            { command: "write.sh", matcher: "Write" },
            { command: "files.sh", matcher: "Read|Edit|Write" },
            { command: "regex.sh", matcher: "^Wr" },
          ],
        },
      });

      const [write, files, regex] = embeddedMatchers(content);
      expect(write?.test("write")).toBe(true);
      expect(write?.test("todowrite")).toBe(false);
      expect(["read", "edit", "write"].every((tool) => files?.test(tool))).toBe(true);
      expect(["todoread", "todowrite", "multiedit"].some((tool) => files?.test(tool))).toBe(false);
      // A regex-style matcher is written as-is.
      expect(regex?.source).toBe("^Wr");
    });

    it("translates whole names only, and reads a list with a hyphenated name as exact names", () => {
      const content = generate({
        hooks: {
          preToolUse: [
            { command: "mcp.sh", matcher: "mcp__my-Read" },
            { command: "list.sh", matcher: "Edit|my-server" },
            { command: "server.sh", matcher: "Edit|my-server_.*" },
          ],
        },
      });

      const [mcp, list, server] = embeddedMatchers(content);
      expect(mcp?.source).toBe("mcp__my-Read");
      expect(list?.source).toBe("^(?:edit|my-server)$");
      expect(list?.test("my-server_create_issue")).toBe(false);
      // The documented way to guard every tool of a server.
      expect(server?.test("my-server_create_issue")).toBe(true);
      expect(server?.test("edit")).toBe(true);
    });

    it("drops matcher-carrying definitions on hook points with nothing to match", () => {
      const content = generate({
        hooks: {
          beforeShellExecution: [{ matcher: "git", command: "echo shell-matched" }],
          beforeSubmitPrompt: [{ matcher: "x", command: "echo prompt-matched" }],
          stop: [{ matcher: "x", command: "echo stop-matched" }],
        },
      });

      expect(content).not.toContain("shell-matched");
      expect(content).not.toContain("prompt-matched");
      expect(content).not.toContain("stop-matched");
    });

    it("pipes a PreToolUse payload built from the V2 event into preToolUse commands", () => {
      const content = generate({
        hooks: { preToolUse: [{ matcher: "shell", command: "./guard.sh" }] },
      });

      expect(content).toContain('hook_event_name: "PreToolUse",');
      expect(content).toContain("session_id: event.sessionID,");
      expect(content).toContain("tool_use_id: event.id,");
      expect(content).toContain("tool_name: event.tool,");
      expect(content).toContain("tool_input: event.input,");
      expect(content).toContain("cwd: directory,");
      expect(content).toContain(
        '__rulesyncEnforcePreToolUseResult(await __rulesyncRunCommand({ command: "./guard.sh", input: __rulesyncPreToolUseInput(), seconds: 600 }));',
      );
      expect(content).toContain("function sanitizeBlockReason(raw) {");
    });

    it("merges config.opencode.hooks on top of shared hooks and ignores opencodev1 overrides", () => {
      const content = generate({
        hooks: { sessionStart: [{ command: "shared.sh" }] },
        opencode: {
          hooks: {
            sessionStart: [{ command: "opencode-override.sh" }],
            stop: [{ command: "opencode-only.sh" }],
          },
        },
        opencodev1: { hooks: { stop: [{ command: "v1-only.sh" }] } },
      });

      expect(content).toContain("opencode-override.sh");
      expect(content).not.toContain("shared.sh");
      expect(content).toContain("opencode-only.sh");
      expect(content).not.toContain("v1-only.sh");
    });

    it("skips prompt-type hooks", () => {
      const content = generate({
        hooks: { stop: [{ type: "prompt", prompt: "Summarize" }] },
      });
      expect(content).not.toContain("experimental.idle");
    });

    it("embeds a command with shell and template literal syntax as authored", () => {
      const content = generate({
        hooks: { stop: [{ command: "echo ${HOME} `date` \\n" }] },
      });
      expect(content).toContain(
        'command: "echo ${HOME} `date` \\\\n", input: __rulesyncStopInput(), seconds: 600',
      );
      execFileSync("node", ["--input-type=module", "--check"], {
        input: content,
      });
    });

    it("throws on an invalid matcher regex", () => {
      expect(() =>
        generate({
          hooks: { preToolUse: [{ matcher: "[invalid", command: "echo x" }] },
        }),
      ).toThrow("Invalid regex pattern in hook matcher: [invalid");
    });

    it("gives every plugin file its own id, so OpenCode loads the global, project and parent ones", async () => {
      const content = generate({ hooks: { stop: [{ command: "echo stop" }] } });
      const ids: string[] = [];
      for (const name of ["first", "second"]) {
        const filePath = join(testDir, `${name}.mjs`);
        await writeFileContent(filePath, content);
        ids.push((await import(pathToFileURL(filePath).href)).default.id);
      }

      expect(ids[0]).toMatch(/^rulesync-hooks:file:/);
      expect(ids[0]).not.toBe(ids[1]);
    });
  });

  describe("toRulesyncHooks", () => {
    it("should throw because OpenCode hooks cannot be converted back", () => {
      const opencodeHooks = new OpencodeHooks({
        outputRoot: testDir,
        relativeDirPath: join(".opencode", "plugins"),
        relativeFilePath: "rulesync-hooks.js",
        fileContent: "export default { id: 'x', setup() {} }",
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
      const content = 'export default { id: "rulesync-hooks", setup: async () => {} };\n';
      await writeFileContent(join(pluginsDir, "rulesync-hooks.js"), content);

      const opencodeHooks = await OpencodeHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(opencodeHooks).toBeInstanceOf(OpencodeHooks);
      expect(opencodeHooks.getFileContent()).toBe(content);
    });
  });

  describe("forDeletion", () => {
    it("should return an OpencodeHooks instance with empty content for deletion", () => {
      const hooks = OpencodeHooks.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".opencode", "plugins"),
        relativeFilePath: "rulesync-hooks.js",
      });
      expect(hooks).toBeInstanceOf(OpencodeHooks);
      expect(hooks.getFileContent()).toBe("");
      expect(hooks.isDeletable()).toBe(true);
    });
  });
});
