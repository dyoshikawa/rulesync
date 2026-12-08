import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { KimiCodePluginHooks } from "./kimi-code-plugin-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

describe("KimiCodePluginHooks", () => {
  let testDir: string;
  let pluginRoot: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    pluginRoot = join(testDir, "review-tools");
    await ensureDir(pluginRoot);
  });

  afterEach(async () => {
    await cleanup();
  });

  const buildRulesyncHooks = (config: Record<string, unknown>) =>
    new RulesyncHooks({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({ version: 1, ...config }),
    });

  it("writes the hooks list into the manifest with commands left verbatim", async () => {
    const existing = JSON.stringify({ name: "review-tools", commands: "./commands/" });
    await writeFileContent(join(pluginRoot, "kimi.plugin.json"), existing);

    const hooks = await KimiCodePluginHooks.fromRulesyncHooks({
      outputRoot: pluginRoot,
      rulesyncHooks: buildRulesyncHooks({
        hooks: {
          preToolUse: [{ command: "node ./hooks/check-bash.mjs", matcher: "Bash", timeout: 5 }],
        },
        "kimi-code": { hooks: { SessionHeartbeat: [{ command: "./hooks/beat.sh" }] } },
      }),
    });
    hooks.setFileContent(existing);

    expect(JSON.parse(hooks.getFileContent())).toEqual({
      name: "review-tools",
      commands: "./commands/",
      hooks: [
        {
          event: "PreToolUse",
          command: "node ./hooks/check-bash.mjs",
          matcher: "Bash",
          timeout: 5,
        },
        { event: "SessionHeartbeat", command: "./hooks/beat.sh" },
      ],
    });
    expect(hooks.isDeletable()).toBe(false);
  });

  it("removes the hooks key when no hooks are generated", async () => {
    const existing = JSON.stringify({
      name: "review-tools",
      hooks: [{ event: "Stop", command: "./a.sh" }],
    });
    await writeFileContent(join(pluginRoot, "kimi.plugin.json"), existing);

    const hooks = await KimiCodePluginHooks.fromRulesyncHooks({
      outputRoot: pluginRoot,
      rulesyncHooks: buildRulesyncHooks({ hooks: {} }),
    });
    hooks.setFileContent(existing);

    expect(JSON.parse(hooks.getFileContent())).toEqual({ name: "review-tools" });
  });

  it("imports the manifest's hooks into canonical events", async () => {
    await writeFileContent(
      join(pluginRoot, "kimi.plugin.json"),
      JSON.stringify({
        name: "review-tools",
        hooks: [{ event: "PreToolUse", matcher: "Bash", command: "./hooks/check.sh" }],
      }),
    );

    const hooks = await KimiCodePluginHooks.fromFile({ outputRoot: pluginRoot });
    const imported = JSON.parse(hooks.toRulesyncHooks().getFileContent());

    expect(imported.hooks).toEqual({
      preToolUse: [{ type: "command", command: "./hooks/check.sh", matcher: "Bash" }],
    });
  });
});

describe("KimiCodePluginHooks edge cases", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  it("fails to load, so import skips, when the plugin has no manifest", async () => {
    await expect(KimiCodePluginHooks.fromFile({ outputRoot: testDir })).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("produces an empty payload, creating no manifest, when there are no hooks", async () => {
    const hooks = await KimiCodePluginHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({ version: 1, hooks: {} }),
      }),
    });

    expect(JSON.parse(hooks.getFileContent())).toEqual({});
    expect(hooks.shouldSkipCreationWhenPayloadEmpty()).toBe(true);
    expect(hooks.shouldRemoveWhenLeftEmpty()).toBe(false);
  });
});
