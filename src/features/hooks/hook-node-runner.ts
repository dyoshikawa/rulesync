/**
 * Source lines of a `run(command, options)` helper, emitted into the hook
 * plugins generated for hosts that run on Node.js (the Pi / oh-my-pi /
 * Gajae-Code extension and the DeepSeek Harness plugin). The importing module
 * provides `spawn` from `node:child_process`.
 *
 * It runs a hook command with `input` as its stdin
 * (empty when the event has no payload, so a command that reads stdin never
 * waits on the host's own), bounded by the hook's `timeout` in seconds (Claude
 * Code's default of 600 when unset, as in the OpenCode-style plugin). A stdin
 * the command never reads is not an error.
 *
 * The command runs in its own process group (except on Windows), so a command
 * past its timeout is killed together with everything it started, and the
 * call rejects with a `HookTimeoutError` right away rather than waiting for a
 * descendant still holding its output open. Like `promisify(exec)`, which
 * earlier versions of the Pi extension used, a non-zero exit rejects with an
 * error carrying `code`, `stdout` and `stderr`, and more than 1 MiB on either
 * stream rejects and kills the command.
 *
 * A detached group does not get the terminal's Ctrl+C, so the host adapter has
 * to call every kill left in `runningHookCommands` when the host shuts down
 * (Pi's `session_shutdown`, after the other handlers have run; the disposal of
 * the DeepSeek Harness plugin). A host process killed outright never does, and
 * since the timeout timer lives in that process too, its commands then keep
 * running with no deadline until they exit on their own.
 *
 * `typed` emits the TypeScript form Pi's `.ts` extension uses: `args` runs the
 * executable directly, while omitting it keeps the legacy shell command. The plain
 * JavaScript form also takes the working directory (`cwd`), the environment
 * (`env`, the host's own when unset) and an `AbortSignal` (`signal`) that kills
 * the command when it fires.
 *
 * `execForm` adds what the Antigravity hook adapter needs to the plain
 * JavaScript form: with an argument list (`args`) the command is spawned as an
 * executable, without a shell, and a command that had already exited while a
 * child it left behind kept its output open ends at the timeout with its own
 * exit code: 0 resolves with the output so far, any other is on the error.
 */
export function buildNodeRunHelperLines({
  typed,
  execForm = false,
}: {
  typed: boolean;
  execForm?: boolean;
}): string[] {
  const acceptsArgs = typed || execForm;
  const ts = (annotation: string): string => (typed ? annotation : "");
  const js = (...lines: string[]): string[] => (typed ? [] : lines);
  const exec = (...lines: string[]): string[] => (execForm ? lines : []);
  return [
    "const MAX_HOOK_OUTPUT_LENGTH = 1024 * 1024;",
    "",
    "class HookTimeoutError extends Error {}",
    "",
    `// Kills of the commands still running, for ${typed ? "`session_shutdown`" : "the plugin's disposal"}.`,
    `const runningHookCommands = new Set${ts("<() => void>")}();`,
    "",
    "function run(",
    `  command${ts(": string")},`,
    typed
      ? '  { input = "", seconds, args }: { input?: string; seconds: number; args?: string[] },'
      : `  { input = "", seconds, cwd, env, signal${execForm ? ", args" : ""} },`,
    `)${ts(": Promise<{ stdout: string; stderr: string }>")} {`,
    "  return new Promise((resolve, reject) => {",
    '    const detached = process.platform !== "win32";',
    `    const child = spawn(command, ${acceptsArgs ? "args ?? [], { shell: args === undefined" : "{ shell: true"}, detached, windowsHide: true${typed ? "" : ", cwd, env"} });`,
    '    const output = { stdout: "", stderr: "" };',
    "    let settled = false;",
    ...exec("    let exitCode = null;", '    child.on("exit", (code) => (exitCode = code));'),
    `    const finish = (error${ts("?: Error")}) => {`,
    "      if (settled) return;",
    "      settled = true;",
    "      clearTimeout(timer);",
    ...js('      signal?.removeEventListener("abort", onAbort);'),
    "      runningHookCommands.delete(killTree);",
    "      if (error) reject(error);",
    "      else resolve(output);",
    "    };",
    "    const killTree = () => {",
    "      try {",
    '        if (detached && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");',
    '        else child.kill("SIGKILL");',
    "      } catch {",
    "        // Already gone.",
    "      }",
    "      child.stdout?.destroy();",
    "      child.stderr?.destroy();",
    "    };",
    "    runningHookCommands.add(killTree);",
    "    const timer = setTimeout(() => {",
    "      killTree();",
    ...(execForm
      ? [
          "      if (exitCode === 0) return finish();",
          "      const error = new HookTimeoutError(`Hook command timed out after ${seconds} seconds.`);",
          "      finish(exitCode === null ? error : Object.assign(error, { code: exitCode, ...output }));",
        ]
      : [
          "      finish(new HookTimeoutError(`Hook command timed out after ${seconds} seconds.`));",
        ]),
    "    }, seconds * 1000);",
    ...js(
      "    const onAbort = () => {",
      "      killTree();",
      '      finish(new Error("Hook command was cancelled."));',
      "    };",
      "    if (signal?.aborted) onAbort();",
      '    else signal?.addEventListener("abort", onAbort, { once: true });',
    ),
    `    for (const stream of ["stdout", "stderr"]${ts(" as const")}) {`,
    '      child[stream]?.setEncoding("utf8");',
    `      child[stream]?.on("data", (chunk${ts(": string")}) => {`,
    "        output[stream] += chunk;",
    "        if (output[stream].length <= MAX_HOOK_OUTPUT_LENGTH) return;",
    "        killTree();",
    "        finish(new Error(`Hook command wrote more than 1 MiB to ${stream}.`));",
    "      });",
    "    }",
    '    child.on("error", (error) => finish(error));',
    '    child.on("close", (code, signal) => {',
    "      if (code === 0) return finish();",
    "      finish(",
    "        Object.assign(new Error(`Command failed: ${command}`), {",
    "          code,",
    "          signal,",
    "          stdout: output.stdout,",
    "          stderr: output.stderr,",
    "        }),",
    "      );",
    "    });",
    '    child.stdin?.on("error", () => {});',
    "    child.stdin?.end(input);",
    "  });",
    "}",
  ];
}

/**
 * Source lines of a `toBlockReason(error)` helper: what a rejected `run` tells
 * the agent, sanitized by the `sanitizeBlockReason` helper of
 * `hook-block-reason.ts`, which has to be emitted too.
 */
export function buildToBlockReasonLines({ typed }: { typed: boolean }): string[] {
  return [
    `function toBlockReason(error${typed ? ": unknown" : ""})${typed ? ": string" : ""} {`,
    typed
      ? "  const result = error as { stdout?: unknown; stderr?: unknown; code?: unknown } | null;"
      : "  const result = error;",
    '  const stderr = String(result?.stderr ?? "").trim();',
    '  const stdout = String(result?.stdout ?? "").trim();',
    "  const raw =",
    "    stderr ||",
    "    stdout ||",
    "    (result?.code !== undefined",
    "      ? `Hook command failed with exit code ${result.code}.`",
    "      : error instanceof Error",
    "        ? error.message",
    "        : String(error));",
    '  return sanitizeBlockReason(raw) || "Hook command failed.";',
    "}",
  ];
}
