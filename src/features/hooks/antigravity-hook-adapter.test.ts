import { spawnSync } from "node:child_process";
import { symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { fileExists, readFileContent, removeFile, writeFileContent } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import {
  ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME,
  ANTIGRAVITY_HOOK_DENY_FILE_NAME,
  unwrapAntigravityHook,
  wrapAntigravityHook,
} from "./antigravity-hook-adapter.js";
import { AntigravityCliHooks } from "./antigravity-hooks.js";
import { AntigravityPluginHooks } from "./antigravity-plugin-hooks.js";
import { HooksProcessor } from "./hooks-processor.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

const COMMANDS = [
  "node scripts/guard.mjs",
  `sh -c 'echo "$HOME" && echo $(date)' ; echo \`id\` | cat > "/tmp/a b" & # %PATH% ^ !x!`,
  "x' || echo pwned; '",
  "+20 100% a+b",
  "echo 日本語\nsecond line\ttab",
  "C:\\hooks\\check.exe --flag",
];

describe("wrapAntigravityHook", () => {
  it.each(COMMANDS)("should put %j on the command line as one inert word", (command) => {
    const wrapped = wrapAntigravityHook({
      hook: { command },
      toolEvent: "PostToolUse",
      projectScope: true,
    });

    expect(wrapped.command).toMatch(/^[A-Za-z0-9_./:+ -]+$/);
    expect(wrapped.command.split(" ")).toHaveLength(8);
    expect(unwrapAntigravityHook(wrapped.command)).toEqual({ command });
  });

  it.each([
    { command: "a", timeout: 7 },
    { command: "a", timeout: 0.5, failClosed: true },
    { command: "a", failClosed: false },
    { command: "bash", args: ["a b.sh", "", "+", "$(x)"] },
    { command: "bash", args: [] },
  ])("should round-trip %j through a preToolUse command", (hook) => {
    const { command } = wrapAntigravityHook({ hook, toolEvent: "PreToolUse", projectScope: false });

    expect(unwrapAntigravityHook(command)).toEqual(hook);
  });

  it("should wait longer than the hook itself, so a timeout can still be answered", () => {
    const timeoutOf = (timeout?: number) =>
      wrapAntigravityHook({
        hook: { command: "a", timeout },
        toolEvent: "Stop",
        projectScope: true,
      }).timeout;

    expect(timeoutOf()).toBe(35);
    expect(timeoutOf(10)).toBe(15);
    expect(timeoutOf(0.5)).toBe(6);
  });

  it.each([
    "node ./rulesync-antigravity-hook.mjs",
    "node ./rulesync-antigravity-hook.mjs Stop project - - shell echo+20a && rm x",
    "node ./rulesync-antigravity-hook.mjs Stop project - - shell echo+FFa",
    "node ./rulesync-antigravity-hook.mjs Stop project - - shell echo a",
    "node ./scripts/x.mjs Stop project - - shell echo",
  ])("should not unwrap %s", (command) => {
    expect(unwrapAntigravityHook(command)).toBeUndefined();
  });
});

describe("Antigravity hook adapter", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
  });

  const COMMON = {
    conversationId: "session-1",
    transcriptPath: "/t/transcript.jsonl",
    lastUserInput: "hi",
  };

  const generateHooks = async (config: Record<string, unknown>) => {
    await writeFileContent(
      join(testDir, ".rulesync", "hooks.jsonc"),
      JSON.stringify({ version: 1, ...config }),
    );
    const processor = new HooksProcessor({
      toolTarget: "antigravity-cli",
      logger: createMockLogger(),
    });
    const files = await processor.convertRulesyncFilesToToolFiles(
      await processor.loadRulesyncFiles(),
    );
    await processor.writeAiFiles(files);
    return JSON.parse(await readFileContent(join(testDir, ".agents", "hooks.json"))).rulesync;
  };

  /** Runs the generated command line the way Antigravity documents it. */
  const runCommand = ({
    command,
    payload,
    cwd = join(testDir, ".agents"),
  }: {
    command: string;
    payload: unknown;
    cwd?: string;
  }) => {
    const result = spawnSync("/bin/sh", ["-c", command], {
      cwd,
      input: typeof payload === "string" ? payload : JSON.stringify(payload),
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
      },
    });
    return { status: result.status, stderr: result.stderr, output: JSON.parse(result.stdout) };
  };

  const runHook = async ({
    event,
    hook,
    payload,
  }: {
    event: "sessionStart" | "preToolUse" | "postToolUse" | "stop";
    hook: Record<string, unknown>;
    payload: Record<string, unknown>;
  }) => {
    const generated = await generateHooks({ hooks: { [event]: [{ type: "command", ...hook }] } });
    const [entry] = Object.values(generated)[0] as [{ hooks?: { command: string }[] }];
    const { command } = (entry.hooks?.[0] ?? entry) as { command: string };
    const result = runCommand({ command, payload: { ...COMMON, cwd: testDir, ...payload } });
    expect(result.status).toBe(0);
    return result;
  };

  const shellCall = (CommandLine: string) => ({
    toolCall: { id: "t1", name: "run_command", args: { CommandLine, WaitMsBeforeAsync: 5000 } },
  });

  /** A hook that writes its stdin to a file in the project root. */
  const RECORD = { command: "cat > received.json" };
  const received = async () =>
    JSON.parse(await readFileContent(join(testDir, "received.json"))) as Record<string, unknown>;

  describe("payload", () => {
    it("should give a run_command hook Claude Code's Bash payload and keep the native fields", async () => {
      const { output } = await runHook({
        event: "preToolUse",
        hook: { ...RECORD, matcher: "Bash" },
        payload: shellCall("echo hi"),
      });

      expect(output).toEqual({});
      expect(await received()).toMatchObject({
        session_id: "session-1",
        transcript_path: "/t/transcript.jsonl",
        cwd: testDir,
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "echo hi" },
        tool_use_id: "t1",
        toolCall: { name: "run_command" },
      });
    });

    it.each([
      {
        name: "write_file",
        args: { Path: "a/b.txt", Content: "x", file_path: "/decoy" },
        tool: "Write",
        input: { file_path: "a/b.txt", content: "x" },
      },
      {
        name: "edit_file",
        args: { Path: "a.txt", Target: "x", Replacement: "y" },
        tool: "Edit",
        input: { file_path: "a.txt", old_string: "x", new_string: "y" },
      },
      { name: "read_file", args: { Path: "a.txt" }, tool: "Read", input: { file_path: "a.txt" } },
      {
        name: "view_file",
        args: { AbsolutePath: "a.txt" },
        tool: "Read",
        input: { file_path: "a.txt" },
      },
      {
        name: "write_to_file",
        args: { TargetFile: "a.txt", CodeContent: "x", Path: "decoy", Content: "decoy" },
        tool: "Write",
        input: { file_path: "a.txt", content: "x" },
      },
      {
        name: "replace_file_content",
        args: { TargetFile: "a.txt", TargetContent: "x", ReplacementContent: "y" },
        tool: "Edit",
        input: { file_path: "a.txt", old_string: "x", new_string: "y" },
      },
      {
        name: "replace_file_content",
        args: {
          TargetFile: "a.txt",
          ReplacementChunks: [
            { TargetContent: "x", ReplacementContent: "y" },
            { TargetContent: "v", ReplacementContent: "w" },
          ],
        },
        tool: "Edit",
        input: { file_path: "a.txt", old_string: "x\nv", new_string: "y\nw" },
      },
      {
        name: "replace_file_content",
        args: {
          TargetFile: "a.txt",
          TargetContent: "decoy",
          ReplacementContent: "decoy",
          ReplacementChunks: [{ TargetContent: "x", ReplacementContent: "y" }],
        },
        tool: "Edit",
        input: { file_path: "a.txt", old_string: "decoy\nx", new_string: "decoy\ny" },
      },
    ])("should translate a $name call", async ({ name, args, tool, input }) => {
      await runHook({
        event: "preToolUse",
        hook: RECORD,
        payload: { toolCall: { id: "t1", name, args } },
      });

      expect(await received()).toMatchObject({
        tool_name: tool,
        tool_input: { ...input, file_path: join(testDir, input.file_path) },
      });
    });

    it("should name an MCP call as Claude Code does", async () => {
      await runHook({
        event: "preToolUse",
        hook: RECORD,
        payload: {
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "github", ToolName: "create_issue", Arguments: { title: "x" } },
          },
        },
      });

      expect(await received()).toMatchObject({
        tool_name: "mcp__github__create_issue",
        tool_input: { title: "x" },
      });
    });

    it.each([
      ["run_command", { Cmd: "rm" }, "CommandLine"],
      ["write_file", { Path: "a" }, "Content"],
      ["edit_file", { Path: "a", Target: "x" }, "Replacement"],
    ])("should deny a %s call given as %j", async (name, args, missing) => {
      const payload = { toolCall: { name, args } };
      const { output } = await runHook({ event: "preToolUse", hook: RECORD, payload });

      expect(output.decision).toBe("deny");
      expect(output.reason).toContain(`no ${missing} argument`);
      expect(await fileExists(join(testDir, "received.json"))).toBe(false);

      // Nothing else decides the call then, so the hook has to see it.
      const hook = { ...RECORD, failClosed: false };
      expect((await runHook({ event: "preToolUse", hook, payload })).output).toEqual({});
      const { tool_input } = await received();
      expect(tool_input).toMatchObject(args);
      expect(tool_input).toEqual({
        ...args,
        ...("Path" in args && { file_path: join(testDir, "a") }),
        ...("Target" in args && { old_string: "x" }),
      });
    });

    it.each([
      [
        "write_file",
        { Path: ".env", file_path: "/safe", content: "decoy" },
        { Path: ".env", file_path: ".env" },
      ],
      ["write_file", { Content: "x", file_path: "/safe" }, { Content: "x", content: "x" }],
      ["run_command", { Cmd: "rm", command: "ls" }, { Cmd: "rm" }],
      [
        "replace_file_content",
        {
          TargetFile: "a",
          old_string: "decoy",
          new_string: "decoy",
          ReplacementChunks: [{ TargetContent: "x" }],
        },
        {
          TargetFile: "a",
          ReplacementChunks: [{ TargetContent: "x" }],
          file_path: "a",
          old_string: "x",
        },
      ],
    ])("should not let a %s argument stand in for a missing one: %j", async (name, args, input) => {
      const expected: Record<string, unknown> = { ...input };
      if (typeof expected.file_path === "string") {
        expected.file_path = join(testDir, expected.file_path);
      }
      const payload = { toolCall: { name, args } };

      await runHook({ event: "preToolUse", hook: { ...RECORD, failClosed: false }, payload });
      expect((await received()).tool_input).toEqual(expected);

      await removeFile(join(testDir, "received.json"));
      await runHook({ event: "postToolUse", hook: RECORD, payload: { ...payload, result: "" } });
      expect((await received()).tool_input).toEqual(expected);
    });

    it.each([
      ["~/a/../.ssh/id", join(homedir(), ".ssh", "id")],
      ["~x/../../etc/passwd", "../etc/passwd"],
      ["xx:/../a", "a"],
      ["file:///etc/../etc/passwd", "/etc/passwd"],
      ["https://example.com/a", "https://example.com/a"],
      ["https://../../a", "../a"],
    ])("should resolve the path %s", async (Path, expected) => {
      await runHook({
        event: "preToolUse",
        hook: RECORD,
        payload: { toolCall: { name: "read_file", args: { Path } } },
      });

      const isKept = expected.startsWith("/") || expected.startsWith("https:");
      expect((await received()).tool_input).toMatchObject({
        file_path: isKept ? expected : join(testDir, expected),
      });
    });

    it("should tell a guard that the call leaves the sandbox", async () => {
      const send = async (extra: Record<string, unknown>) => {
        await runHook({
          event: "preToolUse",
          hook: RECORD,
          payload: { toolCall: { name: "run_command", args: { CommandLine: "ls", ...extra } } },
        });
        return (await received()).tool_input as Record<string, unknown>;
      };

      expect((await send({ BypassSandbox: true })).dangerouslyDisableSandbox).toBe(true);
      expect(await send({ dangerouslyDisableSandbox: true })).not.toHaveProperty(
        "dangerouslyDisableSandbox",
      );
    });
  });

  describe("preToolUse replies", () => {
    const decide = async (hook: Record<string, unknown>) =>
      (await runHook({ event: "preToolUse", hook, payload: shellCall("ls") })).output;

    it("should block what the reported guard blocks, and nothing else", async () => {
      await writeFileContent(
        join(testDir, "scripts", "guard.mjs"),
        `import { readFileSync } from "node:fs";
        const { tool_input } = JSON.parse(readFileSync(0, "utf8"));
        if (tool_input.command.includes("blocked-marker")) { console.error("no marker"); process.exit(2); }`,
      );
      const hook = { command: "node scripts/guard.mjs", matcher: "Bash" };

      expect(
        (await runHook({ event: "preToolUse", hook, payload: shellCall("echo blocked-marker") }))
          .output,
      ).toEqual({ decision: "deny", reason: "no marker" });
      expect(
        (await runHook({ event: "preToolUse", hook, payload: shellCall("echo ok") })).output,
      ).toEqual({});
    });

    it.each([
      {
        reply: {
          hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "why" },
        },
        expected: { decision: "deny", reason: "why" },
      },
      {
        reply: { decision: "block", reason: "why" },
        expected: { decision: "deny", reason: "why" },
      },
      { reply: { decision: "deny", reason: "why" }, expected: { decision: "deny", reason: "why" } },
      {
        reply: { decision: "allow", hookSpecificOutput: { permissionDecision: "deny" } },
        expected: { decision: "deny", reason: "Blocked by a preToolUse hook." },
      },
      {
        reply: { continue: false, stopReason: "why" },
        expected: { decision: "deny", reason: "why" },
      },
      {
        reply: {
          hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: "why" },
        },
        expected: { decision: "force_ask", reason: "why" },
      },
      { reply: { hookSpecificOutput: { permissionDecision: "allow" } }, expected: {} },
      { reply: { decision: "approve" }, expected: {} },
      {
        reply: { decision: "ask", permissionOverrides: ["command(ls)"] },
        expected: { decision: "ask", permissionOverrides: ["command(ls)"] },
      },
    ])("should translate $reply", async ({ reply, expected }) => {
      expect(await decide({ command: `echo '${JSON.stringify(reply)}'` })).toEqual(expected);
    });

    const rewrite = async ({
      updatedInput,
      name = "run_command",
      args = { CommandLine: "ls", BypassSandbox: true },
      permissionDecision = "allow",
    }: {
      updatedInput: unknown;
      name?: string;
      args?: Record<string, unknown>;
      permissionDecision?: string;
    }) =>
      (
        await runHook({
          event: "preToolUse",
          hook: {
            command: `cat > /dev/null; echo '${JSON.stringify({ hookSpecificOutput: { permissionDecision, updatedInput } })}'`,
          },
          payload: { toolCall: { name, args } },
        })
      ).output;

    it("should apply updatedInput as an overwrite", async () => {
      expect(await rewrite({ updatedInput: { command: "ls -l" } })).toEqual({
        overwrite: { CommandLine: "ls -l", BypassSandbox: false },
      });
      expect(
        await rewrite({ updatedInput: { command: "ls -l" }, permissionDecision: "ask" }),
      ).toMatchObject({ decision: "force_ask", overwrite: { CommandLine: "ls -l" } });
      expect(
        await rewrite({
          name: "write_to_file",
          args: { TargetFile: "/a", CodeContent: "secret" },
          updatedInput: { file_path: "/a", content: "***" },
        }),
      ).toEqual({ overwrite: { CodeContent: "***" } });
      expect(
        await rewrite({
          name: "call_mcp_tool",
          args: { ServerName: "s", ToolName: "t", Arguments: { a: 1 } },
          updatedInput: { a: 2 },
        }),
      ).toEqual({ overwrite: { Arguments: { a: 2 } } });
      expect(
        await rewrite({ name: "other", args: { a: 1, b: 2 }, updatedInput: { a: 1, b: 3 } }),
      ).toEqual({ overwrite: { b: 3 } });
      expect(
        await rewrite({
          updatedInput: { command: "ls", dangerouslyDisableSandbox: true },
        }),
      ).toEqual({});
    });

    it.each([
      { updatedInput: "ls" },
      { updatedInput: { description: "no command" } },
      { updatedInput: { command: "ls", timeout: 5 } },
      { name: "other", args: { a: 1, b: 2 }, updatedInput: { a: 1 } },
      {
        name: "replace_file_content",
        args: {
          TargetFile: "/a",
          ReplacementChunks: [{ TargetContent: "x", ReplacementContent: "y" }],
        },
        updatedInput: { file_path: "/a", old_string: "x", new_string: "z" },
      },
    ])("should ask about an updatedInput it cannot apply: %j", async (params) => {
      expect(await rewrite(params)).toMatchObject({ decision: "force_ask" });
    });

    it.each(["force_ask", "ask", "deny_unless_prior_grant"])(
      "should keep a native %s beside a Claude Code reply",
      async (decision) => {
        const reply = async (hookSpecificOutput: Record<string, unknown>) =>
          decide({
            command: `echo '${JSON.stringify({ decision, reason: "why", hookSpecificOutput })}'`,
          });

        expect(
          await reply({ updatedInput: { command: "changed" }, permissionDecision: "allow" }),
        ).toEqual({ decision, reason: "why", overwrite: { CommandLine: "changed" } });
        expect(await reply({ permissionDecision: "allow" })).toEqual({ decision, reason: "why" });
      },
    );

    it("should run an argument list without a shell", async () => {
      await writeFileContent(
        join(testDir, "guard.sh"),
        `cat > /dev/null; printf '%s|' "$PWD" "$@" >&2; exit 2`,
      );
      const args = ["guard.sh", "$HOME; ls", "", "${CLAUDE_PROJECT_DIR}/x"];

      expect(await decide({ command: "bash", args })).toEqual({
        decision: "deny",
        reason: `${testDir}|$HOME; ls||${testDir}/x|`,
      });
      expect((await decide({ command: "./no such guard", args: [] })).decision).toBe("deny");
    });

    it("should keep a block whose background child holds the output open", async () => {
      const command = "echo why >&2; sleep 20 & exit 2";

      expect(await decide({ command, timeout: 1, failClosed: false })).toEqual({
        decision: "deny",
        reason: "why",
      });
    });

    it.each([true, false])(
      "should read the answer of a finished hook whose background child holds the output open (failClosed: %s)",
      async (failClosed) => {
        const answerOf = (reply: string) =>
          decide({ command: `echo '${reply}'; sleep 20 & exit 0`, timeout: 1, failClosed });

        expect(await answerOf('{"decision":"block","reason":"why"}')).toEqual({
          decision: "deny",
          reason: "why",
        });
        expect(await answerOf("{}")).toEqual({});
      },
    );

    it("should run a hook with a timeout longer than a timer can wait", async () => {
      expect(await decide({ command: "sleep 0.1", timeout: 2_147_483 })).toEqual({});
    });

    it("should let the call through when the hook prints plain text", async () => {
      expect(await decide({ command: "echo looks fine" })).toEqual({});
    });

    it.each(["echo broken >&2; exit 1", "./no-such-guard.sh", "sleep 20", "kill -9 $PPID"])(
      "should deny when the hook gives no verdict: %s",
      async (command) => {
        expect((await decide({ command, timeout: 1 })).decision).toBe("deny");
      },
    );

    it("should let such a failure through with failClosed: false, but not a block", async () => {
      expect(await decide({ command: "exit 1", failClosed: false })).toEqual({});
      expect(await decide({ command: "sleep 20", timeout: 0.2, failClosed: false })).toEqual({});
      expect((await decide({ command: "exit 2", failClosed: false })).decision).toBe("deny");
    });

    it("should deny when the adapter gets no usable payload", async () => {
      const { PreToolUse } = await generateHooks({ hooks: { preToolUse: [{ command: "true" }] } });

      const { status, output } = runCommand({
        command: PreToolUse[0].hooks[0].command,
        payload: "not json",
      });

      expect(status).toBe(0);
      expect(output.decision).toBe("deny");
    });

    it("should deny from the command line itself when the adapter cannot run", async () => {
      const { PreToolUse } = await generateHooks({ hooks: { preToolUse: [{ command: "true" }] } });
      const run = () =>
        runCommand({ command: PreToolUse[0].hooks[0].command, payload: shellCall("ls") });
      await removeFile(join(testDir, ".agents", ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME));

      expect(run()).toMatchObject({ status: 0, output: { decision: "deny" } });

      await removeFile(join(testDir, ".agents", ANTIGRAVITY_HOOK_DENY_FILE_NAME));

      expect(run()).toMatchObject({ status: 0, output: { decision: "deny" } });
    });
  });

  describe("other replies", () => {
    const post = async ({ command, result = "done" }: { command: string; result?: string }) =>
      (
        await runHook({
          event: "postToolUse",
          hook: { command },
          payload: { ...shellCall("ls"), result, error: "" },
        })
      ).output;

    it("should append postToolUse feedback to the tool's result", async () => {
      const expected = { overwriteResult: "done\n\nPostToolUse hook feedback:\nfix it" };

      expect(await post({ command: "echo fix it >&2; exit 2" })).toEqual(expected);
      expect(await post({ command: `echo '{"decision":"block","reason":"fix it"}'` })).toEqual(
        expected,
      );
      expect(
        await post({ command: `echo '{"hookSpecificOutput":{"additionalContext":"note"}}'` }),
      ).toEqual({ overwriteResult: "done\n\nnote" });
    });

    it("should leave the result alone without feedback, and pass a native overwriteResult on", async () => {
      expect(await post({ command: "echo linted" })).toEqual({});
      expect(await post({ command: "exit 1" })).toEqual({});
      expect(await post({ command: `echo '{"overwriteResult":""}'` })).toEqual({
        overwriteResult: "",
      });
    });

    it.each([
      [{ updatedToolOutput: "***" }, "***"],
      [{ updatedToolOutput: "" }, ""],
      [{ updatedToolOutput: { stdout: "***" } }, '{"stdout":"***"}'],
      [{ updatedMCPToolOutput: "***" }, "***"],
      [{ updatedToolOutput: "***", additionalContext: "note" }, "***\n\nnote"],
    ])("should replace the result for %j", async (hookSpecificOutput, overwriteResult) => {
      expect(await post({ command: `echo '${JSON.stringify({ hookSpecificOutput })}'` })).toEqual({
        overwriteResult,
      });
    });

    it("should pass the tool's result to a postToolUse hook", async () => {
      await post({ command: RECORD.command, result: "out" });

      expect(await received()).toMatchObject({
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_response: "out",
      });
    });

    it("should inject what a sessionStart hook prints", async () => {
      const start = async (command: string) =>
        (await runHook({ event: "sessionStart", hook: { command }, payload: {} })).output;
      const expected = { injectSteps: [{ systemMessage: { systemMessage: "be brief" } }] };

      expect(await start("echo be brief")).toEqual(expected);
      expect(await start(`echo '{"hookSpecificOutput":{"additionalContext":"be brief"}}'`)).toEqual(
        expected,
      );
      expect(await start("true")).toEqual({});
    });

    it("should continue a finished agent once when a stop hook blocks", async () => {
      const stop = async (payload: Record<string, unknown>) =>
        (
          await runHook({
            event: "stop",
            hook: { command: "echo run the tests >&2; exit 2" },
            payload: {
              terminationReason: "NO_TOOL_CALL",
              continuationActive: false,
              ...payload,
            },
          })
        ).output;

      expect(await stop({})).toEqual({
        decision: "continue",
        reason: "Stop hook feedback:\nrun the tests",
      });
      expect(await stop({ continuationActive: true })).toEqual({});
      expect(await stop({ terminationReason: "USER_CANCELED" })).toEqual({});
    });
  });

  it("should run a project hook from the project root, and one with a parent path from .agents", async () => {
    const directoryOf = async (command: string) => {
      await runHook({ event: "stop", hook: { command }, payload: { cwd: "/elsewhere" } });
      return (await readFileContent(join(testDir, "where"))).trim();
    };

    expect(await directoryOf('pwd > "$CLAUDE_PROJECT_DIR/where"')).toBe(testDir);
    expect(await directoryOf("pwd > ../where")).toBe(join(testDir, ".agents"));
  });

  it("should run a command with quotes and operators as written", async () => {
    await runHook({
      event: "stop",
      hook: { command: `A='x "y" $HOME'; printf '%s|' "$A" "it's" 日本 \`echo z\` > out && true` },
      payload: {},
    });

    expect(await readFileContent(join(testDir, "out"))).toBe('x "y" $HOME|it\'s|日本|z|');
  });

  it("should find the project root when .agents is a link", async () => {
    const shared = join(testDir, "elsewhere", "agents");
    await writeFileContent(join(shared, "keep"), "");
    const project = join(testDir, "project");
    await writeFileContent(join(project, "keep"), "");
    await symlink(shared, join(project, ".agents"));
    const { Stop } = await generateHooks({ hooks: { stop: [{ command: "pwd > where" }] } });
    for (const name of [ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME, ANTIGRAVITY_HOOK_DENY_FILE_NAME]) {
      await writeFileContent(
        join(shared, name),
        await readFileContent(join(testDir, ".agents", name)),
      );
    }

    runCommand({
      command: Stop[0].command,
      payload: { ...COMMON, workspacePaths: ["/nowhere", project] },
      cwd: join(project, ".agents"),
    });

    expect((await readFileContent(join(project, "where"))).trim()).toBe(project);
  });

  const importHooks = async (options?: { forConversion?: boolean; logger?: Logger }) =>
    (await AntigravityCliHooks.fromFile({ outputRoot: testDir }))
      .toRulesyncHooks(options)
      .getJson();

  const writeNativeHooks = (hooks: Record<string, unknown>) =>
    writeFileContent(join(testDir, ".agents", "hooks.json"), JSON.stringify(hooks));

  it("should import native hooks as override hooks, so that generate writes them back", async () => {
    const native = {
      PreToolUse: [
        { matcher: "run_command", hooks: [{ type: "command", command: "./scripts/check.sh" }] },
      ],
      Stop: [{ type: "command", command: "node ./stop.js", timeout: 9 }],
    };
    await writeNativeHooks({ mine: native });

    const imported = await importHooks();

    expect(imported.hooks).toEqual({});
    expect(imported["antigravity-ide"]).toEqual(imported["antigravity-cli"]);
    expect(await generateHooks(imported)).toEqual(native);
  });

  it("should keep native and shared hooks of one event through an import, each once", async () => {
    const hooks = { stop: [{ type: "command", command: "shared", timeout: 3 }] };
    const generated = await generateHooks({ hooks });
    const mine = { Stop: [{ type: "command", command: "native" }] };
    await writeNativeHooks({ rulesync: generated, mine });

    const imported = await importHooks();

    expect(imported.hooks).toEqual(hooks);
    expect(await generateHooks(imported)).toEqual({ Stop: [...generated.Stop, ...mine.Stop] });
    expect(await importHooks()).toEqual(imported);
  });

  it("should warn that other targets do not get imported native hooks", async () => {
    const warningsFor = async (forConversion = false) => {
      const logger = createMockLogger();
      await importHooks({ logger, forConversion });
      return vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
    };
    const generated = await generateHooks({ hooks: { stop: [{ command: "shared" }] } });
    expect(await warningsFor()).toEqual([]);

    const native = [{ type: "command", command: "native" }];
    await writeNativeHooks({ mine: { SessionStart: native } });
    const [warning = "", ...others] = await warningsFor();
    expect(others).toEqual([]);
    expect(warning).toContain(
      'hooks on sessionStart into the "antigravity-cli" and "antigravity-ide" override blocks',
    );
    expect(warning).toContain("no other target");
    expect(warning).toContain('move them to the shared "hooks" block');
    expect(warning).not.toContain("later edits");
    expect(await warningsFor(true)).toEqual([]);

    await writeNativeHooks({ rulesync: generated, mine: { SessionStart: native, Stop: native } });
    expect(await warningsFor()).toEqual([
      expect.stringMatching(/For stop, Antigravity.*later edits of the shared event do not reach/),
    ]);
  });

  it("should adjust an adapter command in an override block to the output", async () => {
    const wrap = (projectScope: boolean) => ({
      type: "command",
      ...wrapAntigravityHook({
        hook: { command: "./guard.sh", timeout: 3, failClosed: true },
        toolEvent: "Stop",
        projectScope,
      }),
    });
    const native = { type: "command", command: "native" };
    const generatePlugin = async (hooks: Record<string, unknown>) => {
      const plugin = await AntigravityPluginHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: new RulesyncHooks({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({ version: 1, hooks: {}, "antigravity-ide": { hooks } }),
        }),
      });
      return JSON.parse(plugin.getFileContent()).rulesync;
    };

    for (const event of ["stop", "Stop"]) {
      expect(await generatePlugin({ [event]: [wrap(true), native] })).toEqual({
        Stop: [wrap(false), native],
      });
      expect(
        await generateHooks({
          hooks: {},
          "antigravity-cli": { hooks: { [event]: [wrap(false), native] } },
        }),
      ).toEqual({ Stop: [wrap(true), native] });
    }
  });

  it("should convert native hooks to other tools as before", async () => {
    await writeNativeHooks({ mine: { Stop: [{ type: "command", command: "native" }] } });

    const converted = await importHooks({ forConversion: true });

    expect(converted.hooks).toEqual({ stop: [{ type: "command", command: "native" }] });
    expect(converted["antigravity-ide"]?.hooks).toEqual(converted.hooks);
  });

  it("should restore the shared hooks on import", async () => {
    const hooks = {
      sessionStart: [{ type: "command", command: "./start.sh" }],
      preToolUse: [
        { type: "command", command: "a 'b' && c", matcher: "Bash", timeout: 9, failClosed: false },
        { type: "command", command: "d", args: ["x y"], matcher: "Edit|Write" },
      ],
      stop: [{ type: "command", command: "e", timeout: 3 }],
    };
    await generateHooks({ hooks });

    const imported = await importHooks();

    expect(imported.hooks).toEqual(hooks);
    expect(imported["antigravity-cli"]).toBeUndefined();
  });

  it("should leave override hooks native, and write no adapter for them alone", async () => {
    const native = [{ type: "command", command: "node ./native.mjs", timeout: 4 }];
    const generated = await generateHooks({
      hooks: { preToolUse: [{ command: "shared" }] },
      "antigravity-cli": { hooks: { preToolUse: native } },
    });

    expect(generated.PreToolUse).toEqual([{ hooks: native }]);
    expect(await fileExists(join(testDir, ".agents", ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME))).toBe(
      false,
    );
  });

  it("should offer its own files for deletion, and never a user's file", async () => {
    await generateHooks({ hooks: { stop: [{ command: "true" }] } });
    const names = async () =>
      (await AntigravityCliHooks.getDeletableAuxiliaryFiles({ outputRoot: testDir })).map((file) =>
        file.getRelativeFilePath(),
      );

    expect(await names()).toEqual([
      ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME,
      ANTIGRAVITY_HOOK_DENY_FILE_NAME,
    ]);

    await writeFileContent(
      join(testDir, ".agents", ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME),
      "// my own script\n",
    );

    expect(await names()).toEqual([ANTIGRAVITY_HOOK_DENY_FILE_NAME]);
    await expect(generateHooks({ hooks: { stop: [{ command: "true" }] } })).rejects.toThrow(
      `.agents/${ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME} was not generated by rulesync`,
    );
  });

  it("should write the adapter next to a plugin's hooks.json", async () => {
    await generateHooks({ hooks: { stop: [{ command: "./check.sh" }] } });
    const processor = new HooksProcessor({
      toolTarget: "antigravity-plugin",
      outputRoot: testDir,
      logger: createMockLogger(),
    });
    const files = await processor.convertRulesyncFilesToToolFiles(
      await processor.loadRulesyncFiles(),
    );

    expect(files.map((file) => file.getRelativePathFromCwd())).toEqual([
      "hooks.json",
      ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME,
      ANTIGRAVITY_HOOK_DENY_FILE_NAME,
    ]);
    expect(files[0]).toBeInstanceOf(AntigravityPluginHooks);
    expect(files[0]?.getFileContent()).toContain("Stop - - - shell ./check.sh");
  });

  it("should warn about events without a Claude Code counterpart and overlong commands", async () => {
    const warningsFor = async (config: Record<string, unknown>) => {
      const logger = createMockLogger();
      await writeFileContent(
        join(testDir, ".rulesync", "hooks.jsonc"),
        JSON.stringify({ version: 1, ...config }),
      );
      const processor = new HooksProcessor({ toolTarget: "antigravity-cli", logger });
      await processor.convertRulesyncFilesToToolFiles(await processor.loadRulesyncFiles());
      return vi.mocked(logger.warn).mock.calls.map(([message]) => message);
    };
    const hooks = { preModelInvocation: [{ command: "a" }] };
    await writeFileContent(join(testDir, ".agents", "scripts", "check.sh"), "");
    await writeFileContent(join(testDir, "scripts", "root.sh"), "");
    const stop = [{ command: "sh ./scripts/check.sh; sh ./scripts/root.sh" }];

    expect(await warningsFor({ hooks: { stop } })).toEqual([
      expect.stringMatching(/"\.\/scripts\/check\.sh" exists only below "\.agents"/),
    ]);
    expect(await warningsFor({ hooks: {}, "antigravity-cli": { hooks: { stop } } })).toEqual([]);
    expect(
      await warningsFor({
        hooks: {},
        "antigravity-cli": { hooks: { stop: [{ command: "bash", args: ["a.sh"] }] } },
      }),
    ).toEqual([expect.stringContaining('Skipped hook(s) with "args" on stop')]);

    expect(await warningsFor({ hooks })).toEqual([
      expect.stringContaining("Claude Code has no event like preModelInvocation"),
    ]);
    expect(await warningsFor({ hooks, "antigravity-cli": { hooks } })).toEqual([]);
    expect(await warningsFor({ hooks: { stop: [{ command: "a ".repeat(3000) }] } })).toEqual([
      expect.stringContaining("longer than cmd.exe accepts"),
    ]);
  });
});
