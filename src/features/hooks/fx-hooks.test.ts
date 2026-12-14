import { chmod, stat } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { FX_HOOK_EVENTS, FX_MATCHER_HOOK_EVENTS } from "../../types/hooks.js";
import { writeFileContent } from "../../utils/file.js";
import { FxHooks } from "./fx-hooks.js";
import { HooksProcessor } from "./hooks-processor.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

const { getHomeDirectoryMock } = vi.hoisted(() => ({ getHomeDirectoryMock: vi.fn() }));
vi.mock("../../utils/file.js", async () => {
  const actual = await vi.importActual<typeof import("../../utils/file.js")>("../../utils/file.js");
  return { ...actual, getHomeDirectory: getHomeDirectoryMock };
});

const buildRulesyncHooks = (testDir: string, config: Record<string, unknown>): RulesyncHooks =>
  new RulesyncHooks({
    outputRoot: testDir,
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: "hooks.json",
    fileContent: JSON.stringify(config),
    validate: false,
  });

describe("FxHooks", () => {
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

  it("should use .fx/hooks.json for both scopes", () => {
    const expected = { relativeDirPath: ".fx", relativeFilePath: "hooks.json" };
    expect(FxHooks.getSettablePaths()).toEqual(expected);
    expect(FxHooks.getSettablePaths({ global: true })).toEqual(expected);
  });

  it("should take a matcher only on the events fx filters", () => {
    expect(FX_MATCHER_HOOK_EVENTS).toContain("preToolUse");
    expect(FX_MATCHER_HOOK_EVENTS).toContain("sessionStart");
    expect(FX_MATCHER_HOOK_EVENTS).not.toContain("stop");
    expect(FX_MATCHER_HOOK_EVENTS).not.toContain("beforeSubmitPrompt");
    expect(FX_HOOK_EVENTS).toHaveLength(23);
    expect(FX_MATCHER_HOOK_EVENTS).not.toContain("stopCancelled");
  });

  it("should emit Claude-shaped command hooks with fx event names", async () => {
    const rulesyncHooks = buildRulesyncHooks(testDir, {
      version: 1,
      hooks: {
        preToolUse: [
          { matcher: "Bash", command: "./check.sh", timeout: 5, failClosed: true },
          { matcher: "Bash", type: "prompt", prompt: "Is this safe?" },
        ],
        beforeSubmitPrompt: [{ command: "prompt.sh" }],
        preModelInvocation: [{ command: "model.sh" }],
        stop: [{ matcher: "ignored", command: "stop.sh" }],
        // fx has no worktree events.
        worktreeCreate: [{ command: "worktree.sh" }],
      },
      fx: { hooks: { Interrupt: [{ command: "interrupt.sh" }] } },
    });

    const hooks = await FxHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: false,
    });
    const parsed = JSON.parse(hooks.getFileContent());

    expect(Object.keys(parsed.hooks).toSorted()).toEqual([
      "Interrupt",
      "PreModelRequest",
      "PreToolUse",
      "Stop",
      "UserPromptSubmit",
    ]);
    expect(parsed.hooks.PreToolUse).toEqual([
      {
        matcher: "Bash",
        hooks: [
          {
            type: "command",
            command: '"$FX_PROJECT_DIR"/check.sh',
            timeout: 5,
            onFailure: "block",
          },
        ],
      },
    ]);
    expect(parsed.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: "stop.sh" }] }]);
    expect(parsed.hooks.Interrupt[0].hooks[0].command).toBe("interrupt.sh");
  });

  it("should keep the keys of an existing hooks file it does not own", async () => {
    await writeFileContent(
      join(testDir, ".fx", "hooks.json"),
      JSON.stringify({
        claude_settings: true,
        hooks: { Stop: [{ hooks: [{ type: "command", command: "old.sh" }] }] },
      }),
    );
    const rulesyncHooks = buildRulesyncHooks(testDir, {
      version: 1,
      hooks: { sessionStart: [{ command: "start.sh" }] },
    });

    const hooks = await FxHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: false,
    });
    const parsed = JSON.parse(hooks.getFileContent());

    expect(parsed.claude_settings).toBe(true);
    expect(Object.keys(parsed.hooks)).toEqual(["SessionStart"]);
    expect(hooks.isDeletable()).toBe(false);
  });

  it("should import fx hooks back to canonical events", () => {
    const hooks = new FxHooks({
      outputRoot: testDir,
      relativeDirPath: ".fx",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Edit|Write",
              hooks: [{ type: "command", command: '"$FX_PROJECT_DIR"/fmt.sh', onFailure: "block" }],
            },
          ],
          PostModelRequest: [{ hooks: [{ type: "command", command: "after.sh" }] }],
          Interrupt: [{ hooks: [{ type: "command", command: "interrupt.sh" }] }],
        },
      }),
      validate: false,
    });

    const json = hooks.toRulesyncHooks().getJson();

    expect(json.hooks.preToolUse?.[0]).toMatchObject({
      matcher: "Edit|Write",
      command: "./fmt.sh",
      failClosed: true,
    });
    expect(json.hooks.postModelInvocation?.[0]?.command).toBe("after.sh");
    expect(json.hooks.stopCancelled?.[0]?.command).toBe("interrupt.sh");
    expect(json.fx).toBeUndefined();
  });

  it("should round-trip canonical stopCancelled as fx's Interrupt without a matcher", async () => {
    const rulesyncHooks = buildRulesyncHooks(testDir, {
      version: 1,
      hooks: { stopCancelled: [{ matcher: "ignored", command: "cancelled.sh" }] },
    });

    const hooks = await FxHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: false,
    });
    const parsed = JSON.parse(hooks.getFileContent());
    expect(parsed.hooks).toEqual({
      Interrupt: [{ hooks: [{ type: "command", command: "cancelled.sh" }] }],
    });

    const imported = new FxHooks({
      outputRoot: testDir,
      relativeDirPath: ".fx",
      relativeFilePath: "hooks.json",
      fileContent: hooks.getFileContent(),
      validate: false,
    })
      .toRulesyncHooks()
      .getJson();
    expect(imported.hooks.stopCancelled?.[0]?.command).toBe("cancelled.sh");
  });

  it("should write exec-form commands as authored, since fx runs them without a shell", async () => {
    const rulesyncHooks = buildRulesyncHooks(testDir, {
      version: 1,
      hooks: {
        preToolUse: [
          { matcher: "Bash", command: "./guard.sh", args: ["--strict"] },
          { matcher: "Bash", command: "./shell-guard.sh" },
        ],
      },
    });

    const hooks = await FxHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: false,
    });
    const handlers = JSON.parse(hooks.getFileContent()).hooks.PreToolUse.flatMap(
      (group: { hooks: unknown[] }) => group.hooks,
    );

    expect(handlers).toEqual([
      { type: "command", command: "./guard.sh", args: ["--strict"] },
      { type: "command", command: '"$FX_PROJECT_DIR"/shell-guard.sh' },
    ]);

    const imported = hooks.toRulesyncHooks().getJson();
    expect(imported.hooks.preToolUse?.[0]).toMatchObject({
      command: "./guard.sh",
      args: ["--strict"],
    });
  });

  it("should write the user hooks file owner-only and leave the project file's mode alone", async () => {
    const rulesyncHooks = buildRulesyncHooks(testDir, {
      version: 1,
      hooks: { stop: [{ command: "stop.sh" }] },
    });

    const global = await FxHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: false,
      global: true,
    });
    const project = await FxHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: false,
    });

    expect(global.getFileMode()).toBe(0o600);
    expect(project.getFileMode()).toBeUndefined();
  });

  describe("file mode", () => {
    let homeDir: string;
    let cleanupHome: () => Promise<void>;

    beforeEach(async () => {
      ({ testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true }));
      getHomeDirectoryMock.mockReturnValue(homeDir);
    });

    afterEach(async () => {
      await cleanupHome();
      getHomeDirectoryMock.mockReset();
    });

    const rulesyncHooks = () =>
      buildRulesyncHooks(testDir, { version: 1, hooks: { stop: [{ command: "stop.sh" }] } });
    const generate = async ({ outputRoot, global }: { outputRoot: string; global: boolean }) => {
      const processor = new HooksProcessor({
        outputRoot,
        toolTarget: "fx",
        global,
        logger: createMockLogger(),
      });
      return processor.writeAiFiles([
        await FxHooks.fromRulesyncHooks({
          outputRoot,
          rulesyncHooks: rulesyncHooks(),
          validate: false,
          global,
        }),
      ]);
    };
    const modeOf = async (filePath: string) => (await stat(filePath)).mode & 0o777;

    it.skipIf(process.platform === "win32")(
      "should tighten an unchanged user hooks file that the group or others can write",
      async () => {
        const filePath = join(homeDir, ".fx", "hooks.json");

        await generate({ outputRoot: homeDir, global: true });
        expect(await modeOf(filePath)).toBe(0o600);
        // 0775 carries an executable bit, so restoring a missing one alone
        // would leave it group-writable.
        for (const mode of [0o664, 0o775]) {
          await chmod(filePath, mode);
          const result = await generate({ outputRoot: homeDir, global: true });
          // The content is unchanged, so nothing is reported as written.
          expect(result.count).toBe(0);
          expect(await modeOf(filePath)).toBe(0o600);
        }
      },
    );

    it.skipIf(process.platform === "win32")(
      "should leave the mode of an unchanged project hooks file alone",
      async () => {
        const filePath = join(testDir, ".fx", "hooks.json");

        await generate({ outputRoot: testDir, global: false });
        await chmod(filePath, 0o664);
        expect((await generate({ outputRoot: testDir, global: false })).count).toBe(0);
        expect(await modeOf(filePath)).toBe(0o664);
      },
    );
  });
});
