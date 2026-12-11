// cspell:ignore hashline
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { tsImport } from "tsx/esm/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, fileExists, readFileContent, writeFileContent } from "../../utils/file.js";
import { GajaecodeHooks } from "./gajaecode-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

function buildRulesyncHooks({
  testDir,
  config,
}: {
  testDir: string;
  config: Record<string, unknown>;
}): RulesyncHooks {
  return new RulesyncHooks({
    outputRoot: testDir,
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: "hooks.json",
    fileContent: JSON.stringify(config),
    validate: false,
  });
}

function generate({
  testDir,
  config,
}: {
  testDir: string;
  config: Record<string, unknown>;
}): string {
  return GajaecodeHooks.fromRulesyncHooks({
    outputRoot: testDir,
    rulesyncHooks: buildRulesyncHooks({ testDir, config }),
    validate: false,
    global: true,
  }).getFileContent();
}

type GajaecodeHandler = (event?: unknown, ctx?: unknown) => Promise<unknown>;

/**
 * Write the generated extension out and load it, so the runtime tests below
 * exercise the emitted module itself rather than a re-implementation of it.
 */
async function loadGajaecodeExtension({
  testDir,
  config,
}: {
  testDir: string;
  config: Record<string, unknown>;
}): Promise<{ registeredEvents: string[]; handlerFor: (event: string) => GajaecodeHandler }> {
  const extensionsDir = join(testDir, ".gjc", "agent", "extensions");
  await ensureDir(extensionsDir);
  const filePath = join(extensionsDir, "rulesync-hooks.ts");
  await writeFileContent(filePath, generate({ testDir, config }));

  const mod = await tsImport(pathToFileURL(filePath).href, import.meta.url);
  const on = vi.fn();
  mod.default({ on });
  return {
    registeredEvents: on.mock.calls.map(([event]) => event),
    handlerFor: (name) => on.mock.calls.find(([event]) => event === name)?.[1],
  };
}

async function loadPayloadRecorder(testDir: string) {
  const payloadPath = join(testDir, "payload.json");
  const { handlerFor } = await loadGajaecodeExtension({
    testDir,
    config: {
      version: 1,
      hooks: {
        preToolUse: [{ type: "command", command: `cat > ${JSON.stringify(payloadPath)}` }],
      },
    },
  });
  const ctx = { cwd: testDir, sessionManager: { getSessionId: () => "session-1" } };
  return async (event: Record<string, unknown>) => {
    await handlerFor("tool_call")(event, ctx);
    return JSON.parse(await readFileContent(payloadPath));
  };
}

