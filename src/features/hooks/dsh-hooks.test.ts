import { symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import {
  directoryExists,
  ensureDir,
  fileExists,
  readFileContent,
  writeFileContent,
} from "../../utils/file.js";
import { DshHooks } from "./dsh-hooks.js";
import { HooksProcessor } from "./hooks-processor.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

type Listener = (...args: any[]) => any;
type Listening = { listener: Listener; options?: unknown };

const HOOKS_ROW = `- insert:
    - id: rulesync-hooks
      name: ./plugins/rulesync-hooks.mjs
`;

/** Quoted for the platform shell: runs `script` in this Node.js with a stdin it can read. */
function nodeCommand(script: string): string {
  return `"${process.execPath}" -e "${script.replaceAll('"', '\\"')}"`;
}

/** A command that prints `value` as JSON. */
function printJson(value: unknown): string {
  return nodeCommand(
    `process.stdout.write(Buffer.from('${Buffer.from(JSON.stringify(value)).toString("base64")}','base64').toString())`,
  );
}

/** A command that writes `text` to stderr and exits with `code`. */
function fail(text: string, code = 2): string {
  return nodeCommand(`process.stderr.write('${text}');process.exitCode=${code}`);
}

describe("DshHooks", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    vi.stubEnv("DSH_HOME", "");
  });

  afterEach(async () => {
    await cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const patchPath = () => join(testDir, ".dsh", "cordis.patch.yml");

  const rulesyncHooks = (config: Record<string, unknown>) =>
    new RulesyncHooks({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({ version: 1, ...config }),
      validate: false,
    });

  const generate = async (config: Record<string, unknown>) => {
    const logger = createMockLogger();
    const processor = new HooksProcessor({
      outputRoot: testDir,
      toolTarget: "dsh",
      global: true,
      logger,
    });
    const files = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks(config)]);
    await processor.writeAiFiles(files);
    return { files, warnings: logger.warn.mock.calls.map(([message]) => String(message)) };
  };

  /** A log file the hook command under test appends its stdin to, one line per run. */
  const payloadLog = () => {
    const path = join(testDir, "payloads.log");
    return {
      command: nodeCommand(
        `let s='';process.stdin.on('data',(d)=>s+=d).on('end',()=>require('fs').appendFileSync('${path.replaceAll("\\", "/")}',s+'\\n'))`,
      ),
      read: async () =>
        (await readFileContent(path))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      exists: () => fileExists(path),
    };
  };

  /**
   * Import the generated module and mount it on a fake Cordis context, so the
   * runtime tests exercise the emitted code. `waterfall` and `emit` run its
   * listeners the way Cordis does.
   */
  const loadPlugin = async (config: Record<string, unknown>) => {
    const plugin = DshHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: rulesyncHooks(config),
      global: true,
    });
    const path = join(testDir, `plugin-${Math.random().toString(36).slice(2)}.mjs`);
    await writeFileContent(path, plugin.getFileContent());
    const mod = await import(/* @vite-ignore */ pathToFileURL(path).href);

    const listeners = new Map<string, Listening[]>();
    const agents = new Map<string, unknown>();
    const disposers: (() => void)[] = [];
    const services: Record<string, unknown> = {
      workingDirectory: {
        get: (session: { directory: string }) => session.directory,
        // dsh's own goes back to the original project when the directory is gone.
        ensure: async ({
          session,
        }: {
          session: { directory: string; header: { cwd: string } };
        }) => {
          if (await directoryExists(session.directory)) return session.directory;
          if (await directoryExists(session.header.cwd)) return session.header.cwd;
          throw new Error("working-directory: directory does not exist");
        },
      },
      agents: { get: (id: string) => agents.get(id) },
    };
    mod.apply({
      on: (event: string, listener: Listener, options?: unknown) => {
        listeners.set(event, [...(listeners.get(event) ?? []), { listener, options }]);
      },
      effect: (callback: () => () => void) => disposers.push(callback()),
      get: (service: string) => services[service],
    });

    const waterfall = (event: string, args: unknown[], next: () => Promise<unknown>) => {
      const queue = [...(listeners.get(event) ?? [])];
      const step = (): Promise<unknown> => {
        const entry = queue.shift();
        return entry ? entry.listener(...args, step) : next();
      };
      return step();
    };
    const emit = async (event: string, payload: unknown) => {
      for (const { listener } of listeners.get(event) ?? []) {
        // A value returned from a serial event would stop the later listeners.
        expect(await listener(payload)).toBeUndefined();
      }
    };
    return {
      mod,
      listeners,
      agents,
      emit,
      waterfall,
      dispose: () => disposers.forEach((dispose) => dispose()),
      preToolUse: (exec: unknown, downstream: unknown = { kind: "allow" }) =>
        waterfall("tools/pre-execute", [exec], async () => downstream),
    };
  };

  const agent = ({ depth, id = "session-1" }: { depth?: number; id?: string } = {}) => ({
    inject: vi.fn(),
    steer: vi.fn(),
    session: {
      directory: testDir,
      header: { id, cwd: "/original", ...(depth !== undefined && { delegationDepth: depth }) },
    },
  });

  const toolCall = (name: string, args: unknown, extra: Record<string, unknown> = {}) => ({
    name,
    arguments: args,
    callId: "call-1",
    agent: agent(),
    signal: new AbortController().signal,
    ...extra,
  });

  describe("files", () => {
    it("writes the plugin and mounts it with one row of the home patch layer", async () => {
      await generate({ hooks: { stop: [{ command: "notify" }] } });

      const plugin = await readFileContent(join(testDir, ".dsh", "plugins", "rulesync-hooks.mjs"));
      expect(plugin).toContain("// Generated by rulesync. Do not edit manually.");
      expect(plugin).toContain('export const name = "rulesync-hooks";');
      // A plugin waiting for a service it injects would leave the guards off.
      expect(plugin).not.toContain("inject =");
      expect(await readFileContent(patchPath())).toBe(HOOKS_ROW);
    });

    it("reports nothing to do on a second run, and drift of the plugin or the row", async () => {
      const config = { hooks: { stop: [{ command: "notify" }] } };
      const count = async () => {
        const processor = new HooksProcessor({
          outputRoot: testDir,
          toolTarget: "dsh",
          global: true,
          dryRun: true,
          logger: createMockLogger(),
        });
        const files = await processor.convertRulesyncFilesToToolFiles([rulesyncHooks(config)]);
        return (await processor.writeAiFiles(files)).paths;
      };
      await generate(config);
      expect(await count()).toEqual([]);

      await writeFileContent(patchPath(), HOOKS_ROW + "      disabled: true\n");
      expect(await count()).toEqual([".dsh/cordis.patch.yml"]);
      await writeFileContent(patchPath(), HOOKS_ROW);
      await writeFileContent(join(testDir, ".dsh", "plugins", "rulesync-hooks.mjs"), "// edited\n");
      expect(await count()).toEqual([".dsh/plugins/rulesync-hooks.mjs"]);
    });

    it("writes under DSH_HOME when it is set", async () => {
      const dshHome = join(testDir, "harness");
      vi.stubEnv("DSH_HOME", dshHome);
      const processor = new HooksProcessor({
        outputRoot: dshHome,
        toolTarget: "dsh",
        global: true,
        logger: createMockLogger(),
      });
      await processor.writeAiFiles(
        await processor.convertRulesyncFilesToToolFiles([
          rulesyncHooks({ hooks: { stop: [{ command: "notify" }] } }),
        ]),
      );
      expect(await fileExists(join(dshHome, "plugins", "rulesync-hooks.mjs"))).toBe(true);
      expect(await readFileContent(join(dshHome, "cordis.patch.yml"))).toBe(HOOKS_ROW);
    });

    it("unmounts the plugin when no hook applies, and creates no patch file for none", async () => {
      await generate({ hooks: {} });
      expect(await fileExists(patchPath())).toBe(false);

      await generate({ hooks: { stop: [{ command: "notify" }] } });
      // An `http` hook is not supported, so nothing is left to run.
      const { files } = await generate({ hooks: { stop: [{ type: "http", url: "https://x" }] } });
      expect(await readFileContent(patchPath())).toBe("[]\n");
      const mod = await import(/* @vite-ignore */ pathToFileURL(files[0]!.getFilePath()).href);
      expect(mod.apply({})).toBeUndefined();
    });

    it("refuses to touch a patch file that is not a list", async () => {
      await writeFileContent(patchPath(), "plugins: {}\n");
      await expect(generate({ hooks: { stop: [{ command: "notify" }] } })).rejects.toThrow(
        /must be a YAML list/,
      );
      expect(await readFileContent(patchPath())).toBe("plugins: {}\n");
    });

    it("lists for deletion the plugin, and the patch file only while it holds the row", async () => {
      const processor = new HooksProcessor({
        outputRoot: testDir,
        toolTarget: "dsh",
        global: true,
        logger: createMockLogger(),
      });
      const listed = async () =>
        (await processor.loadToolFiles({ forDeletion: true })).map((file) =>
          file.getRelativePathFromCwd(),
        );
      await writeFileContent(patchPath(), "- id: web-settings\n  disabled: true\n");
      expect(await listed()).toEqual([".dsh/plugins/rulesync-hooks.mjs"]);

      await generate({ hooks: { stop: [{ command: "notify" }] } });
      expect(await listed()).toEqual([".dsh/plugins/rulesync-hooks.mjs", ".dsh/cordis.patch.yml"]);
      await processor.removeOrphanAiFiles(await processor.loadToolFiles({ forDeletion: true }), []);
      expect(await fileExists(join(testDir, ".dsh", "plugins", "rulesync-hooks.mjs"))).toBe(false);
      expect(await readFileContent(patchPath())).toBe("- id: web-settings\n  disabled: true\n");
    });

    it("does not mount a plugin that a link out of the harness home keeps from being written", async () => {
      const outside = await setupTestDirectory({ home: true });
      try {
        await ensureDir(join(testDir, ".dsh"));
        await symlink(outside.testDir, join(testDir, ".dsh", "plugins"), "junction");
        const { warnings } = await generate({ hooks: { stop: [{ command: "notify" }] } });
        expect(warnings).toEqual([expect.stringMatching(/Refusing to write .*rulesync-hooks/)]);
        expect(await fileExists(patchPath())).toBe(false);

        // A row that is already there is the user's setup to keep.
        await writeFileContent(patchPath(), HOOKS_ROW);
        await generate({ hooks: { stop: [{ command: "notify" }] } });
        expect(await readFileContent(patchPath())).toBe(HOOKS_ROW);
      } finally {
        await outside.cleanup();
      }
    });

    it("reports a failed removal when the patch file cannot be read", async () => {
      await generate({ hooks: { stop: [{ command: "notify" }] } });
      await writeFileContent(patchPath(), "- insert: [\n");
      const processor = new HooksProcessor({
        outputRoot: testDir,
        toolTarget: "dsh",
        global: true,
        logger: createMockLogger(),
      });
      expect(await processor.loadToolFiles({ forDeletion: true })).toEqual([]);
      expect(processor.hasFailedRemoval()).toBe(true);
    });

    it("is global-only and cannot be imported", async () => {
      expect(HooksProcessor.getToolTargets()).not.toContain("dsh");
      expect(HooksProcessor.getToolTargets({ global: true })).toContain("dsh");
      expect(HooksProcessor.getToolTargets({ global: true, importOnly: true })).not.toContain(
        "dsh",
      );
      expect(() =>
        DshHooks.fromRulesyncHooks({ rulesyncHooks: rulesyncHooks({ hooks: {} }) }),
      ).toThrow(/global-only/);
    });
  });

  describe("warnings", () => {
    beforeEach(() => {
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    });

    it("points out a tool the model can use to get around a guard", async () => {
      const uncovered = async (...matchers: (string | undefined)[]) =>
        (
          await generate({
            hooks: { preToolUse: matchers.map((matcher) => ({ command: "guard", matcher })) },
          })
        ).warnings.map((warning) => /but not "(\w+)"/.exec(warning)?.[1]);

      expect(await uncovered("Edit, Write")).toEqual(["apply_patch"]);
      expect(await uncovered("write")).toEqual(["apply_patch"]);
      expect(await uncovered("Edit|apply_patch")).toEqual([]);
      expect(await uncovered("Edit", "apply_patch")).toEqual(["apply_patch"]);
      // A hook for every tool, such as an audit log, does not make up for a guard's gap.
      expect(await uncovered(undefined, "Edit|Write")).toEqual(["apply_patch"]);
      expect(await uncovered(undefined, "*")).toEqual([]);
      expect(await uncovered("Bash|Read")).toEqual([]);
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      expect(await uncovered("Bash|Read")).toEqual(["pwsh"]);
      expect(await uncovered("Bash|pwsh")).toEqual([]);
    });

    it("reports what the plugin cannot do", async () => {
      const { warnings } = await generate({
        hooks: {
          preToolUse: [
            { command: "a", matcher: "MultiEdit|Edit|apply_patch" },
            { type: "prompt", prompt: "ok?" },
          ],
          beforeSubmitPrompt: [{ command: "b", failClosed: false, matcher: "x" }],
          stop: [{ command: "c", failClosed: true }],
          subagentStop: [{ command: "d", matcher: "code-reviewer" }],
          preCompact: [{ command: "e" }],
        },
        dsh: { hooks: { notAnEvent: [{ command: "f" }] } },
      });
      expect(warnings).toEqual([
        expect.stringMatching(/Skipped hook event\(s\) for dsh .*: preCompact, notAnEvent/),
        expect.stringMatching(/Skipped prompt-type hook\(s\) for dsh .*: preToolUse/),
        expect.stringMatching(/Skipped matcher hook\(s\) for dsh .*: beforeSubmitPrompt/),
        expect.stringMatching(
          /failClosed: false on "beforeSubmitPrompt" hook will be ignored — the generated DeepSeek Harness plugin/,
        ),
        expect.stringMatching(/failClosed on "stop" hook will be ignored/),
        expect.stringMatching(/"MultiEdit" in the "preToolUse" matcher .* no dsh counterpart/),
        expect.stringMatching(/Skipped the "subagentStop" hook .*"code-reviewer"/),
      ]);
    });

    it("lets the dsh block replace a shared event", async () => {
      const { files } = await generate({
        hooks: { stop: [{ command: "shared" }] },
        dsh: { hooks: { stop: [{ command: "for-dsh" }] } },
      });
      expect(files[0]!.getFileContent()).toContain('"for-dsh"');
      expect(files[0]!.getFileContent()).not.toContain('"shared"');
    });

    it("rejects a matcher that is not a regular expression", async () => {
      await expect(
        generate({ hooks: { preToolUse: [{ command: "a", matcher: "(" }] } }),
      ).rejects.toThrow(/Invalid regex pattern/);
    });
  });

  describe("tool gate (tools/pre-execute)", () => {
    it("sends Claude Code's payload, with canonical tool names and absolute paths", async () => {
      const log = payloadLog();
      const plugin = await loadPlugin({ hooks: { preToolUse: [{ command: log.command }] } });
      expect(plugin.listeners.get("tools/pre-execute")?.[0]?.options).toEqual({ prepend: true });

      expect(
        await plugin.preToolUse(toolCall("bash", { command: "ls", workdir: "packages" })),
      ).toEqual({ kind: "allow" });
      await plugin.preToolUse(toolCall("write", { file_path: "a.txt", content: "x" }));
      await plugin.preToolUse(
        toolCall("read", { file_path: "a.txt" }, { host: { id: "remote", cwd: "/srv" } }),
      );
      await plugin.preToolUse(toolCall("mcp__docs__search", { q: "x" }, { agent: undefined }));

      const base = { session_id: "session-1", cwd: testDir, hook_event_name: "PreToolUse" };
      expect(await log.read()).toEqual([
        {
          ...base,
          tool_name: "Bash",
          tool_input: { command: "ls", workdir: "packages" },
          tool_use_id: "call-1",
        },
        {
          ...base,
          tool_name: "Write",
          tool_input: { file_path: resolve(testDir, "a.txt"), content: "x" },
          tool_use_id: "call-1",
        },
        {
          ...base,
          tool_name: "Read",
          tool_input: { file_path: "a.txt" },
          tool_use_id: "call-1",
        },
        {
          ...base,
          session_id: "",
          tool_name: "mcp__docs__search",
          tool_input: { q: "x" },
          tool_use_id: "call-1",
        },
      ]);
    });

    it("hands the guard the path the file tools act on", async () => {
      const log = payloadLog();
      const plugin = await loadPlugin({ hooks: { preToolUse: [{ command: log.command }] } });
      const elsewhere = join(testDir, "elsewhere", "deep");
      const project = join(testDir, "project");
      await ensureDir(elsewhere);
      await ensureDir(project);
      await symlink(elsewhere, join(project, "link"), "junction");

      let calls = 0;
      const pathSeenFor = async (path: string, name: string, field: string) => {
        const call = toolCall(name, { [field]: path }, { callId: `call-${(calls += 1)}` });
        call.agent.session.directory = project;
        await plugin.preToolUse(call);
        const payload = (await log.read()).find(({ tool_use_id }) => tool_use_id === call.callId);
        return payload.tool_input[field];
      };
      const home = homedir();
      const cases: [path: string, seen: string, name?: string, field?: string][] = [
        ["~/pwned.txt", join(home, "pwned.txt")],
        ["~", home, "read"],
        ["~/.ssh/id", join(home, ".ssh", "id"), "edit"],
        ["~/a.png", join(home, "a.png"), "read_image"],
        ["~/a", join(home, "a"), "str_replace_editor", "path"],
        [join(testDir, "a.txt"), join(testDir, "a.txt")],
        // Neither is a home directory to dsh.
        ["~root/x", join(project, "~root", "x")],
        ["a/~/x", join(project, "a", "~", "x")],
        // ripgrep gets the path as written, so the guard does too.
        ["~/x", "~/x", "grep", "path"],
      ];
      if (process.platform !== "win32") {
        cases.push(
          ["~\\x", join(project, "~\\x")],
          // ".." leaves the directory the link leads to; as text it would stay in the project.
          ["link/../new.txt", join(testDir, "elsewhere", "new.txt")],
          ["link/../a/b.txt", join(testDir, "elsewhere", "a", "b.txt")],
          [`${project}/link/../new.txt`, join(testDir, "elsewhere", "new.txt")],
          ["../elsewhere/x", join(testDir, "elsewhere", "x")],
          // dsh refuses this one, so it is not made to look like a path in the project.
          ["missing/../x", `${project}/missing/../x`],
        );
      }
      const seen = await Promise.all(
        cases.map(async ([path, , name = "write", field = "file_path"]) => [
          path,
          await pathSeenFor(path, name, field),
        ]),
      );
      expect(seen).toEqual(cases.map(([path, expected]) => [path, expected]));
    });

    it("keeps credentials and dsh's own variables from the command, as dsh does", async () => {
      vi.stubEnv("RULESYNC_TEST_API_KEY", "secret");
      vi.stubEnv("rulesync_test_token", "secret");
      vi.stubEnv("DSH_HOME", "/custom-dsh");
      vi.stubEnv("RULESYNC_TEST_PLAIN", "kept");
      const names =
        "['RULESYNC_TEST_API_KEY','rulesync_test_token','DSH_HOME','RULESYNC_TEST_PLAIN']";
      const plugin = await loadPlugin({
        hooks: {
          preToolUse: [
            {
              command: nodeCommand(
                `process.stderr.write(${names}.filter((n)=>n in process.env).join());process.exitCode=2`,
              ),
            },
          ],
        },
      });
      expect(await plugin.preToolUse(toolCall("bash", {}))).toEqual({
        kind: "deny",
        reason: "RULESYNC_TEST_PLAIN",
      });
      expect(process.env.RULESYNC_TEST_API_KEY).toBe("secret");
    });

    it("runs the command in the session's current directory", async () => {
      const directory = join(testDir, "session dir");
      await writeFileContent(join(directory, "marker.txt"), "x");
      const plugin = await loadPlugin({
        hooks: {
          preToolUse: [{ command: nodeCommand("require('fs').readFileSync('marker.txt')") }],
        },
      });
      const call = toolCall("bash", {});
      call.agent.session.directory = directory;
      expect(await plugin.preToolUse(call)).toEqual({ kind: "allow" });
      expect(await plugin.preToolUse(toolCall("bash", {}))).toMatchObject({ kind: "deny" });
    });

    it.each([
      ["Bash", ["bash"]],
      ["bash", ["bash"]],
      ["Read|Edit", ["read", "edit"]],
      ["Write", ["write"]],
      // Plain names are exact, as in Claude Code.
      ["read", ["read"]],
      ["Edit, Write", ["edit", "write"]],
      ["Edit | Write", ["edit", "write"]],
      ["mcp__docs__search ,bash", ["bash", "mcp__docs__search"]],
      ["mcp__docs", []],
      ["Web.*", ["web_fetch", "web_search"]],
      ["^mcp__docs__", ["mcp__docs__search"]],
      [
        "*",
        [
          "bash",
          "read",
          "read_image",
          "edit",
          "write",
          "web_fetch",
          "web_search",
          "mcp__docs__search",
        ],
      ],
    ])(
      "tests the matcher %s against dsh's and the canonical tool name",
      async (matcher, denied) => {
        const plugin = await loadPlugin({
          hooks: { preToolUse: [{ command: fail("no"), matcher }] },
        });
        const names = ["bash", "read", "read_image", "edit", "write", "web_fetch", "web_search"];
        const seen: string[] = [];
        await Promise.all(
          [...names, "mcp__docs__search"].map(async (name) => {
            const decision = (await plugin.preToolUse(toolCall(name, {}))) as { kind: string };
            if (decision.kind === "deny") seen.push(name);
          }),
        );
        expect(seen.toSorted()).toEqual([...denied].toSorted());
      },
    );

    it("denies on exit code 2 with the sanitized stderr", async () => {
      const plugin = await loadPlugin({
        hooks: { preToolUse: [{ command: fail("\\u001b[31mno rm\\u202e here\\u001b[0m") }] },
      });
      expect(await plugin.preToolUse(toolCall("bash", {}))).toEqual({
        kind: "deny",
        reason: "no rm here",
      });
    });

    it("denies on any other failure: another exit code, a missing command, too much output", async () => {
      const deny = async (command: string) => {
        const plugin = await loadPlugin({ hooks: { preToolUse: [{ command }] } });
        return plugin.preToolUse(toolCall("bash", {}));
      };
      expect(await deny(nodeCommand("process.exitCode=1"))).toEqual({
        kind: "deny",
        reason: "Hook command failed with exit code 1.",
      });
      expect(await deny("rulesync-no-such-command")).toMatchObject({ kind: "deny" });
      expect(await deny(nodeCommand("process.stdout.write('x'.repeat(1200000))"))).toEqual({
        kind: "deny",
        reason: "Hook command wrote more than 1 MiB to stdout.",
      });
    });

    it("reads a JSON decision from stdout", async () => {
      const decide = async (output: unknown, downstream?: unknown) => {
        const plugin = await loadPlugin({
          hooks: { preToolUse: [{ command: printJson(output) }] },
        });
        return plugin.preToolUse(toolCall("bash", {}), downstream);
      };
      const permission = (permissionDecision: string) => ({
        hookSpecificOutput: { permissionDecision, permissionDecisionReason: "because" },
      });
      // Neither "allow" nor "ask" loosens what a later listener decides.
      const denied = { kind: "deny", reason: "sandbox" };
      expect(
        await Promise.all([
          decide(permission("deny")),
          decide({ decision: "block", reason: "old form" }),
          decide(permission("ask")),
          decide(permission("allow"), denied),
          decide(permission("ask"), denied),
          decide(["not", "an", "object"]),
        ]),
      ).toEqual([
        { kind: "deny", reason: "because" },
        { kind: "deny", reason: "old form" },
        { kind: "ask", reason: "because" },
        denied,
        denied,
        { kind: "allow" },
      ]);
    });

    it("lets a deny win over an earlier ask", async () => {
      const plugin = await loadPlugin({
        hooks: {
          preToolUse: [
            { command: printJson({ hookSpecificOutput: { permissionDecision: "ask" } }) },
            { command: fail("no") },
          ],
        },
      });
      expect(await plugin.preToolUse(toolCall("bash", {}))).toEqual({ kind: "deny", reason: "no" });
    });

    it("denies a call whose command timed out unless failClosed is false", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const decide = async (failClosed: boolean | undefined) => {
        const plugin = await loadPlugin({
          hooks: {
            preToolUse: [
              { command: nodeCommand("setTimeout(()=>{},20000)"), timeout: 0.3, failClosed },
            ],
          },
        });
        return plugin.preToolUse(toolCall("bash", {}));
      };
      const denied = { kind: "deny", reason: "Hook command timed out after 0.3 seconds." };
      expect(await Promise.all([decide(undefined), decide(true)])).toEqual([denied, denied]);
      expect(error).not.toHaveBeenCalled();
      expect(await decide(false)).toEqual({ kind: "allow" });
      expect(error).toHaveBeenCalledTimes(1);
    });

    it("lets failClosed: false through for a timeout only", async () => {
      const plugin = await loadPlugin({
        hooks: { preToolUse: [{ command: fail("broken", 1), failClosed: false }] },
      });
      expect(await plugin.preToolUse(toolCall("bash", {}))).toEqual({
        kind: "deny",
        reason: "broken",
      });
    });

    it("goes back to the original project when the session's directory is gone", async () => {
      const plugin = await loadPlugin({ hooks: { preToolUse: [{ command: "exit 0" }] } });
      const call = toolCall("bash", {});
      call.agent.session.directory = join(testDir, "removed-worktree");
      call.agent.session.header.cwd = testDir;
      expect(await plugin.preToolUse(call)).toEqual({ kind: "allow" });
      call.agent.session.header.cwd = join(testDir, "removed-too");
      await expect(plugin.preToolUse(call)).rejects.toThrow(/directory does not exist/);
    });

    it("fails the call rather than allowing it when the session cannot be read", async () => {
      const plugin = await loadPlugin({ hooks: { preToolUse: [{ command: "exit 0" }] } });
      await expect(plugin.preToolUse(toolCall("bash", {}, { agent: {} }))).rejects.toThrow();
    });

    it("cancels the call and kills the command when the turn is cancelled", async () => {
      const plugin = await loadPlugin({
        hooks: { preToolUse: [{ command: nodeCommand("setTimeout(()=>{},20000)") }] },
      });
      const controller = new AbortController();
      const decision = plugin.preToolUse(toolCall("bash", {}, { signal: controller.signal }));
      setTimeout(() => controller.abort(), 100);
      expect(await decision).toEqual({ kind: "cancel" });
    });

    it("kills running commands when the plugin is disposed, which denies the call", async () => {
      const plugin = await loadPlugin({
        hooks: { preToolUse: [{ command: nodeCommand("setTimeout(()=>{},20000)") }] },
      });
      const decision = plugin.preToolUse(toolCall("bash", {}));
      setTimeout(() => plugin.dispose(), 100);
      expect(await decision).toMatchObject({ kind: "deny" });
    });
  });

  describe("after a tool ran (tools/post-execute)", () => {
    const success = {
      isError: false,
      content: [{ type: "text", text: "output" }],
      value: { exitCode: 0 },
    };
    const failure = {
      isError: true,
      content: [{ type: "text", text: "Error: no file" }],
      error: { message: "no file" },
    };

    const run = async (
      plugin: Awaited<ReturnType<typeof loadPlugin>>,
      result: unknown,
      { dispatched = true, decision = { kind: "accept" } as object } = {},
    ) => {
      const exec = toolCall("edit", { file_path: "a.txt" });
      if (dispatched) await plugin.waterfall("tools/execute", [exec], async () => result);
      return plugin.waterfall("tools/post-execute", [exec, result], async () => decision);
    };

    it("tells a success from a failure, and skips a call that never ran", async () => {
      const log = payloadLog();
      const plugin = await loadPlugin({
        hooks: {
          postToolUse: [{ command: log.command, matcher: "Edit" }],
          postToolUseFailure: [{ command: log.command, matcher: "Edit" }],
        },
      });
      expect(await run(plugin, success)).toEqual({ kind: "accept" });
      expect(await run(plugin, failure)).toEqual({ kind: "accept" });
      expect(await run(plugin, failure, { dispatched: false })).toEqual({ kind: "accept" });

      const base = {
        session_id: "session-1",
        cwd: testDir,
        tool_name: "Edit",
        tool_input: { file_path: resolve(testDir, "a.txt") },
        tool_use_id: "call-1",
      };
      expect(await log.read()).toEqual([
        {
          ...base,
          hook_event_name: "PostToolUse",
          tool_response: { content: success.content, value: success.value },
        },
        { ...base, hook_event_name: "PostToolUseFailure", error: "no file" },
      ]);
    });

    it("adds feedback beside the result instead of replacing it", async () => {
      const plugin = await loadPlugin({
        hooks: {
          postToolUse: [
            { command: fail("lint: unused x") },
            { command: printJson({ decision: "block", reason: "run the tests" }) },
            { command: printJson({ hookSpecificOutput: { additionalContext: "see docs" } }) },
            { command: nodeCommand("console.log('plain text is not context')") },
          ],
        },
      });
      const downstream = { kind: "accept", additionalContexts: ["theirs"] };
      const decision = (await run(plugin, success, { decision: downstream })) as {
        kind: string;
        additionalContexts: [Record<string, unknown>, unknown];
      };
      expect(decision).toMatchObject({ kind: "accept" });
      expect(decision.additionalContexts).toEqual([
        {
          id: expect.stringMatching(/^[0-9a-f-]{36}$/),
          role: "user",
          source: { kind: "rulesync-hooks" },
          content: [
            {
              type: "text",
              text: [
                "postToolUse hook feedback:\nlint: unused x",
                "postToolUse hook feedback:\nrun the tests",
                "see docs",
              ].join("\n\n"),
            },
          ],
        },
        "theirs",
      ]);
    });

    it("keeps the result when the session cannot be read", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const plugin = await loadPlugin({ hooks: { postToolUse: [{ command: "exit 0" }] } });
      const exec = toolCall("bash", {}, { agent: {} });
      await plugin.waterfall("tools/execute", [exec], async () => success);
      expect(
        await plugin.waterfall("tools/post-execute", [exec, success], async () => "theirs"),
      ).toBe("theirs");
      expect(error).toHaveBeenCalledTimes(1);
    });

    it("only reports any other failure", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const plugin = await loadPlugin({ hooks: { postToolUse: [{ command: fail("oops", 1) }] } });
      expect(await run(plugin, success)).toEqual({ kind: "accept" });
      expect(error).toHaveBeenCalledWith("[rulesync-hooks] postToolUse hook failed: oops");
    });
  });

  describe("prompt gate (agent/pre-step)", () => {
    const user = (text: string) => ({
      source: { kind: "user" },
      content: [{ type: "text", text }],
    });
    const submit = (plugin: Awaited<ReturnType<typeof loadPlugin>>, messages: unknown[]) =>
      plugin.waterfall(
        "agent/pre-step",
        [{ agent: agent(), messages, signal: new AbortController().signal }],
        async () => ({ kind: "enter", messages }),
      );

    it("rejects the prompt on any failure, with the reason on stderr", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      for (const command of [fail("no secrets"), "rulesync-no-such-command"]) {
        const plugin = await loadPlugin({ hooks: { beforeSubmitPrompt: [{ command }] } });
        expect(await submit(plugin, [user("hi")])).toEqual({ kind: "reject" });
      }
      expect(error).toHaveBeenCalledWith(
        "[rulesync-hooks] beforeSubmitPrompt hook rejected the prompt: no secrets",
      );
    });

    it("runs for what a person typed only, and adds stdout as context", async () => {
      const log = payloadLog();
      const plugin = await loadPlugin({
        hooks: {
          beforeSubmitPrompt: [
            { command: log.command },
            { command: nodeCommand("console.log('branch: main')") },
          ],
        },
      });
      const notice = { source: { kind: "tool-jobs" }, content: [{ type: "text", text: "job" }] };
      expect(await submit(plugin, [notice])).toEqual({ kind: "enter", messages: [notice] });
      expect(await log.exists()).toBe(false);

      const prompt = user("fix it");
      expect(await submit(plugin, [notice, prompt])).toEqual({
        kind: "enter",
        messages: [
          notice,
          prompt,
          expect.objectContaining({ content: [{ type: "text", text: "branch: main" }] }),
        ],
      });
      expect(await log.read()).toEqual([
        {
          session_id: "session-1",
          cwd: testDir,
          hook_event_name: "UserPromptSubmit",
          prompt: "fix it",
        },
      ]);
    });
  });

  describe("session and subagent events", () => {
    it("injects sessionStart output into the main agent, testing the source", async () => {
      const log = payloadLog();
      const plugin = await loadPlugin({
        hooks: {
          sessionStart: [
            { command: nodeCommand("console.log('use pnpm')"), matcher: "startup|resume" },
            { command: log.command, matcher: "startup" },
          ],
        },
      });
      const main = agent();
      await plugin.emit("agent/created", { agent: main, source: "startup" });
      expect(main.inject).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ content: [{ type: "text", text: "use pnpm" }] }),
      );
      const child = agent({ depth: 1 });
      await plugin.emit("agent/created", { agent: child, source: "startup" });
      expect(child.inject).not.toHaveBeenCalled();
      await plugin.emit("agent/created", { agent: agent(), source: "clear" });
      expect(await log.read()).toEqual([
        {
          session_id: "session-1",
          cwd: testDir,
          hook_event_name: "SessionStart",
          source: "startup",
        },
      ]);
    });

    it("strips terminal and direction controls from the context", async () => {
      const plugin = await loadPlugin({
        hooks: {
          sessionStart: [
            { command: nodeCommand("console.log('\\u001b[31m red\\u001b[0m \\u202eabc\\u200b')") },
            {
              command: printJson({
                hookSpecificOutput: { additionalContext: "\u001b]0;title\u0007json" },
              }),
            },
          ],
        },
      });
      const main = agent();
      await plugin.emit("agent/created", { agent: main, source: "startup" });
      expect(main.inject).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ content: [{ type: "text", text: "red abc\n\njson" }] }),
      );
    });

    it("never fails the creation of a session", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const plugin = await loadPlugin({ hooks: { sessionStart: [{ command: fail("x", 1) }] } });
      await plugin.emit("agent/created", { agent: agent(), source: "startup" });
      await plugin.emit("agent/created", { agent: {}, source: "startup" });
      expect(error).toHaveBeenCalledTimes(2);
    });

    it("keeps the main agent going once per turn when a stop hook blocks", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const log = payloadLog();
      const plugin = await loadPlugin({
        hooks: { stop: [{ command: log.command }, { command: fail("tests fail") }] },
      });
      const main = agent();
      const { signal } = new AbortController();
      await plugin.emit("agent/turn-stopping", { agent: main, turn: 1, signal });
      expect(main.steer).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          content: [{ type: "text", text: "Stop hook feedback:\ntests fail" }],
        }),
      );
      await plugin.emit("agent/turn-stopping", { agent: main, turn: 1, signal });
      expect(main.steer).toHaveBeenCalledTimes(1);
      await plugin.emit("agent/turn-stopping", { agent: main, turn: 2, signal });
      expect(main.steer).toHaveBeenCalledTimes(2);
      const child = agent({ depth: 1 });
      await plugin.emit("agent/turn-stopping", { agent: child, turn: 1, signal });
      expect(child.steer).not.toHaveBeenCalled();
      expect((await log.read()).map((payload) => payload.stop_hook_active)).toEqual([
        false,
        true,
        false,
      ]);
    });

    it("lets the turn end when a stop command fails otherwise", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const plugin = await loadPlugin({
        hooks: { stop: [{ command: "rulesync-no-such-command" }] },
      });
      const main = agent();
      await plugin.emit("agent/turn-stopping", { agent: main, turn: 1 });
      expect(main.steer).not.toHaveBeenCalled();
    });

    it("reports a subagent under its parent's session", async () => {
      const log = payloadLog();
      const context = printJson({ hookSpecificOutput: { additionalContext: "be brief" } });
      const plugin = await loadPlugin({
        hooks: {
          subagentStart: [
            { command: log.command, matcher: "Explore, general-purpose" },
            { command: context, matcher: "general-.*" },
            { command: log.command, matcher: "general" },
          ],
          subagentStop: [{ command: log.command }],
        },
      });
      const child = agent({ id: "child", depth: 1 });
      plugin.agents.set("child", child);
      const info = { runId: "run-1", id: "child", parentSessionId: "session-1" };
      await plugin.emit("subagent/start", info);
      expect(child.inject).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ content: [{ type: "text", text: "be brief" }] }),
      );
      plugin.agents.delete("child");
      await plugin.emit("subagent/end", {
        ...info,
        lastAssistantMessage: [{ type: "text", text: "found it" }],
      });
      const base = {
        session_id: "session-1",
        cwd: testDir,
        agent_id: "child",
        agent_type: "general-purpose",
      };
      expect(await log.read()).toEqual([
        { ...base, hook_event_name: "SubagentStart" },
        {
          ...base,
          hook_event_name: "SubagentStop",
          stop_hook_active: false,
          last_assistant_message: "found it",
        },
      ]);
    });
  });
});
