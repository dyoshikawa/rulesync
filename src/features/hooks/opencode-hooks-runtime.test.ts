import { spawn } from "node:child_process";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { beforeEach, describe, expect, it } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { CANONICAL_TO_OPENCODE_EVENT_NAMES, OPENCODE_HOOK_EVENTS } from "../../types/hooks.js";
import { readFileContent, writeFileContent } from "../../utils/file.js";
import { OpencodeHooks } from "./opencode-hooks.js";
import { generateOpencodeStylePluginCode } from "./opencode-style-generator.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

// These tests mostly wait for real timers of real processes, so they run concurrently: each one
// has a directory of its own and shares no state with the others.
describe.concurrent("OpencodeHooks generated plugin at runtime (real Bun)", () => {
  // Records each run: argv, stdin, BUN_BE_BUN and a variable only `.env` sets; prints
  // `visible-<name>` and exits with the given code.
  const HOOK_SCRIPT = [
    'const fs = require("node:fs");',
    'let stdin = "";',
    'process.stdin.on("data", (c) => (stdin += c)).on("end", () => {',
    "  const [name, code, ...rest] = process.argv.slice(2);",
    "  const BUN_BE_BUN = process.env.BUN_BE_BUN ?? null, RS_DOTENV = process.env.RS_DOTENV || null;",
    '  fs.appendFileSync("rec.jsonl", JSON.stringify({ name, rest, stdin, BUN_BE_BUN, RS_DOTENV }) + "\\n");',
    '  process.stdout.write("visible-" + name + "\\n");',
    "  process.exit(Number(code));",
    "});",
  ].join("\n");

  /**
   * Loads the plugin under the real `bun` with an open stdin, as OpenCode's own is (the TTY,
   * or the pipe of `opencode serve --stdio`), runs `body` (with `hooks`, `push` and `call` in
   * scope) and returns each call's outcome, the subscribed event types, the hook records and
   * what Bun printed.
   */
  type HookRecord = { name: string; rest: string[]; stdin: string } & Record<string, unknown>;
  type RunResult = { out: string[]; types: string[][]; records: HookRecord[]; printed: string };
  type PluginRun = { content: string; prelude: string; body: string };
  const payloadOf = (record?: HookRecord): unknown => JSON.parse(record?.stdin ?? "null");
  const runInDir = async (
    testDir: string,
    { content, prelude, body }: PluginRun,
  ): Promise<RunResult> => {
    await writeFileContent(join(testDir, "hook.cjs"), HOOK_SCRIPT);
    await writeFileContent(join(testDir, "rec.jsonl"), "");
    await writeFileContent(join(testDir, ".env"), "RS_DOTENV=leaked\n");
    const pluginPath = join(testDir, "plugin.mjs");
    await writeFileContent(pluginPath, content);
    const outPath = join(testDir, "out.json");
    const runnerPath = join(testDir, "runner.mjs");
    await writeFileContent(
      runnerPath,
      [
        `const mod = await import(${JSON.stringify(pathToFileURL(pluginPath).href)});`,
        `const directory = ${JSON.stringify(testDir)};`,
        "let hooks = {}; const types = []; const out = []; let push;",
        "const domain = (d) => ({ hook: async (n, h) => { hooks[d + ':' + n] = h; return { dispose: async () => {} }; } });",
        "const subscribe = (o) => { types.push(o.types); return { [Symbol.asyncIterator]: () => ({ next: () => new Promise((r) => { push = (e) => r({ value: e, done: false }); }) }) }; };",
        "const ctx = { location: { directory }, tool: domain('tool'), session: domain('session'), event: { subscribe } };",
        "const call = async (fn) => { try { await fn(); out.push('ok'); } catch (e) { out.push('threw: ' + e.message); } };",
        prelude,
        body,
        `await Bun.write(${JSON.stringify(outPath)}, JSON.stringify({ out, types }));`,
        "process.exit(0);",
      ].join("\n"),
    );
    const child = spawn("bun", [runnerPath], { stdio: ["pipe", "pipe", "inherit"] });
    let printed = "";
    child.stdout.on("data", (chunk) => (printed += chunk));
    const exit = await new Promise<number | "timeout">((resolve) => {
      const timer = setTimeout(() => (child.kill(), resolve("timeout")), 30_000);
      child.on("exit", (code) => (clearTimeout(timer), resolve(code ?? 1)));
    });
    expect(exit).toBe(0);
    const records = (await readFileContent(join(testDir, "rec.jsonl")))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as HookRecord);
    return { ...JSON.parse(await readFileContent(outPath)), records, printed };
  };

  /** What each test gets: its own directory, and helpers that work in it. */
  type OwnDir = {
    testDir: string;
    generate: (config: Record<string, unknown>) => string;
    runUnderBun: (run: PluginRun) => Promise<RunResult>;
  };

  beforeEach<OwnDir>(async (context) => {
    const { testDir, cleanup } = await setupTestDirectory();
    context.testDir = testDir;
    context.generate = (config) =>
      OpencodeHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: new RulesyncHooks({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({ version: 1, ...config }),
          validate: false,
        }),
        validate: false,
      }).getFileContent();
    context.runUnderBun = (run) => runInDir(testDir, run);
    return cleanup;
  });

  const LEFTOVER_DENY =
    "console.log(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'kept' } })); require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'inherit' }).unref()";

  // POSIX only: the stand-in host is a script run through its shebang.
  it.runIf(process.platform !== "win32")<OwnDir>(
    "falls back when the Bun CLI probe never settles, and does not probe again for a while",
    async ({ testDir, generate, runUnderBun }) => {
      // Stands in for a host binary whose probe hangs: it ignores SIGTERM and only exits at 60 s.
      const host = [
        "#!/usr/bin/env node",
        'require("node:fs").appendFileSync("probes.txt", "probe\\n");',
        'process.on("SIGTERM", () => {});',
        "setTimeout(() => {}, 60000);",
      ].join("\n");
      const hostPath = join(testDir, "host.cjs");
      await writeFileContent(hostPath, host);
      await chmod(hostPath, 0o755);
      const { out, records } = await runUnderBun({
        content: generate({ hooks: { postToolUse: [{ command: "node hook.cjs post 0" }] } }),
        prelude: [
          // The 10 s deadline comes as soon as the probe hangs. Only it ends the probe, so a command
          // that asks for no such timer did not wait for one.
          "const realSetTimeout = globalThis.setTimeout; let delays = [];",
          "const probed = () => (require('node:fs').statSync(directory + '/probes.txt', { throwIfNoEntry: false })?.size ?? 0) > 0;",
          "globalThis.setTimeout = (fn, ms, ...args) => {",
          "  delays.push(ms);",
          "  if (ms !== 10000) return realSetTimeout(fn, ms, ...args);",
          "  const timer = setInterval(() => probed() && (clearInterval(timer), fn(...args)), 20);",
          "  return timer;",
          "};",
          `process.execPath = ${JSON.stringify(hostPath)};`,
          "await mod.default.setup(ctx);",
        ].join("\n"),
        body: [
          "for (const _ of [1, 2]) {",
          "  delays = [];",
          "  await call(() => hooks['tool:execute.after']({ tool: 'write', input: {}, status: 'completed' }));",
          "  out.push(delays.includes(10000) ? 'after the deadline' : 'at once');",
          "}",
          "out.push((await Bun.file(directory + '/probes.txt').text()).trim());",
        ].join("\n"),
      });

      expect(out).toEqual(["ok", "after the deadline", "ok", "at once", "probe"]);
      expect(records.map((record) => record.name)).toEqual(["post", "post"]);
    },
    60_000,
  );

  it<OwnDir>("feeds payloads to every reader, blocks only in hooks that run before their action", async ({
    testDir,
    generate,
    runUnderBun,
  }) => {
    const content = generate({
      hooks: {
        preToolUse: [
          { matcher: "^bash$", command: "node hook.cjs pre 0" },
          // Denies through JSON, then leaves a process holding its output: the deny must survive.
          { matcher: "^edit$", command: `node -e "${LEFTOVER_DENY}"` },
        ],
        beforeShellExecution: [{ command: "node hook.cjs shell-gate 1" }],
        postToolUse: [
          {
            command:
              'node hook.cjs post 0 && node hook.cjs post-b 0 $(node hook.cjs sub 0) "quote\\"inner"',
          },
          { command: "node hook.cjs post-fail 1 # a trailing comment" },
        ],
        stop: [{ command: "node hook.cjs fails 3" }, { command: "node hook.cjs stop 0" }],
      },
    });
    const { out, types, records, printed } = await runUnderBun({
      content,
      prelude: "await mod.default.setup(ctx);",
      body: [
        "await call(() => hooks['tool:execute.before']({ tool: 'shell', sessionID: 's1', id: 'c1', input: { command: 'rm -rf /' } }));",
        "await call(() => hooks['tool:execute.before']({ tool: 'edit', input: {} }));",
        "await call(() => hooks['tool:execute.after']({ tool: 'write', sessionID: 's1', id: 'c2', input: { path: 'a' }, status: 'completed', result: { ok: 1 } }));",
        "await call(() => hooks['session:experimental.idle']({ sessionID: 's1', background: [] }));",
      ].join("\n"),
    });

    // `shell` matches `^bash$` through its OpenCode 1.x name; the guard allows, then the
    // shell gate's non-zero exit blocks the call, as it did before; postToolUse only logs.
    // A stop command exiting with 3 is only logged: it neither continues the agent nor fails
    // the execution.
    expect(out).toEqual([
      "threw: [rulesync-hooks] beforeShellExecution hook exited with code 1",
      "threw: kept",
      "ok",
      "ok",
    ]);
    expect(types).toEqual([
      ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
    ]);
    const byName = Object.fromEntries(records.map((record) => [record.name, record]));
    expect(payloadOf(byName.pre)).toEqual({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_use_id: "c1",
      tool_name: "shell",
      tool_input: { command: "rm -rf /" },
      cwd: testDir,
    });
    expect(payloadOf(byName.post)).toMatchObject({
      hook_event_name: "PostToolUse",
      tool_input: { path: "a" },
      tool_response: { ok: 1 },
    });
    // The first reader consumes the payload; `$(...)` and later parts see its end.
    expect([byName.sub?.stdin, byName["post-b"]?.stdin]).toEqual(["", ""]);
    expect(byName["post-b"]?.rest).toEqual(["visible-sub", 'quote"inner']);
    expect(byName["post-fail"]?.rest).toEqual([]);
    expect(payloadOf(byName.stop)).toEqual({
      hook_event_name: "Stop",
      session_id: "s1",
      stop_hook_active: false,
      cwd: testDir,
    });
    expect(byName.fails).toBeDefined();
    // Bun Shell has no `unset`: the command sees an empty `BUN_BE_BUN`, which Bun treats as unset.
    expect(records.every((record) => record.BUN_BE_BUN === "" && record.RS_DOTENV === null)).toBe(
      true,
    );
    expect(printed).toContain("visible-post-b");
  }, 60_000);

  it<OwnDir>("continues the agent once when a stop command exits with code 2", async ({
    generate,
    runUnderBun,
  }) => {
    const content = generate({
      hooks: {
        stop: [
          { command: "node hook.cjs block 2" },
          { command: "node hook.cjs fails 1" },
          { command: "node hook.cjs stop 0" },
        ],
      },
    });
    const { out, records } = await runUnderBun({
      content,
      prelude: [
        "console.error = (message) => out.push('error: ' + message);",
        "ctx.session.synthetic = async ({ sessionID, text }) => out.push('synthetic ' + sessionID + ': ' + JSON.stringify(text));",
        "await mod.default.setup(ctx);",
      ].join("\n"),
      body: [
        "const idle = (event) => call(() => hooks['session:experimental.idle'](event));",
        "await idle({ sessionID: 's1', background: [] });",
        // The hook runs again after the admitted input: the commands run, the session stops.
        "await idle({ sessionID: 's1', background: [] });",
        // The next idle may continue again.
        "await idle({ sessionID: 's1', background: [] });",
      ].join("\n"),
    });

    const exitedWith1 = "error: [rulesync-hooks] stop hook exited with code 1: visible-fails";
    const continued = `synthetic s1: ${JSON.stringify("Stop hook feedback:\nvisible-block")}`;
    expect(out).toEqual([
      exitedWith1,
      continued,
      "ok",
      exitedWith1,
      "ok",
      exitedWith1,
      continued,
      "ok",
    ]);
    expect(records.map((record) => record.name)).toEqual(
      Array.from({ length: 3 }, () => ["block", "fails", "stop"]).flat(),
    );
    expect(
      records
        .filter((record) => record.name === "stop")
        .map((record) => (payloadOf(record) as { stop_hook_active: boolean }).stop_hook_active),
    ).toEqual([false, true, false]);
  }, 60_000);

  it<OwnDir>("adds a postToolUse command's exit-2 stderr to the tool result the model sees", async ({
    testDir,
    generate,
    runUnderBun,
  }) => {
    // Prints `out-<name>` to stdout and `err-<name>` (with a control character) to stderr.
    await writeFileContent(
      join(testDir, "post.cjs"),
      [
        'process.stdin.resume().on("end", () => {',
        "  const [name, code] = process.argv.slice(2);",
        '  process.stdout.write("out-" + name + "\\n");',
        '  if (name !== "silent") process.stderr.write("err-\\u0007" + name + "\\n");',
        "  process.exit(Number(code));",
        "});",
      ].join("\n"),
    );
    const content = generate({
      hooks: {
        postToolUse: [
          { matcher: "Write|Edit", command: "node post.cjs lint 2" },
          { matcher: "Edit", command: "node post.cjs silent 2" },
          { command: "node post.cjs ok 0" },
          { command: "node post.cjs fails 1" },
        ],
        postToolUseFailure: [{ command: "node post.cjs failure 2" }],
      },
    });
    const run = (setup: string) =>
      runUnderBun({
        content,
        prelude: [
          "console.error = (message) => out.push('error: ' + message);",
          setup,
          "const after = async (event) => (await call(() => hooks['tool:execute.after'](event)), out.push(JSON.stringify(event.status === 'error' ? event.error : event.result)));",
        ].join("\n"),
        body: [
          // OpenCode 2.x carries the text twice, in `output` and in `content` parts.
          "await after({ tool: 'write', input: { path: 'a.ts' }, status: 'completed', result: { output: 'Created a.ts', content: [{ type: 'text', text: 'Created a.ts' }], metadata: { m: 1 } } });",
          "await after({ tool: 'edit', input: { filePath: 'a.ts' }, status: 'completed', result: { content: 'Edited a.ts' } });",
          // No content: it stands for the (structured) output, which is kept ahead of the feedback.
          "await after({ tool: 'write', input: {}, status: 'completed', result: { output: { ok: true }, content: [] } });",
          "await after({ tool: 'read', input: {}, status: 'completed', result: { output: 'file text' } });",
          "await after({ tool: 'write', input: {}, status: 'error', error: { message: 'disk full' } });",
        ].join("\n"),
      });
    const { out, printed } = await run("await mod.default.setup(ctx);");
    // A host binary that is not the Bun CLI: Bun Shell runs the commands, with the same outcome.
    const fallback = await run(
      `process.execPath = ${JSON.stringify(process.execPath)};\nawait mod.default.setup(ctx);`,
    );

    const feedback = "PostToolUse hook feedback:\\nerr-lint";
    const exitedWith1 = "error: [rulesync-hooks] postToolUse hook exited with code 1";
    const failureExited = "error: [rulesync-hooks] postToolUseFailure hook exited with code 2";
    expect(out).toEqual([
      exitedWith1,
      "ok",
      `{"output":"Created a.ts\\n\\n${feedback}","content":[{"type":"text","text":"Created a.ts"},{"type":"text","text":"${feedback}"}],"metadata":{"m":1}}`,
      exitedWith1,
      "ok",
      // A command that writes no stderr still reports its exit code 2.
      `{"content":"Edited a.ts\\n\\n${feedback}\\n\\nPostToolUse hook feedback:\\npostToolUse hook exited with code 2."}`,
      exitedWith1,
      "ok",
      `{"output":{"ok":true},"content":[{"type":"text","text":"{\\"ok\\":true}"},{"type":"text","text":"${feedback}"}]}`,
      // No matcher hits `read`: exit 0 and other codes leave the result as it was.
      exitedWith1,
      "ok",
      '{"output":"file text"}',
      // postToolUseFailure stays observe-only.
      failureExited,
      "ok",
      '{"message":"disk full"}',
    ]);
    expect(fallback.out).toEqual(out);
    // stdout still reaches the host.
    for (const { printed: hostOutput } of [{ printed }, fallback]) {
      expect(hostOutput).toContain("out-lint");
      expect(hostOutput).toContain("out-ok");
    }
  }, 60_000);

  for (const [shell, setup] of [
    ["the Bun CLI", "await mod.default.setup(ctx);"],
    [
      "Bun Shell",
      `process.execPath = ${JSON.stringify(process.execPath)};\nawait mod.default.setup(ctx);`,
    ],
  ] as const) {
    it<OwnDir>(`passes a timed-out postToolUse command's stderr on to the host and keeps feedback for any output (${shell})`, async ({
      testDir,
      generate,
      runUnderBun,
    }) => {
      await writeFileContent(
        join(testDir, "slow.cjs"),
        'process.stderr.write("before-timeout\\n"); setTimeout(() => process.exit(0), 2000);',
      );
      await writeFileContent(
        join(testDir, "lint.cjs"),
        'process.stderr.write("lint-error\\n"); process.exit(2);',
      );
      const content = generate({
        hooks: {
          postToolUse: [{ command: "node slow.cjs", timeout: 1 }, { command: "node lint.cjs" }],
        },
      });
      const { out } = await runUnderBun({
        content,
        prelude: [
          "console.error = (message) => out.push('error: ' + message);",
          "const written = [];",
          "process.stderr.write = (chunk) => (written.push(String(chunk)), true);",
          setup,
        ].join("\n"),
        body: [
          // An output JSON cannot hold falls back to `String`, like OpenCode's own `stringify`;
          // this one serializes once, for the stdin payload, then throws.
          "let serialized = 0;",
          "const output = { toJSON: () => { if (serialized++) throw new Error('no JSON'); return 'once'; }, toString: () => 'as-string' };",
          "const event = { tool: 'write', input: {}, status: 'completed', result: { output, content: [] } };",
          "await call(() => hooks['tool:execute.after'](event));",
          "out.push(JSON.stringify(event.result.content));",
          // On Bun Shell the command is not killed: its output arrives when it ends.
          "for (let i = 0; i < 400 && !(written.join('').includes('before-timeout') && written.join('').includes('lint-error')); i++) await Bun.sleep(25);",
          // Order-free: on Bun Shell the timed-out command's stderr arrives after the next one's.
          "out.push('stderr: ' + JSON.stringify(written.join('').split('\\n').filter(Boolean).sort()));",
        ].join("\n"),
      });

      expect(out).toEqual([
        "error: [rulesync-hooks] postToolUse hook timed out after 1s",
        "ok",
        '[{"type":"text","text":"as-string"},{"type":"text","text":"PostToolUse hook feedback:\\nlint-error"}]',
        'stderr: ["before-timeout","lint-error"]',
      ]);
    }, 60_000);
  }

  it<OwnDir>("waits for the session's own background jobs but not its shells, and never fails the execution", async ({
    generate,
    runUnderBun,
  }) => {
    const content = generate({
      hooks: { stop: [{ command: "node hook.cjs block 2" }] },
    });
    const { out, records } = await runUnderBun({
      content,
      prelude: [
        "console.error = (message) => out.push('error: ' + message);",
        "ctx.session.synthetic = async () => { throw new Error('gone'); };",
        "await mod.default.setup(ctx);",
      ].join("\n"),
      body: [
        "const idle = (event) => call(() => hooks['session:experimental.idle'](event));",
        "await idle({ sessionID: 's1', background: [{ kind: 'subagent', sessionID: 's1' }] });",
        "await idle({ sessionID: 's1', background: [{ kind: 'codemode', sessionID: 's1', jobID: 'j' }] });",
        "out.push('waited');",
        "await idle({ sessionID: 's1', background: [{ kind: 'shell', sessionID: 's1', shellID: 'x', command: 'serve' }, { kind: 'subagent', sessionID: 'child' }] });",
      ].join("\n"),
    });

    // The admitting call throws: it is logged, and the hook still resolves.
    expect(out).toEqual(["ok", "ok", "waited", "error: [rulesync-hooks] stop hook failed:", "ok"]);
    expect(records.map((record) => record.name)).toEqual(["block"]);
  }, 60_000);

  it<OwnDir>("falls back to observing session.execution.succeeded until the idle hook runs", async ({
    testDir,
    generate,
    runUnderBun,
  }) => {
    // Before OpenCode 2.2.1 the host stores the unknown `experimental.idle` registration
    // and never triggers it, as this mock does until the test calls it.
    const content = generate({
      hooks: { stop: [{ command: "node hook.cjs stop 2" }] },
    });
    const { out, types, records } = await runUnderBun({
      content,
      prelude: [
        QUEUED_EVENTS_PRELUDE,
        "ctx.session.synthetic = async ({ sessionID }) => out.push('synthetic ' + sessionID);",
        "ctx.session.get = async ({ sessionID }) => (sessionID === 'child' ? { parentID: 's1' } : { id: sessionID });",
        "await mod.default.setup(ctx);",
      ].join("\n"),
      body: [
        "const recorded = async () => (await Bun.file(directory + '/rec.jsonl').text()).split('\\n').filter(Boolean).length;",
        "const settle = async (count) => { for (let i = 0; i < 400 && (await recorded()) < count; i++) await Bun.sleep(25); await Bun.sleep(200); };",
        // A subagent's execution never runs stop commands.
        "push({ type: 'session.execution.succeeded', data: { sessionID: 'child' } });",
        "push({ type: 'session.execution.succeeded', data: { sessionID: 's1' } });",
        "await settle(1);",
        // Once the idle hook runs, the fallback stands down: one run per execution.
        "await call(() => hooks['session:experimental.idle']({ sessionID: 's1', background: [] }));",
        "push({ type: 'session.execution.succeeded', data: { sessionID: 's1' } });",
        "await settle(2);",
      ].join("\n"),
    });

    // The fallback only observes: exit code 2 does not continue the agent there.
    expect(out).toEqual(["synthetic s1", "ok"]);
    expect(types).toEqual([
      ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
    ]);
    expect(records.map((record) => payloadOf(record))).toEqual([
      { hook_event_name: "Stop", session_id: "s1", stop_hook_active: false, cwd: testDir },
      { hook_event_name: "Stop", session_id: "s1", stop_hook_active: false, cwd: testDir },
    ]);
  }, 60_000);

  it<OwnDir>("skips subagent sessions and clears the continue-once guard when a run fails", async ({
    generate,
    runUnderBun,
  }) => {
    const content = generate({
      hooks: { stop: [{ command: "node hook.cjs stop 2" }] },
    });
    const { out, records } = await runUnderBun({
      content,
      prelude: [
        QUEUED_EVENTS_PRELUDE,
        "ctx.session.synthetic = async ({ sessionID }) => out.push('synthetic ' + sessionID);",
        "ctx.session.get = async ({ sessionID }) => (sessionID === 'child' ? { parentID: 's1' } : { id: sessionID });",
        "await mod.default.setup(ctx);",
      ].join("\n"),
      body: [
        "const idle = (sessionID) => call(() => hooks['session:experimental.idle']({ sessionID, background: [] }));",
        "await idle('child');",
        "await idle('s1');",
        // The continued run fails, so the idle hook does not run again in it.
        "push({ type: 'session.execution.failed', data: { sessionID: 's1' } });",
        "await Bun.sleep(200);",
        "await idle('s1');",
      ].join("\n"),
    });

    expect(out).toEqual(["ok", "synthetic s1", "ok", "synthetic s1", "ok"]);
    expect(
      records.map((record) => (payloadOf(record) as { session_id: string }).session_id),
    ).toEqual(["s1", "s1"]);
  }, 60_000);

  it<OwnDir>("keeps the event subscription going when a handler's gate throws", async ({
    generate,
    runUnderBun,
  }) => {
    const content = generate({
      hooks: {
        permissionDenied: [{ command: "node hook.cjs denied 0" }],
        afterError: [{ command: "node hook.cjs error 0" }],
      },
    });
    const { out, records } = await runUnderBun({
      content,
      prelude: [
        "console.error = (message) => out.push('error: ' + message);",
        "await mod.default.setup(ctx);",
      ].join("\n"),
      body: [
        // Reading the reply to test the permissionDenied gate throws.
        "push({ type: 'permission.replied', get data() { throw new Error('boom'); } });",
        "for (let i = 0; i < 400 && out.length === 0; i++) await Bun.sleep(25);",
        "push({ type: 'session.execution.failed', data: { sessionID: 's1' } });",
        "for (let i = 0; i < 400 && Bun.file(directory + '/rec.jsonl').size === 0; i++) await Bun.sleep(25);",
        // Time for a permissionDenied record that must not come.
        "await Bun.sleep(300);",
      ].join("\n"),
    });

    expect(out).toEqual(["error: [rulesync-hooks] permissionDenied hook failed:"]);
    expect(records.map((record) => record.name)).toEqual(["error"]);
  }, 60_000);

  it<OwnDir>("runs the V1 plugin the same way, and falls back to Bun Shell without the Bun CLI", async ({
    runUnderBun,
  }) => {
    const content = generateOpencodeStylePluginCode(
      {
        version: 1,
        hooks: {
          postToolUse: [{ command: "node hook.cjs post 0" }],
          beforeSubmitPrompt: [{ command: "node hook.cjs prompt 1" }],
          stop: [{ command: "node hook.cjs stop 0" }],
        },
      },
      OPENCODE_HOOK_EVENTS,
      "opencodev1",
      CANONICAL_TO_OPENCODE_EVENT_NAMES,
    );
    const body = [
      "await call(() => hooks['tool.execute.after']({ tool: 'write', sessionID: 's1', callID: 'c1', args: { filePath: 'a' } }, { title: 'a', output: 'done', metadata: {} }));",
      "await call(() => hooks['chat.message']({ sessionID: 's1' }, { parts: [] }));",
      "await call(() => hooks.event({ event: { type: 'session.idle', properties: { sessionID: 's1' } } }));",
    ].join("\n");
    const prelude = "hooks = await mod.RulesyncHooksPlugin({ directory });";
    const viaExec = await runUnderBun({ content, prelude, body });
    expect(viaExec.out).toEqual([
      "ok",
      "threw: [rulesync-hooks] beforeSubmitPrompt hook exited with code 1",
      "ok",
    ]);
    expect(payloadOf(viaExec.records[0])).toMatchObject({
      hook_event_name: "PostToolUse",
      tool_input: { filePath: "a" },
      tool_response: { title: "a", output: "done", metadata: {} },
    });
    expect(payloadOf(viaExec.records[2])).toMatchObject({ hook_event_name: "Stop" });

    // A host binary that is not the Bun CLI: the probe fails and Bun Shell runs the commands.
    const fallback = await runUnderBun({
      content,
      prelude: `process.execPath = ${JSON.stringify(process.execPath)};\n${prelude}`,
      body,
    });
    expect(fallback.out).toEqual(viaExec.out);
    expect(payloadOf(fallback.records[0])).toMatchObject({ hook_event_name: "PostToolUse" });
  }, 60_000);

  it<OwnDir>("passes a command with quotes, backslashes, backticks and variables to the shell as authored", async ({
    generate,
    runUnderBun,
  }) => {
    // One shell word a line, and what the hook receives for it.
    const value = 'v "; $(echo no) `echo no` \\';
    const words: [word: string, received: string][] = [
      [String.raw`"say \"hi\""`, 'say "hi"'],
      [String.raw`"quote\"inner"`, 'quote"inner'],
      [String.raw`"back\\slash"`, "back\\slash"],
      [String.raw`a\ b`, "a b"],
      [String.raw`"\$RS_VALUE"`, "$RS_VALUE"],
      ["'raw \\ ${X} `id`'", "raw \\ ${X} `id`"],
      ['"\\`id\\`"', "`id`"],
      ["`echo ticks`", "ticks"],
      ["$(echo sub)", "sub"],
      ["$RS_VALUE", value],
      ['"$RS_VALUE"', value],
    ];
    const args = words.map(([word]) => word).join(" ");
    const expected = words.map(([, received]) => received);
    const hooks = {
      preToolUse: [{ command: `node hook.cjs pre 0 ${args}` }],
      stop: [{ command: `node hook.cjs stop 0 ${args}` }],
    };
    const setEnv = `process.env.RS_VALUE = ${JSON.stringify(value)};`;
    const noBunCli = `process.execPath = ${JSON.stringify(process.execPath)};`;
    const v1 = {
      content: generateOpencodeStylePluginCode(
        { version: 1, hooks },
        OPENCODE_HOOK_EVENTS,
        "opencodev1",
        CANONICAL_TO_OPENCODE_EVENT_NAMES,
      ),
      prelude: `${setEnv} hooks = await mod.RulesyncHooksPlugin({ directory });`,
      body: [
        "await call(() => hooks['tool.execute.before']({ tool: 'bash', sessionID: 's1', callID: 'c1' }, { args: {} }));",
        "await call(() => hooks.event({ event: { type: 'session.idle', properties: { sessionID: 's1' } } }));",
      ].join("\n"),
    };
    const v2 = {
      content: generate({ hooks }),
      prelude: `${setEnv} await mod.default.setup(ctx);`,
      body: [
        "await call(() => hooks['tool:execute.before']({ tool: 'shell', sessionID: 's1', id: 'c1', input: {} }));",
        "await call(() => hooks['session:experimental.idle']({ sessionID: 's1', background: [] }));",
      ].join("\n"),
    };
    for (const run of [v1, v2]) {
      // Through the Bun CLI (`stop` in V1 is in-process already), then all on Bun Shell.
      for (const prelude of [run.prelude, `${noBunCli} ${run.prelude}`]) {
        const { out, records } = await runUnderBun({ ...run, prelude });
        expect(out).toEqual(["ok", "ok"]);
        expect(records.map(({ name, rest }) => ({ name, rest }))).toEqual([
          { name: "pre", rest: expected },
          { name: "stop", rest: expected },
        ]);
      }
    }
  }, 60_000);

  // Writes its pid and runs forever; with "bg", starts such a child on its own output and exits.
  const FOREVER_SCRIPT = [
    'const fs = require("node:fs");',
    "const [name, mode] = process.argv.slice(2);",
    'if (mode === "bg") {',
    '  const child = require("node:child_process").spawn(process.execPath, ["forever.cjs", name], { stdio: "inherit" });',
    "  process.exit(0);",
    "}",
    'fs.appendFileSync("pids.txt", name + " " + process.pid + "\\n");',
    "setInterval(() => {}, 1000);",
  ].join("\n");

  // A timeout denies like a non-zero exit; only an explicit `failClosed: false` lets it through.
  for (const failClosed of [undefined, true, false]) {
    it<OwnDir>(`kills a command at its timeout and stops waiting for output pipes a leftover holds (failClosed: ${failClosed})`, async ({
      testDir,
      generate,
      runUnderBun,
    }) => {
      await writeFileContent(join(testDir, "forever.cjs"), FOREVER_SCRIPT);
      const { out } = await runUnderBun({
        content: generate({
          hooks: {
            preToolUse: [
              { matcher: "^write$", command: "node forever.cjs pre", timeout: 1, failClosed },
            ],
            // Beyond what `setTimeout` can wait: capped, not fired at once.
            beforeShellExecution: [{ command: "node forever.cjs bg bg", timeout: 1e12 }],
            postToolUse: [{ command: "node forever.cjs post", timeout: 1 }],
          },
        }),
        prelude: "await mod.default.setup(ctx);",
        body: [
          "await call(() => hooks['tool:execute.before']({ tool: 'shell', input: {} }));",
          "await call(() => hooks['tool:execute.before']({ tool: 'write', input: {} }));",
          "await call(() => hooks['tool:execute.after']({ tool: 'write', input: {}, status: 'completed' }));",
          // Checked while the host still runs: its exit could end the processes itself.
          "const alive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };",
          "const pids = (await Bun.file(directory + '/pids.txt').text()).trim().split('\\n').map((line) => line.split(' '));",
          "for (let i = 0; i < 100 && pids.some(([name, pid]) => name !== 'bg' && alive(Number(pid))); i++) await Bun.sleep(25);",
          "out.push('alive: ' + pids.filter(([name, pid]) => name !== 'bg' && alive(Number(pid))).length);",
          // The leftover of the command that exited is not waited for, nor killed on POSIX,
          // where it has left the command's tree; the test ends it.
          "pids.forEach(([, pid]) => alive(Number(pid)) && process.kill(Number(pid)));",
        ].join("\n"),
      });

      const write = failClosed === false ? "ok" : "threw: preToolUse hook timed out.";
      expect(out).toEqual(["ok", write, "ok", "alive: 0"]);
    }, 60_000);
  }

  it<OwnDir>("denies at the timeout on Bun Shell too, where the command keeps running", async ({
    testDir,
    generate,
    runUnderBun,
  }) => {
    await writeFileContent(join(testDir, "forever.cjs"), FOREVER_SCRIPT);
    // Without the Bun CLI, Bun Shell cannot kill the command: the call is still denied,
    // while the command keeps running (the test ends it).
    const fallback = await runUnderBun({
      content: generate({
        hooks: { preToolUse: [{ command: "node forever.cjs fallback", timeout: 1 }] },
      }),
      prelude: `process.execPath = ${JSON.stringify(process.execPath)};\nawait mod.default.setup(ctx);`,
      body: [
        "await call(() => hooks['tool:execute.before']({ tool: 'write', input: {} }));",
        "await Bun.sleep(500);",
        "const alive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };",
        "const [, pid] = (await Bun.file(directory + '/pids.txt').text()).trim().split('\\n').map((line) => line.trim().split(' ')).find(([name]) => name === 'fallback');",
        "out.push('alive: ' + alive(Number(pid)));",
        "alive(Number(pid)) && process.kill(Number(pid));",
      ].join("\n"),
    });
    expect(fallback.out).toEqual(["threw: preToolUse hook timed out.", "alive: true"]);
  }, 60_000);

  // Killing the command's own process (TerminateProcess) ends that one process. libuv's job
  // object (KILL_ON_JOB_CLOSE | SILENT_BREAKAWAY_OK) then still ends what node spawned itself
  // ("direct"), but not a process started through a non-libuv program ("via-cmd") or a
  // detached one ("detached"): only ending the tree by parent PID reaches those two.
  it.runIf(process.platform === "win32")<OwnDir>(
    "ends a timed-out command's descendants on Windows, including via cmd.exe and detached ones",
    async ({ testDir, generate, runUnderBun }) => {
      const tree = [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        'fs.appendFileSync("pids.txt", process.argv[2] + " " + process.pid + "\\n");',
        'if (process.argv[2] === "command") {',
        '  spawn(process.execPath, ["tree.cjs", "direct"], { stdio: "ignore" });',
        '  spawn("cmd.exe", ["/c", "node tree.cjs via-cmd"], { stdio: "ignore" });',
        '  spawn(process.execPath, ["tree.cjs", "detached"], { stdio: "ignore", detached: true }).unref();',
        "}",
        "setInterval(() => {}, 1000);",
      ].join("\n");
      await writeFileContent(join(testDir, "tree.cjs"), tree);
      const { out } = await runUnderBun({
        content: generate({
          hooks: { postToolUse: [{ command: "node tree.cjs command", timeout: 2 }] },
        }),
        prelude: "await mod.default.setup(ctx);",
        body: [
          "await call(() => hooks['tool:execute.after']({ tool: 'write', input: {}, status: 'completed' }));",
          "await Bun.sleep(1000);",
          "const alive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };",
          "const pids = (await Bun.file(directory + '/pids.txt').text()).trim().split('\\n').map((line) => line.trim().split(' '));",
          "out.push('started: ' + pids.map(([name]) => name).sort().join(','));",
          "out.push('alive: ' + pids.filter(([, pid]) => alive(Number(pid))).map(([name]) => name).sort().join(','));",
          "pids.forEach(([, pid]) => alive(Number(pid)) && process.kill(Number(pid)));",
        ].join("\n"),
      });
      expect(out).toEqual(["ok", "started: command,detached,direct,via-cmd", "alive: "]);
    },
    90_000,
  );

  // POSIX only: the check relies on a write to a pipe whose reader is gone failing.
  it.runIf(process.platform !== "win32")<OwnDir>(
    "stops reading output pipes a leftover holds once the command has exited",
    async ({ testDir, generate, runUnderBun }) => {
      // With "bg", prints a line and leaves a child writing to its stdout; that child counts
      // the writes that went through in written.txt and stops at the first failing one.
      const writer = [
        'const fs = require("node:fs");',
        'if (process.argv[2] === "bg") {',
        '  require("node:child_process").spawn(process.execPath, ["writer.cjs"], { stdio: "inherit" });',
        '  console.log("before-exit");',
        "  process.exit(0);",
        "}",
        'fs.writeFileSync("writer.pid", String(process.pid));',
        "const chunk = Buffer.alloc(1024, 120);",
        "let writes = 0;",
        "const timer = setInterval(() => {",
        "  try {",
        "    fs.writeSync(1, chunk);",
        '    fs.writeFileSync("written.txt", String(++writes));',
        "  } catch (error) {",
        '    fs.writeFileSync("written.txt", writes + " " + error.code);',
        "    clearInterval(timer);",
        "  }",
        "}, 10);",
      ].join("\n");
      await writeFileContent(join(testDir, "writer.cjs"), writer);
      // Only preToolUse output is read; an ordinary command writes to the host's own stdout.
      const { out } = await runUnderBun({
        content: generate({ hooks: { preToolUse: [{ command: "node writer.cjs bg" }] } }),
        prelude: "await mod.default.setup(ctx);",
        body: [
          "const started = Date.now();",
          "await call(() => hooks['tool:execute.before']({ tool: 'write', input: {} }));",
          "out.push(Date.now() - started < 5000 ? 'prompt' : 'slow');",
          "const written = () => Bun.file(directory + '/written.txt').text();",
          "await Bun.sleep(500);",
          "const first = await written();",
          "await Bun.sleep(1000);",
          // EPIPE, or ECONNRESET when the pipe is closed with data still unread.
          "const closed = /^\\d+ (EPIPE|ECONNRESET)$/.test(first);",
          "out.push(first === (await written()) ? (closed ? 'closed' : 'stopped: ' + first) : 'still read');",
          "try { process.kill(Number(await Bun.file(directory + '/writer.pid').text())); } catch {}",
        ].join("\n"),
      });

      // What arrived in the 1 s after the exit is read; then the pipe is closed.
      expect(out).toEqual(["ok", "prompt", "closed"]);
    },
    60_000,
  );

  it<OwnDir>("streams ordinary hook output without keeping it and denies over 1 MiB of preToolUse stdout", async ({
    generate,
    runUnderBun,
  }) => {
    const write = (size: number, tail: string) =>
      `node -e "process.stdout.write(' '.repeat(${size}) + '${tail}')"`;
    const { out, printed } = await runUnderBun({
      content: generate({
        hooks: {
          preToolUse: [{ command: write(2 * 1024 * 1024, "{}") }],
          postToolUse: [{ command: write(50 * 1024 * 1024, "streamed-end") }],
        },
      }),
      prelude: "await mod.default.setup(ctx);",
      body: [
        "await call(() => hooks['tool:execute.before']({ tool: 'write', input: {} }));",
        "const base = process.memoryUsage.rss(); let peak = base;",
        "const sample = setInterval(() => (peak = Math.max(peak, process.memoryUsage.rss())), 5);",
        "await call(() => hooks['tool:execute.after']({ tool: 'write', input: {}, status: 'completed' }));",
        "clearInterval(sample);",
        "out.push(peak - base < 20 * 1048576 ? 'not kept' : 'kept: ' + (peak - base));",
      ].join("\n"),
    });

    expect(out).toEqual([
      "threw: preToolUse hook wrote more than 1 MiB to stdout.",
      "ok",
      "not kept",
    ]);
    expect(printed.endsWith("streamed-end")).toBe(true);
  }, 60_000);

  // Prints what its mode names; `plain` takes a moment and writes to stderr too.
  const CONTEXT_SCRIPT = [
    "const mode = process.argv[2];",
    "const print = (text) => process.stdout.write(text);",
    'if (mode === "plain") setTimeout(() => (process.stderr.write("to-stderr\\n"), print("  plain-context\\n")), 500);',
    'if (mode === "json") print(JSON.stringify({ hookSpecificOutput: { additionalContext: "json-context" } }));',
    'if (mode === "json-none") print(JSON.stringify({ continue: true }));',
    'if (mode === "fail") (print("failed-context"), (process.exitCode = 1));',
    'if (mode === "long") print("x".repeat(12000));',
    'if (mode === "huge") print("y".repeat(2 * 1048576));',
  ].join("\n");

  it<OwnDir>("gives sessionStart stdout to the model as context of its own session only", async ({
    testDir,
    generate,
    runUnderBun,
  }) => {
    await writeFileContent(join(testDir, "ctx.cjs"), CONTEXT_SCRIPT);
    const content = generate({
      hooks: {
        sessionStart: ["plain", "json", "json-none", "fail"].map((mode) => ({
          command: `node ctx.cjs ${mode}`,
        })),
      },
    });
    const body = [
      "const context = async (sessionID) => {",
      "  const request = { sessionID, system: [{ type: 'text', text: 'base' }] };",
      "  await call(() => hooks['session:context'](request));",
      "  out.push(sessionID + ': ' + request.system.slice(1).map((part) => part.type + ':' + part.text).join('|'));",
      "};",
      "push({ type: 'session.created', data: { sessionID: 's1' } });",
      "await Bun.sleep(50);",
      // The first request waits for the session's sessionStart commands.
      "await context('s1');",
      "await context('s1');",
      "await context('s2');",
      "await Bun.sleep(100);",
      "push({ type: 'session.deleted', data: { sessionID: 's1' } });",
      "await Bun.sleep(100);",
      "await context('s1');",
    ].join("\n");
    const expected = [
      "ok",
      "s1: text:plain-context\n\njson-context",
      "ok",
      "s1: text:plain-context\n\njson-context",
      "ok",
      "s2: ",
      "ok",
      "s1: ",
    ];
    const prelude = "await mod.default.setup(ctx);";
    const viaExec = await runUnderBun({ content, prelude, body });
    expect(viaExec.out).toEqual(expected);
    expect(viaExec.types).toEqual([["session.created", "session.deleted"]]);
    // Its stdout goes to the model instead of OpenCode's own stdout.
    expect(viaExec.printed).not.toContain("context");

    // Bun Shell, when the host binary is not the Bun CLI, gives the same context.
    const fallback = await runUnderBun({
      content,
      prelude: `process.execPath = ${JSON.stringify(process.execPath)};\n${prelude}`,
      body,
    });
    expect(fallback.out).toEqual(expected);
    expect(fallback.printed).not.toContain("context");
  }, 60_000);

  // Unlike the default stub, this event stream queues events the loop has not read yet.
  const QUEUED_EVENTS_PRELUDE = [
    "const queued = []; let wake = () => {};",
    "ctx.event.subscribe = (o) => { types.push(o.types); return { async *[Symbol.asyncIterator]() { for (;;) { while (queued.length) yield queued.shift(); await new Promise((r) => (wake = r)); } } }; };",
    "push = (e) => { queued.push(e); wake(); };",
  ].join("\n");

  it<OwnDir>("registers sessionStart context while an earlier event's command is still running", async ({
    testDir,
    generate,
    runUnderBun,
  }) => {
    await writeFileContent(join(testDir, "ctx.cjs"), CONTEXT_SCRIPT);
    await writeFileContent(
      join(testDir, "wait.cjs"),
      'const timer = setInterval(() => require("node:fs").existsSync("release") && process.exit(0), 20); setTimeout(() => process.exit(1), 20000);',
    );
    const content = generate({
      hooks: {
        afterError: [
          // Ends once the test has seen that the context did not wait for it.
          { command: "node wait.cjs" },
          { command: "node hook.cjs error 0" },
        ],
        sessionStart: [{ command: "node ctx.cjs json" }],
      },
    });
    const { out, records } = await runUnderBun({
      content,
      prelude: `${QUEUED_EVENTS_PRELUDE}\nawait mod.default.setup(ctx);`,
      body: [
        "push({ type: 'session.execution.failed', data: { sessionID: 's0' } });",
        "await Bun.sleep(50);",
        "push({ type: 'session.created', data: { sessionID: 's1' } });",
        "await Bun.sleep(50);",
        "const request = { sessionID: 's1', system: [] };",
        // Resolves only if it is not held back: the command it would wait for has not been released.
        "await call(() => hooks['session:context'](request));",
        "out.push(request.system.map((part) => part.text).join('|'));",
        "out.push(Bun.file(directory + '/rec.jsonl').size === 0 ? 'not held back' : 'held back');",
        // The slow afterError command still finishes, and the next one runs after it.
        "await Bun.write(directory + '/release', '');",
        "for (let i = 0; i < 400 && Bun.file(directory + '/rec.jsonl').size === 0; i++) await Bun.sleep(25);",
      ].join("\n"),
    });

    expect(out).toEqual(["ok", "json-context", "not held back"]);
    expect(records.map((record) => record.name)).toEqual(["error"]);
  }, 60_000);

  it<OwnDir>("runs the other event commands in event order, past a slow or throwing one", async ({
    generate,
    runUnderBun,
  }) => {
    const content = generate({
      hooks: {
        permissionDenied: [
          { command: `node -e "setTimeout(() => {}, 1500)"` },
          { command: "node hook.cjs denied 0" },
        ],
        sessionDelete: [{ command: "node hook.cjs delete 0" }],
      },
    });
    const { out, records } = await runUnderBun({
      content,
      prelude: [
        "console.error = (message) => out.push('error: ' + message);",
        QUEUED_EVENTS_PRELUDE,
        "await mod.default.setup(ctx);",
      ].join("\n"),
      body: [
        // Reading this event's reply throws; the events after it still run.
        "push({ type: 'permission.replied', get data() { throw new Error('boom'); } });",
        "push({ type: 'permission.replied', data: { reply: 'reject' } });",
        "push({ type: 'session.deleted', data: { sessionID: 's1' } });",
        "const recorded = async () => (await Bun.file(directory + '/rec.jsonl').text()).split('\\n').filter(Boolean).length;",
        "for (let i = 0; i < 400 && (await recorded()) < 2; i++) await Bun.sleep(50);",
      ].join("\n"),
    });

    expect(records.map((record) => record.name)).toEqual(["denied", "delete"]);
    // Each permissionDenied handler logs its own throw.
    expect(out).toEqual([
      "error: [rulesync-hooks] permissionDenied hook failed:",
      "error: [rulesync-hooks] permissionDenied hook failed:",
    ]);
  }, 60_000);

  it<OwnDir>("still loads its other hooks when the host has no session context hook", async ({
    generate,
    runUnderBun,
  }) => {
    const content = generate({
      hooks: {
        preToolUse: [{ command: "node hook.cjs pre 2" }],
        sessionStart: [{ command: "echo context" }],
      },
    });
    const { out } = await runUnderBun({
      content,
      prelude: [
        "console.error = (message) => out.push('error: ' + message);",
        "const sessionHook = ctx.session.hook;",
        "ctx.session.hook = async (name, handler) => {",
        "  if (name === 'context') throw new Error('unknown hook');",
        "  return sessionHook(name, handler);",
        "};",
        "await mod.default.setup(ctx);",
      ].join("\n"),
      body: "await call(() => hooks['tool:execute.before']({ tool: 'shell', input: {} }));",
    });

    expect(out[0]).toBe(
      "error: [rulesync-hooks] could not register the session context hook; sessionStart output does not reach the model:",
    );
    expect(out.slice(1)).toHaveLength(1);
    expect(out[1]).toMatch(/^threw: /);
  }, 60_000);

  it<OwnDir>("adds sessionStart context to the OpenCode 1.x system prompt, capped like Claude Code's", async ({
    testDir,
    runUnderBun,
  }) => {
    await writeFileContent(join(testDir, "ctx.cjs"), CONTEXT_SCRIPT);
    const content = generateOpencodeStylePluginCode(
      {
        version: 1,
        hooks: {
          sessionStart: [{ command: "node ctx.cjs long" }, { command: "node ctx.cjs huge" }],
        },
      },
      OPENCODE_HOOK_EVENTS,
      "opencodev1",
      CANONICAL_TO_OPENCODE_EVENT_NAMES,
    );
    const { out } = await runUnderBun({
      content,
      prelude: [
        "console.error = (message) => out.push('error: ' + message);",
        "hooks = await mod.RulesyncHooksPlugin({ directory });",
      ].join("\n"),
      body: [
        "const transform = async (sessionID) => {",
        "  const output = { system: ['base'] };",
        "  await call(() => hooks['experimental.chat.system.transform']({ sessionID, model: {} }, output));",
        "  out.push(sessionID + ': ' + output.system.slice(1).map((text) => text[0] + text.length).join('|'));",
        "};",
        "const started = hooks.event({ event: { type: 'session.created', properties: { info: { id: 'v1' } } } });",
        "await transform('v1');",
        "await transform('v2');",
        "await started;",
        "await hooks.event({ event: { type: 'session.deleted', properties: { info: { id: 'v1' } } } });",
        "await transform('v1');",
      ].join("\n"),
    });

    expect(out).toEqual([
      "error: [rulesync-hooks] sessionStart hook wrote more than 1 MiB to stdout; it is ignored",
      "ok",
      "v1: x10000",
      "ok",
      "v2: ",
      "ok",
      "v1: ",
    ]);
  }, 60_000);

  it<OwnDir>("keeps the 100 most recently used sessionStart contexts, and an empty one evicts none", async ({
    runUnderBun,
  }) => {
    const content = generateOpencodeStylePluginCode(
      { version: 1, hooks: { sessionStart: [{ command: "cat ctx.txt" }] } },
      OPENCODE_HOOK_EVENTS,
      "opencodev1",
      CANONICAL_TO_OPENCODE_EVENT_NAMES,
    );
    const { out } = await runUnderBun({
      content,
      prelude: "hooks = await mod.RulesyncHooksPlugin({ directory });",
      body: [
        "const start = async (id, text) => {",
        "  await Bun.write(directory + '/ctx.txt', text);",
        "  await hooks.event({ event: { type: 'session.created', properties: { info: { id } } } });",
        "};",
        "const transform = async (sessionID) => {",
        "  const output = { system: [] };",
        "  await hooks['experimental.chat.system.transform']({ sessionID, model: {} }, output);",
        "  out.push(sessionID + ': ' + output.system.join('|'));",
        "};",
        "for (let i = 1; i <= 100; i++) await start('s' + i, 'context-' + i);",
        "await start('empty', '');",
        // s1 is still kept; reading it makes it the most recently used.
        "await transform('s1');",
        "await start('s101', 'context-101');",
        "await transform('s2');",
        "await transform('s1');",
        "await transform('s101');",
      ].join("\n"),
    });

    expect(out).toEqual(["s1: context-1", "s2: ", "s1: context-1", "s101: context-101"]);
  }, 60_000);

  it<OwnDir>("evicts sessionStart contexts in completion order, not start order", async ({
    testDir,
    runUnderBun,
  }) => {
    // Prints ctx.txt as read at start; a `slow` one marks that it has read it, then
    // waits until the test releases it.
    await writeFileContent(
      join(testDir, "ctx-wait.cjs"),
      [
        'const fs = require("node:fs");',
        'const text = fs.readFileSync("ctx.txt", "utf8");',
        "const done = () => process.stdout.write(text);",
        'if (!text.startsWith("slow")) done();',
        'else { fs.writeFileSync("started", ""); const timer = setInterval(() => fs.existsSync("release") && (clearInterval(timer), done()), 20); }',
      ].join("\n"),
    );
    const content = generateOpencodeStylePluginCode(
      { version: 1, hooks: { sessionStart: [{ command: "node ctx-wait.cjs" }] } },
      OPENCODE_HOOK_EVENTS,
      "opencodev1",
      CANONICAL_TO_OPENCODE_EVENT_NAMES,
    );
    const { out } = await runUnderBun({
      content,
      prelude: "hooks = await mod.RulesyncHooksPlugin({ directory });",
      body: [
        "const created = (id) => hooks.event({ event: { type: 'session.created', properties: { info: { id } } } });",
        "const transform = async (sessionID) => {",
        "  const output = { system: [] };",
        "  await hooks['experimental.chat.system.transform']({ sessionID, model: {} }, output);",
        "  out.push(sessionID + ': ' + output.system.join('|'));",
        "};",
        "await Bun.write(directory + '/ctx.txt', 'slow-context');",
        "const slow = created('slow');",
        "for (let i = 0; i < 400 && !(await Bun.file(directory + '/started').exists()); i++) await Bun.sleep(25);",
        "for (let i = 1; i <= 100; i++) {",
        "  await Bun.write(directory + '/ctx.txt', 'context-' + i);",
        "  await created('s' + i);",
        "}",
        "await Bun.write(directory + '/release', '');",
        "await slow;",
        "await Bun.sleep(50);",
        "await transform('s1');",
        "await transform('slow');",
      ].join("\n"),
    });

    expect(out).toEqual(["s1: ", "slow: slow-context"]);
  }, 60_000);

  it<OwnDir>("writes a timed-out sessionStart command's stderr to the host once it ends on Bun Shell", async ({
    runUnderBun,
  }) => {
    const content = generateOpencodeStylePluginCode(
      {
        version: 1,
        hooks: {
          sessionStart: [
            {
              command: `node -e "setTimeout(() => process.stderr.write('late-stderr'), 1500)"`,
              timeout: 1,
            },
          ],
        },
      },
      OPENCODE_HOOK_EVENTS,
      "opencodev1",
      CANONICAL_TO_OPENCODE_EVENT_NAMES,
    );
    const { out } = await runUnderBun({
      content,
      prelude: [
        "const write = process.stderr.write.bind(process.stderr);",
        "process.stderr.write = (chunk, ...rest) => (String(chunk).includes('late-stderr') && out.push('stderr: ' + chunk), write(chunk, ...rest));",
        "hooks = await mod.RulesyncHooksPlugin({ directory });",
      ].join("\n"),
      body: [
        "await hooks.event({ event: { type: 'session.created', properties: { info: { id: 's1' } } } });",
        "out.push('timed out');",
        "for (let i = 0; i < 400 && out.length < 2; i++) await Bun.sleep(25);",
      ].join("\n"),
    });

    expect(out).toEqual(["timed out", "stderr: late-stderr"]);
  }, 60_000);

  // A Windows program ends its lines with CRLF; the context is trimmed of it.
  it.runIf(process.platform === "win32")<OwnDir>(
    "reads sessionStart context printed through cmd.exe on Windows",
    async ({ generate, runUnderBun }) => {
      const { out } = await runUnderBun({
        content: generate({
          hooks: { sessionStart: [{ command: "cmd.exe /c echo win-context" }] },
        }),
        prelude: "await mod.default.setup(ctx);",
        body: [
          "push({ type: 'session.created', data: { sessionID: 's1' } });",
          "await Bun.sleep(50);",
          "const request = { sessionID: 's1', system: [] };",
          "await call(() => hooks['session:context'](request));",
          "out.push(JSON.stringify(request.system));",
        ].join("\n"),
      });
      expect(out).toEqual(["ok", JSON.stringify([{ type: "text", text: "win-context" }])]);
    },
    60_000,
  );

  // POSIX only: the guard is an `sh` script.
  it.runIf(process.platform !== "win32")<OwnDir>(
    "ends the payload with a newline",
    async ({ generate, runUnderBun }) => {
      const { out } = await runUnderBun({
        content: generate({ hooks: { preToolUse: [{ command: "sh -c 'read -r payload'" }] } }),
        prelude: "await mod.default.setup(ctx);",
        body: "await call(() => hooks['tool:execute.before']({ tool: 'write', input: {} }));",
      });

      // `read` fails at an end of input that is not preceded by a newline, as `echo` wrote it.
      expect(out).toEqual(["ok"]);
    },
    60_000,
  );

  it.runIf(process.platform === "linux")<OwnDir>(
    "kills what a command that survives SIGTERM starts during the grace",
    async ({ testDir, generate, runUnderBun }) => {
      // Stands in for the host's Bun CLI (a `bun exec` process dies on SIGTERM): answers the
      // exec probe, and for a command records its pid, survives SIGTERM and starts a child then.
      const host = [
        "#!/usr/bin/env node",
        'const fs = require("node:fs");',
        'if (process.argv[4] === "echo rulesync") {',
        '  console.log("rulesync");',
        "  process.exit(0);",
        "}",
        'process.on("SIGTERM", () => {',
        '  const late = require("node:child_process").spawn("sleep", ["300"], { stdio: "ignore" });',
        '  fs.appendFileSync("pids.txt", "late " + late.pid + "\\n");',
        "});",
        // Only now, so that the file tells that SIGTERM is handled.
        'fs.appendFileSync("pids.txt", "root " + process.pid + "\\n");',
        "setInterval(() => {}, 1000);",
      ].join("\n");
      const hostPath = join(testDir, "host.cjs");
      await writeFileContent(hostPath, host);
      await chmod(hostPath, 0o755);
      const { out } = await runUnderBun({
        content: generate({
          hooks: { postToolUse: [{ command: "ignored by the stand-in", timeout: 1 }] },
        }),
        prelude: `process.execPath = ${JSON.stringify(hostPath)};\nawait mod.default.setup(ctx);`,
        body: [
          "await call(() => hooks['tool:execute.after']({ tool: 'write', input: {}, status: 'completed' }));",
          // A zombie (its parent gone, not reaped yet) counts as dead.
          "const alive = (pid) => { try { const stat = require('node:fs').readFileSync('/proc/' + pid + '/stat', 'utf8'); return stat[stat.lastIndexOf(')') + 2] !== 'Z'; } catch { return false; } };",
          "const read = async () => (await Bun.file(directory + '/pids.txt').text()).trim().split('\\n').map((line) => line.split(' '));",
          // Polled instead of a fixed wait so a slow machine does not fail the test early.
          "let pids = await read();",
          "for (let i = 0; i < 100 && (pids.length < 2 || pids.some(([, pid]) => alive(Number(pid)))); i++) { await Bun.sleep(100); pids = await read(); }",
          "out.push(pids.map(([name]) => name).join(' '));",
          "out.push('alive: ' + pids.filter(([, pid]) => alive(Number(pid))).map(([name]) => name).join(' '));",
          "pids.forEach(([, pid]) => alive(Number(pid)) && process.kill(Number(pid), 'SIGKILL'));",
        ].join("\n"),
      });

      expect(out).toEqual(["ok", "root late", "alive: "]);
    },
    60_000,
  );
});
