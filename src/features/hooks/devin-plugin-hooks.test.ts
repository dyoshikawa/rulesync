import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { removeFile, writeFileContent } from "../../utils/file.js";
import { DevinHooks } from "./devin-hooks.js";
import { DevinPluginHooks } from "./devin-plugin-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

describe("DevinPluginHooks", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  it("writes the bare event map to hooks.json at the plugin root", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        version: 1,
        hooks: { preToolUse: [{ matcher: "exec", command: "./scripts/check.sh" }] },
      }),
    });

    const hooks = await DevinPluginHooks.fromRulesyncHooks({ outputRoot: testDir, rulesyncHooks });
    const projectHooks = await DevinHooks.fromRulesyncHooks({ outputRoot: testDir, rulesyncHooks });

    expect(hooks).toBeInstanceOf(DevinPluginHooks);
    expect(hooks.getRelativeDirPath()).toBe(".");
    expect(hooks.getRelativeFilePath()).toBe("hooks.json");
    expect(hooks.isDeletable()).toBe(true);
    expect(JSON.parse(hooks.getFileContent())).not.toHaveProperty("hooks");
    expect(JSON.parse(hooks.getFileContent())).toEqual({
      PreToolUse: [
        {
          matcher: "exec",
          hooks: [{ type: "command", command: '"${DEVIN_PLUGIN_ROOT:?}"/scripts/check.sh' }],
        },
      ],
    });
    // The non-plugin `devin` target keeps the command as written.
    expect(JSON.parse(projectHooks.getFileContent())).toEqual({
      PreToolUse: [
        { matcher: "exec", hooks: [{ type: "command", command: "./scripts/check.sh" }] },
      ],
    });
  });

  it("anchors later ./ script words but leaves bare commands as written", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        version: 1,
        hooks: {
          postToolUse: [
            { matcher: "edit", command: "node ./scripts/format.js" },
            { matcher: "edit", command: "npx prettier --write ./src" },
          ],
        },
      }),
    });

    const hooks = await DevinPluginHooks.fromRulesyncHooks({ outputRoot: testDir, rulesyncHooks });
    const commands = JSON.parse(hooks.getFileContent()).PostToolUse.flatMap(
      (group: { hooks: Array<{ command: string }> }) => group.hooks.map((hook) => hook.command),
    );

    expect(commands).toEqual([
      'node "${DEVIN_PLUGIN_ROOT:?}"/scripts/format.js',
      "npx prettier --write ./src",
    ]);
  });

  it("writes the canonical failClosed as fail_closed", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        version: 1,
        hooks: { preToolUse: [{ matcher: "exec", command: "./guard.sh", failClosed: true }] },
      }),
    });

    const hooks = await DevinPluginHooks.fromRulesyncHooks({ outputRoot: testDir, rulesyncHooks });

    expect(JSON.parse(hooks.getFileContent())).toEqual({
      PreToolUse: [
        {
          matcher: "exec",
          hooks: [
            { type: "command", command: '"${DEVIN_PLUGIN_ROOT:?}"/guard.sh', fail_closed: true },
          ],
        },
      ],
    });
  });

  it("keeps the trigger matcher of a preCompact hook under PreCompact", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        version: 1,
        hooks: { preCompact: [{ matcher: "manual", command: "./scripts/pre-compact.sh" }] },
      }),
    });

    const hooks = await DevinPluginHooks.fromRulesyncHooks({ outputRoot: testDir, rulesyncHooks });

    expect(JSON.parse(hooks.getFileContent())).toEqual({
      PreCompact: [
        {
          matcher: "manual",
          hooks: [{ type: "command", command: '"${DEVIN_PLUGIN_ROOT:?}"/scripts/pre-compact.sh' }],
        },
      ],
    });
  });

  it("imports hooks.json back into canonical hooks", async () => {
    await writeFileContent(
      join(testDir, "hooks.json"),
      JSON.stringify({
        PreToolUse: [
          { matcher: "exec", hooks: [{ type: "command", command: "./scripts/check.sh" }] },
        ],
      }),
    );

    const hooks = await DevinPluginHooks.fromFile({ outputRoot: testDir });

    expect(hooks).toBeInstanceOf(DevinPluginHooks);
    expect(hooks.toRulesyncHooks().getJson().hooks.preToolUse).toEqual([
      expect.objectContaining({ matcher: "exec", command: "./scripts/check.sh" }),
    ]);
  });

  it("imports a list matcher as the regex alternation of its items", async () => {
    await writeFileContent(
      join(testDir, "hooks.json"),
      JSON.stringify({
        PreToolUse: [
          {
            matcher: ["exec", "edit"],
            hooks: [{ type: "command", command: "./scripts/check.sh" }],
          },
        ],
      }),
    );

    const hooks = await DevinPluginHooks.fromFile({ outputRoot: testDir });

    expect(hooks.toRulesyncHooks().getJson().hooks.preToolUse).toEqual([
      expect.objectContaining({ matcher: "exec|edit", command: "./scripts/check.sh" }),
    ]);
  });

  it("converts the plugin-root variables back to ./ on import", async () => {
    await writeFileContent(
      join(testDir, "hooks.json"),
      JSON.stringify({
        PreToolUse: [
          {
            matcher: "exec",
            hooks: [
              { type: "command", command: '"$DEVIN_PLUGIN_ROOT"/scripts/a.sh' },
              { type: "command", command: "$DEVIN_PLUGIN_ROOT/scripts/b.sh" },
              { type: "command", command: '"$PLUGIN_ROOT"/scripts/c.sh' },
              { type: "command", command: "${PLUGIN_ROOT}/scripts/d.sh" },
              { type: "command", command: '"$CLAUDE_PLUGIN_ROOT"/scripts/e.sh' },
              { type: "command", command: 'node "$DEVIN_PLUGIN_ROOT"/scripts/f.js' },
              { type: "command", command: '"${DEVIN_PLUGIN_ROOT:?}"/scripts/g.sh' },
              { type: "command", command: "node ${DEVIN_PLUGIN_ROOT:?}/scripts/h.js" },
            ],
          },
        ],
      }),
    );

    const hooks = await DevinPluginHooks.fromFile({ outputRoot: testDir });
    const commands = hooks
      .toRulesyncHooks()
      .getJson()
      .hooks.preToolUse?.map((hook) => hook.command);

    expect(commands).toEqual([
      "./scripts/a.sh",
      "./scripts/b.sh",
      "./scripts/c.sh",
      "./scripts/d.sh",
      "./scripts/e.sh",
      "node ./scripts/f.js",
      "./scripts/g.sh",
      "node ./scripts/h.js",
    ]);
  });

  it("round-trips an anchored command through generate and import", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        version: 1,
        hooks: { preToolUse: [{ matcher: "exec", command: '"./scripts/my hook.sh" --fast' }] },
      }),
    });

    const generated = await DevinPluginHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
    });
    await writeFileContent(join(testDir, "hooks.json"), generated.getFileContent());
    const imported = await DevinPluginHooks.fromFile({ outputRoot: testDir });

    expect(JSON.parse(generated.getFileContent()).PreToolUse[0].hooks[0].command).toBe(
      '"${DEVIN_PLUGIN_ROOT:?}"/"scripts/my hook.sh" --fast',
    );
    expect(imported.toRulesyncHooks().getJson().hooks.preToolUse?.[0]?.command).toBe(
      '"./scripts/my hook.sh" --fast',
    );
  });

  it("imports fail_closed from hooks.json as the canonical failClosed", async () => {
    await writeFileContent(
      join(testDir, "hooks.json"),
      JSON.stringify({
        PreToolUse: [
          {
            matcher: "exec",
            hooks: [{ type: "command", command: "./scripts/guard.sh", fail_closed: true }],
          },
        ],
      }),
    );

    const hooks = await DevinPluginHooks.fromFile({ outputRoot: testDir });

    expect(hooks.toRulesyncHooks().getJson().hooks.preToolUse).toEqual([
      expect.objectContaining({
        matcher: "exec",
        command: "./scripts/guard.sh",
        failClosed: true,
      }),
    ]);
  });

  describe("the manifest's hooks field", () => {
    const eventMap = (command: string) => ({
      PreToolUse: [{ matcher: "exec", hooks: [{ type: "command", command }] }],
    });

    const writeJson = (path: string, value: unknown) =>
      writeFileContent(join(testDir, ...path.split("/")), JSON.stringify(value));

    const importCommands = async () => {
      const logger = createMockLogger();
      const hooks = await DevinPluginHooks.fromFile({ outputRoot: testDir, logger });
      return {
        commands: (hooks.toRulesyncHooks().getJson().hooks.preToolUse ?? []).map(
          (hook) => hook.command,
        ),
        warnings: logger.warn.mock.calls.map(([message]) => String(message)),
      };
    };

    beforeEach(async () => {
      await writeJson("hooks.json", eventMap("root"));
      await writeJson("hooks/hooks.json", { hooks: eventMap("nested") });
      await writeJson("devin/hooks.json", eventMap("named"));
      await writeJson("devin/extra.json", eventMap("extra"));
    });

    it.each([
      { hooks: undefined, expected: ["root", "nested"] },
      { hooks: "devin/hooks.json", expected: ["root", "nested", "named"] },
      {
        hooks: ["devin/hooks.json", "./devin/extra.json", "./hooks.json", "devin/hooks.json"],
        expected: ["root", "nested", "named", "extra"],
      },
      { hooks: { paths: ["devin/hooks.json"], exclusive: true }, expected: ["named"] },
      { hooks: { paths: ["devin/hooks.json"] }, expected: ["root", "nested", "named"] },
      { hooks: eventMap("inline"), expected: ["root", "nested"] },
    ])("imports $expected for $hooks", async ({ hooks, expected }) => {
      await writeJson(".devin-plugin/plugin.json", { name: "p", hooks });

      const { commands, warnings } = await importCommands();

      expect(commands).toEqual(expected);
      expect(warnings).toEqual([expect.stringContaining("Imported Devin plugin hooks from")]);
    });

    it("drops paths outside the plugin and reports missing files", async () => {
      await writeJson(".devin-plugin/plugin.json", {
        name: "p",
        hooks: {
          paths: [
            "../outside.json",
            "/etc/hooks.json",
            "~/hooks.json",
            "C:\\hooks.json",
            "gone.json",
          ],
          exclusive: true,
        },
      });

      const { commands, warnings } = await importCommands();

      expect(commands).toEqual([]);
      expect(warnings).toHaveLength(5);
      expect(warnings.filter((warning) => warning.includes("outside the plugin"))).toHaveLength(4);
      expect(warnings[4]).toContain('"gone.json"');
    });

    it("skips a directory and a non-string entry but keeps the other files", async () => {
      await writeJson(".devin-plugin/plugin.json", {
        name: "p",
        hooks: ["devin", 5, "devin/hooks.json"],
      });

      const { commands, warnings } = await importCommands();

      expect(commands).toEqual(["root", "nested", "named"]);
      expect(warnings).toEqual([
        expect.stringContaining("that are not strings"),
        expect.stringContaining('"devin", which cannot be read'),
        expect.stringContaining("Imported Devin plugin hooks from"),
      ]);
    });

    it("imports a hook that several files repeat once", async () => {
      await writeJson("hooks.json", eventMap('"${DEVIN_PLUGIN_ROOT:?}"/check.sh'));
      await writeJson("hooks/hooks.json", { hooks: eventMap('"$CLAUDE_PLUGIN_ROOT"/check.sh') });

      expect((await importCommands()).commands).toEqual(["./check.sh"]);
    });

    it.each(["{ nope", "null"])("fails when the only hook file there holds %s", async (content) => {
      await removeFile(join(testDir, "hooks.json"));
      await writeFileContent(join(testDir, "hooks", "hooks.json"), content);

      await expect(DevinPluginHooks.fromFile({ outputRoot: testDir })).rejects.toThrow(
        /"hooks\/hooks\.json" could not be loaded/,
      );

      await writeJson("hooks.json", {});
      await expect(DevinPluginHooks.fromFile({ outputRoot: testDir })).rejects.toThrow(
        /could not be loaded/,
      );
    });

    it.each(["{ nope", "[1]"])(
      "keeps the root hooks when the manifest is broken and another file holds %s",
      async (content) => {
        await writeFileContent(join(testDir, ".devin-plugin", "plugin.json"), "{ nope");
        await writeFileContent(join(testDir, "hooks", "hooks.json"), content);

        const { commands, warnings } = await importCommands();

        expect(commands).toEqual(["root"]);
        expect(warnings).toHaveLength(2);
      },
    );

    it("fails when the root hooks.json is not valid JSON", async () => {
      await writeFileContent(join(testDir, "hooks.json"), "{ nope");

      await expect(importCommands()).rejects.toThrow(/Failed to parse Devin hooks content/);
    });

    it("warns on generate when an exclusive manifest leaves hooks.json out", async () => {
      const generate = async () => {
        const logger = createMockLogger();
        const rulesyncHooks = new RulesyncHooks({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            version: 1,
            hooks: { preToolUse: [{ matcher: "exec", command: "./guard.sh" }] },
          }),
        });
        await DevinPluginHooks.fromRulesyncHooks({ outputRoot: testDir, rulesyncHooks, logger });
        return logger.warn.mock.calls.map(([message]) => String(message));
      };

      await writeJson(".devin-plugin/plugin.json", {
        name: "p",
        hooks: { paths: ["devin/hooks.json"], exclusive: true },
      });
      expect(await generate()).toEqual([
        expect.stringContaining("Devin does not run the hooks Rulesync writes there"),
      ]);

      await writeJson(".devin-plugin/plugin.json", {
        name: "p",
        hooks: { paths: ["./hooks.json"], exclusive: true },
      });
      expect(await generate()).toEqual([]);
    });
  });
});
