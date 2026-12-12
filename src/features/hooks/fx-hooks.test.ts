import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { FX_HOOK_EVENTS, FX_MATCHER_HOOK_EVENTS } from "../../types/hooks.js";
import { writeFileContent } from "../../utils/file.js";
import { FxHooks } from "./fx-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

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
    expect(FX_HOOK_EVENTS).toHaveLength(22);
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
      fx: { hooks: { TurnEnd: [{ command: "turn.sh" }] } },
    });

    const hooks = await FxHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: false,
    });
    const parsed = JSON.parse(hooks.getFileContent());

    expect(Object.keys(parsed.hooks).toSorted()).toEqual([
      "PreModelRequest",
      "PreToolUse",
      "Stop",
      "TurnEnd",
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
    expect(parsed.hooks.TurnEnd[0].hooks[0].command).toBe("turn.sh");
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
    expect(json.fx?.hooks?.Interrupt).toHaveLength(1);
  });
});
