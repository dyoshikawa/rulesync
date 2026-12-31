import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { tsImport } from "tsx/esm/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { readFileContent, writeFileContent } from "../../utils/file.js";
import { GajaecodeHooks } from "./gajaecode-hooks.js";
import { OmpHooks } from "./omp-hooks.js";
import { PiHooks } from "./pi-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

describe.each([
  ["Pi", PiHooks],
  ["oh-my-pi", OmpHooks],
  ["Gajae-Code", GajaecodeHooks],
] as const)("%s command hook arguments", (_name, Target) => {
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

  type Hook = { command: string; args?: string[] };

  async function handlerOf(canonicalEvent: string, nativeEvent: string, hook: Hook) {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({ version: 1, hooks: { [canonicalEvent]: [hook] } }),
    });
    const code = Target.fromRulesyncHooks({ outputRoot: testDir, rulesyncHooks }).getFileContent();
    const file = join(testDir, "rulesync-hooks.ts");
    await writeFileContent(file, code);
    const extension = await tsImport(pathToFileURL(file).href, import.meta.url);
    const on = vi.fn();
    extension.default({ on });
    return on.mock.calls.find(([event]) => event === nativeEvent)?.[1];
  }

  async function sessionStart(hook: Hook) {
    const handler = await handlerOf("sessionStart", "session_start", hook);
    return handler();
  }

  it("passes each argument unchanged to the executable", async () => {
    const result = join(testDir, "recorded arguments.json");
    const args = ["two words", "", "a*b", 'one"quote'];
    await sessionStart({
      command: process.execPath,
      args: [
        "-e",
        'require("node:fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))',
        result,
        ...args,
      ],
    });
    expect(JSON.parse(await readFileContent(result))).toEqual(args);
  });

  it("blocks a tool call when a command with args fails or cannot start", async () => {
    const callTool = async (hook: Hook) => {
      const handler = await handlerOf("preToolUse", "tool_call", hook);
      return handler({ toolName: "bash", input: { command: "ls" } }, { cwd: testDir });
    };
    const script = (code: string): Hook => ({ command: process.execPath, args: ["-e", code] });

    expect(await callTool(script("process.exit(0)"))).toBeUndefined();
    expect(await callTool(script('console.error("no way"); process.exit(2)'))).toMatchObject({
      block: true,
      reason: expect.stringContaining("no way"),
    });
    expect(await callTool({ command: "~/rulesync-missing.sh", args: [] })).toMatchObject({
      block: true,
    });
  });

  it("keeps using the shell when args is absent", async () => {
    const result = join(testDir, "legacy command.txt");
    await sessionStart({ command: `echo recorded > "${result}"` });
    expect((await readFileContent(result)).trim()).toBe("recorded");
  });

  it("does not run a shell even when args is empty", async () => {
    const command = "echo rulesync-argument-test";
    await expect(sessionStart({ command, args: [] })).rejects.toMatchObject({ code: "ENOENT" });
  });
});
