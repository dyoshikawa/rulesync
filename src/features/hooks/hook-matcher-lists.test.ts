import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { tsImport } from "tsx/esm/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { AmpHooks } from "./amp-hooks.js";
import { KiloHooks } from "./kilo-hooks.js";
import { MimocodeHooks } from "./mimocode-hooks.js";
import { OmpHooks } from "./omp-hooks.js";
import { OpencodeHooks } from "./opencode-hooks.js";
import { PiHooks } from "./pi-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

/** Whether the loaded plugin denies a call of `tool`, whose guard always fails. */
type Denies = (tool: string) => Promise<boolean>;

const throws = async (run: () => Promise<unknown>): Promise<boolean> => {
  try {
    await run();
    return false;
  } catch (error) {
    // Only the guard's own failure is a denial.
    expect(String(error)).toMatch(/hook/);
    return true;
  }
};

/** Register the handlers of a plugin that calls `on(event, handler)`. */
const handlersOf = (mod: any): Record<string, any> => {
  const on = vi.fn();
  mod.default({ on });
  return Object.fromEntries(on.mock.calls);
};

const loadPiStyle = async (mod: any): Promise<Denies> => {
  const handlers = handlersOf(mod);
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "s1" } };
  return async (tool) =>
    (await handlers.tool_call({ toolName: tool, input: {} }, ctx))?.block === true;
};

const loadAmp = async (mod: any): Promise<Denies> => {
  const handlers = handlersOf(mod);
  const $ = async () => ({ exitCode: 1, stdout: "", stderr: "denied" });
  return async (tool) => (await handlers["tool.call"]({ tool }, { $ })).action !== "allow";
};

const loadOpencodeV1 = async (mod: any): Promise<Denies> => {
  const create = mod.RulesyncHooksPlugin ?? mod.default.server;
  const hooks = await create({ directory: process.cwd() });
  return (tool) =>
    throws(() =>
      hooks["tool.execute.before"]({ tool, sessionID: "s1", callID: "c1" }, { args: {} }),
    );
};

const loadOpencodeV2 = async (mod: any): Promise<Denies> => {
  const hook = vi.fn(async () => ({ dispose: async () => {} }));
  await mod.default.setup({
    location: { directory: process.cwd() },
    tool: { hook },
    session: { hook },
    event: {
      subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }),
    },
  });
  const calls: any[][] = hook.mock.calls;
  const before = calls.find(([name]) => name === "execute.before")?.[1];
  return (tool) => throws(() => before({ tool, sessionID: "s1", id: "c1", input: {} }));
};

/** `tools` are the names the runtime reports for an edit, a write and a read. */
const PLUGINS = [
  { target: "pi", Hooks: PiHooks, load: loadPiStyle, tools: ["edit", "write", "read"] },
  { target: "omp", Hooks: OmpHooks, load: loadPiStyle, tools: ["edit", "write", "read"] },
  {
    target: "opencode",
    Hooks: OpencodeHooks,
    load: loadOpencodeV2,
    tools: ["edit", "write", "read"],
  },
  { target: "kilo", Hooks: KiloHooks, load: loadOpencodeV1, tools: ["edit", "write", "read"] },
  {
    target: "mimocode",
    Hooks: MimocodeHooks,
    load: loadOpencodeV1,
    tools: ["edit", "write", "read"],
  },
  { target: "amp", Hooks: AmpHooks, load: loadAmp, tools: ["Edit", "Write", "Read"] },
];

describe("hook matchers listing exact names", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    // The OpenCode-style plugins run commands with `Bun.spawn`: the CLI probe works, the guard fails.
    const stream = (text: string) => new Response(text).body;
    vi.stubGlobal("Bun", {
      sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
      spawn: (argv: string[]) => {
        const probe = argv.at(-1) === "echo rulesync";
        return {
          exited: Promise.resolve(probe ? 0 : 1),
          stdout: stream(probe ? "rulesync" : ""),
          stderr: stream(""),
        };
      },
    });
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe.each(PLUGINS)("$target", ({ Hooks, load, tools: [edit, write, read] }) => {
    it.each(["Edit|Write", "Edit, Write", "Edit | Write", "Edit,Write"])(
      "should guard both tools of the matcher %j",
      async (matcher) => {
        const plugin = Hooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks: new RulesyncHooks({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
            relativeFilePath: "hooks.json",
            fileContent: JSON.stringify({
              version: 1,
              hooks: { preToolUse: [{ command: "exit 1", matcher }] },
            }),
            validate: false,
          }),
          validate: false,
        });
        const filePath = join(testDir, "plugin.ts");
        await writeFileContent(filePath, plugin.getFileContent());
        const denies = await load(await tsImport(pathToFileURL(filePath).href, import.meta.url));

        expect(await denies(edit!)).toBe(true);
        expect(await denies(write!)).toBe(true);
        expect(await denies(read!)).toBe(false);
      },
    );
  });
});