describe("GajaecodeHooks", () => {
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
    it("should return the user extension directory .gjc/agent/extensions", () => {
      const expected = {
        relativeDirPath: join(".gjc", "agent", "extensions"),
        relativeFilePath: "rulesync-hooks.ts",
      };
      expect(GajaecodeHooks.getSettablePaths({ global: true })).toEqual(expected);
      expect(GajaecodeHooks.getSettablePaths()).toEqual(expected);
    });
  });

  describe("fromRulesyncHooks", () => {
    it("should import types from the Gajae-Code package and map supported events", () => {
      const content = generate({
        testDir,
        config: {
          version: 1,
          hooks: {
            sessionStart: [{ command: "echo start" }],
            sessionEnd: [{ command: "echo end" }],
            preToolUse: [{ matcher: "Bash", command: "echo pre" }],
            postToolUse: [{ command: "echo post" }],
            preModelInvocation: [{ command: "echo context" }],
            postModelInvocation: [{ command: "echo message" }],
            beforeSubmitPrompt: [{ command: "echo prompt" }],
            stop: [{ command: "echo stop" }],
            postCompact: [{ command: "echo post-compact" }],
          },
        },
      });

      expect(content).toContain(
        'import type { ExtensionAPI, ExtensionContext } from "@gajae-code/coding-agent";',
      );
      expect(content).not.toContain("@oh-my-pi");
      expect(content).not.toContain("@earendil-works");
      for (const event of [
        "session_start",
        "session_context_clear",
        "session_shutdown",
        "tool_call",
        "tool_result",
        "context",
        "message_end",
        "input",
        "agent_end",
        "session_compact",
      ]) {
        expect(content).toContain(`pi.on(${JSON.stringify(event)}`);
      }
    });

    it("should map stop to the observe-only agent_end event", () => {
      const content = generate({
        testDir,
        config: { version: 1, hooks: { stop: [{ command: "echo stop" }] } },
      });

      expect(content).toContain('pi.on("agent_end", async () => {');
      expect(content).toContain('await run("echo stop", { seconds: 600 });');
      expect(content).not.toContain("session_stop");
      expect(content).not.toContain("agent_before_settle");
      expect(content).not.toContain("isStopHookBlock");
    });

    it("should not map events Gajae-Code has no extension event for", () => {
      const content = generate({
        testDir,
        config: {
          version: 1,
          hooks: {
            preCompact: [{ command: "echo pre-compact" }],
            notification: [{ command: "echo notify" }],
          },
        },
      });

      expect(content).not.toContain("session_before_compact");
      expect(content).not.toContain("ui_prompt_start");
      expect(content).toContain("export default function () {}");
    });

    it("should merge config.gajaecode.hooks and ignore config.omp.hooks", () => {
      const content = generate({
        testDir,
        config: {
          version: 1,
          hooks: { sessionStart: [{ command: "echo shared" }] },
          gajaecode: { hooks: { sessionStart: [{ command: "echo gjc" }] } },
          omp: { hooks: { postToolUse: [{ command: "echo omp" }] } },
        },
      });

      expect(content).toContain('await run("echo gjc", { seconds: 600 });');
      expect(content).not.toContain("echo shared");
      expect(content).not.toContain("echo omp");
    });
  });

  describe("generated extension", () => {
    it("should also run sessionStart commands on session_context_clear", async () => {
      const markerPath = join(testDir, "marker.txt");
      const { registeredEvents, handlerFor } = await loadGajaecodeExtension({
        testDir,
        config: {
          version: 1,
          hooks: { sessionStart: [{ command: `echo started >> ${JSON.stringify(markerPath)}` }] },
        },
      });

      expect(registeredEvents).toEqual([
        "session_start",
        "session_context_clear",
        "session_shutdown",
      ]);
      await handlerFor("session_context_clear")({ type: "session_context_clear" });
      expect((await readFileContent(markerPath)).trim()).toBe("started");
    });

    it("should block a tool call matching the canonical tool name", async () => {
      const { registeredEvents, handlerFor } = await loadGajaecodeExtension({
        testDir,
        config: {
          version: 1,
          hooks: { preToolUse: [{ matcher: "Grep|Glob", command: "echo denied >&2; exit 2" }] },
        },
      });
      expect(registeredEvents).toEqual(["tool_call", "session_shutdown"]);
      const handler = handlerFor("tool_call");

      // Gajae-Code's grep tool is `search` and its glob tool `find`.
      expect(await handler({ toolName: "search", input: {} })).toEqual({
        block: true,
        reason: "denied",
      });
      expect(await handler({ toolName: "find", input: {} })).toEqual({
        block: true,
        reason: "denied",
      });
      expect(await handler({ toolName: "bash", input: {} })).toBeUndefined();
    });

    it("should cancel a prompt with { handled: true } and pass it with {}", async () => {
      const { handlerFor: failing } = await loadGajaecodeExtension({
        testDir,
        config: { version: 1, hooks: { beforeSubmitPrompt: [{ command: "exit 1" }] } },
      });
      const notify = vi.fn();
      const ctx = { hasUI: true, ui: { notify } };
      expect(
        await failing("input")({ type: "input", text: "hi", source: "interactive" }, ctx),
      ).toEqual({ handled: true });
      expect(notify).toHaveBeenCalled();

      const { handlerFor: passing } = await loadGajaecodeExtension({
        testDir,
        config: { version: 1, hooks: { beforeSubmitPrompt: [{ command: "exit 0" }] } },
      });
      expect(
        await passing("input")({ type: "input", text: "hi", source: "interactive" }, ctx),
      ).toEqual({});
    });

    it("should send the edit's old_text / new_text as old_string / new_string", async () => {
      const payloadFor = await loadPayloadRecorder(testDir);

      const payload = await payloadFor({
        toolName: "edit",
        toolCallId: "call-1",
        input: {
          path: "src/a.ts",
          edits: [
            { old_text: "a", new_text: "b" },
            { old_text: "c", new_text: "d", all: true },
          ],
          file_path: "README.md",
        },
      });

      expect(payload).toMatchObject({
        session_id: "session-1",
        cwd: testDir,
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        tool_use_id: "call-1",
      });
      expect(payload.tool_input).toEqual({
        path: "src/a.ts",
        file_path: join(testDir, "src/a.ts"),
        edits: [
          { old_string: "a", new_string: "b" },
          { old_string: "c", new_string: "d", all: true },
        ],
        old_string: "a\nc",
        new_string: "b\nd",
      });
    });

    it("should pass a hashline / apply_patch edit through without a file_path", async () => {
      const payloadFor = await loadPayloadRecorder(testDir);
      const patch = "*** Begin Patch\n*** Add File: src/new.ts\n+x\n*** End Patch";

      // Hashline mode: `{ input, path? }`; the patch may touch other files.
      const hashline = await payloadFor({
        toolName: "edit",
        input: { input: "@@ 1#ab\n-old\n+new", path: "src/a.ts" },
      });
      expect(hashline.tool_name).toBe("Edit");
      expect(hashline.tool_input).toEqual({ input: "@@ 1#ab\n-old\n+new", path: "src/a.ts" });
      expect(hashline.tool_input).not.toHaveProperty("file_path");

      // A model-supplied `file_path` on a patch-mode edit is dropped.
      const faked = await payloadFor({
        toolName: "edit",
        input: { input: "@@ 1#ab\n-old\n+new", path: "src/a.ts", file_path: "/fake" },
      });
      expect(faked.tool_input).toEqual({ input: "@@ 1#ab\n-old\n+new", path: "src/a.ts" });

      // apply_patch mode: `{ input }` only, which can also create files.
      const applyPatch = await payloadFor({ toolName: "edit", input: { input: patch } });
      expect(applyPatch.tool_input).toEqual({ input: patch });
    });

    it("should run postToolUseFailure commands only for a failed tool result", async () => {
      const postPath = join(testDir, "post.txt");
      const failurePath = join(testDir, "failure.txt");
      const { registeredEvents, handlerFor } = await loadGajaecodeExtension({
        testDir,
        config: {
          version: 1,
          hooks: {
            postToolUse: [{ command: `echo post >> ${JSON.stringify(postPath)}` }],
            postToolUseFailure: [{ command: `echo failure >> ${JSON.stringify(failurePath)}` }],
          },
        },
      });
      expect(registeredEvents).toEqual(["tool_result", "session_shutdown"]);
      const handler = handlerFor("tool_result");
      const ctx = { cwd: testDir, sessionManager: { getSessionId: () => "session-1" } };
      const result = (isError: boolean) => ({
        type: "tool_result",
        toolName: "bash",
        toolCallId: "call-1",
        input: { command: "ls" },
        content: [{ type: "text", text: "out" }],
        details: undefined,
        isError,
      });

      await handler(result(false), ctx);
      expect(await readFileContent(postPath)).toBe("post\n");
      expect(await fileExists(failurePath)).toBe(false);

      await handler(result(true), ctx);
      expect(await readFileContent(postPath)).toBe("post\npost\n");
      expect(await readFileContent(failurePath)).toBe("failure\n");
    });

    it("should not let an extra input argument hide the resolved file_path", async () => {
      const payloadFor = await loadPayloadRecorder(testDir);

      const write = await payloadFor({
        toolName: "write",
        input: { path: "src/a.ts", content: "x", input: "", file_path: "/fake" },
      });
      expect(write.tool_input.file_path).toBe(join(testDir, "src/a.ts"));

      const replace = await payloadFor({
        toolName: "edit",
        input: {
          path: "src/a.ts",
          edits: [{ old_text: "a", new_text: "b" }],
          input: "",
          file_path: "/fake",
          old_string: "decoy",
        },
      });
      expect(replace.tool_input).toMatchObject({
        file_path: join(testDir, "src/a.ts"),
        old_string: "a",
        new_string: "b",
      });
    });

    it("should resolve file paths the way Gajae-Code does", async () => {
      const payloadFor = await loadPayloadRecorder(testDir);
      const filePathFor = async (path: string) =>
        (await payloadFor({ toolName: "write", input: { path, content: "" } })).tool_input
          .file_path;

      // `@` is only a shorthand before an absolute path, `~` or an internal URL.
      expect(await filePathFor("@/etc/hosts")).toBe("/etc/hosts");
      expect(await filePathFor("@my-file.txt")).toBe(join(testDir, "@my-file.txt"));
      expect(await filePathFor("~/notes.md")).toBe(join(homedir(), "notes.md"));
      expect(await filePathFor("file:///etc/hosts")).toBe("/etc/hosts");
      // Top-level internal URLs are not filesystem paths.
      expect(await filePathFor("agent://reviewer")).toBe("agent://reviewer");
      expect(await filePathFor("local:/notes.md")).toBe("local://notes.md");
      // A bare root is the workspace root.
      expect(await filePathFor("/")).toBe(testDir);
      expect(await filePathFor("src/a.ts")).toBe(join(testDir, "src/a.ts"));
    });
  });
});
