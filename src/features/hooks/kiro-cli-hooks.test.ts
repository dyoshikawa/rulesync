import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { KiroCliHooks } from "./kiro-cli-hooks.js";
import { KiroIdeHooks } from "./kiro-ide-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

describe("KiroCliHooks", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  it("writes the standalone v1 hooks file Kiro CLI 3.0 reads (#2408)", () => {
    // The embedded `.kiro/agents/default.json` format this target used to emit
    // is documented as not working in 3.0.
    expect(KiroCliHooks.getSettablePaths()).toEqual({
      relativeDirPath: join(".kiro", "hooks"),
      relativeFilePath: "rulesync.json",
    });
  });

  it("reads the shared kiro override block and warns about per-target blocks", async () => {
    const logger = createMockLogger();
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: { sessionStart: [{ command: "echo shared" }] },
        kiro: { hooks: { stop: [{ command: "echo kiro" }] } },
        // Per-target blocks are read by nothing: both Kiro targets write the
        // same file, so they share the `kiro` block.
        "kiro-cli": { hooks: { stop: [{ command: "echo kiro-cli" }] } },
      }),
    });

    const hooks = await KiroCliHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: true,
      logger,
    });

    expect(hooks).toBeInstanceOf(KiroCliHooks);
    const parsed = JSON.parse(hooks.getFileContent());
    expect(parsed.version).toBe("v1");
    const triggers = Object.fromEntries(
      parsed.hooks.map((entry: { trigger: string; action: { command?: string } }) => [
        entry.trigger,
        entry.action.command,
      ]),
    );
    expect(triggers.SessionStart).toBe("echo shared");
    expect(triggers.Stop).toBe("echo kiro");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"kiro-cli.hooks" block'));
  });

  it("generates the identical file for kiro-cli and kiro-ide", async () => {
    const fileContent = JSON.stringify({
      hooks: { sessionStart: [{ command: "echo shared" }] },
      kiro: { hooks: { PostFileSave: [{ command: "echo saved" }] } },
    });
    const makeRulesyncHooks = () =>
      new RulesyncHooks({
        outputRoot: "/mock",
        relativeDirPath: ".rulesync",
        relativeFilePath: "hooks.json",
        fileContent,
      });

    const cli = await KiroCliHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: makeRulesyncHooks(),
      validate: true,
    });
    const ide = await KiroIdeHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: makeRulesyncHooks(),
      validate: true,
    });

    // Both targets write the same `.kiro/hooks/rulesync.json`, so whichever
    // runs last must not change the result.
    expect(cli.getRelativeDirPath()).toBe(ide.getRelativeDirPath());
    expect(cli.getRelativeFilePath()).toBe(ide.getRelativeFilePath());
    expect(cli.getFileContent()).toBe(ide.getFileContent());
    expect(cli.getFileContent()).toContain("echo saved");
  });

  it("routes imported hooks into the shared kiro override block", async () => {
    const hooksDir = join(testDir, ".kiro", "hooks");
    await ensureDir(hooksDir);
    await writeFileContent(
      join(hooksDir, "rulesync.json"),
      JSON.stringify({
        version: "v1",
        hooks: [
          {
            name: "on-save",
            // A trigger with no canonical event, so it can only survive in the
            // tool-specific override block.
            trigger: "PostFileSave",
            action: { type: "command", command: "echo saved" },
          },
        ],
      }),
    );

    const hooks = await KiroCliHooks.fromFile({ outputRoot: testDir });
    expect(hooks).toBeInstanceOf(KiroCliHooks);

    const imported = JSON.parse(hooks.toRulesyncHooks().getFileContent());
    expect(imported.kiro.hooks.PostFileSave[0].command).toBe("echo saved");
    expect(imported["kiro-cli"]).toBeUndefined();
    expect(imported["kiro-ide"]).toBeUndefined();
  });

  it("writes a prompt hook as an agent action", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: {
          stop: [{ type: "prompt", prompt: "Summarize the session" }],
        },
      }),
    });

    const hooks = await KiroCliHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: true,
    });

    const entries = JSON.parse(hooks.getFileContent()).hooks as Array<{
      trigger: string;
      action: { type: string; prompt?: string };
    }>;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.trigger).toBe("Stop");
    expect(entries[0]?.action).toEqual({ type: "agent", prompt: "Summarize the session" });
  });

  it("warns about the CLI-only SessionEnd and SubagentStop triggers for kiro-ide only", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: {
          sessionEnd: [{ command: "echo bye" }],
          subagentStop: [{ command: "./check-subagent.sh" }],
          stop: [{ command: "echo done" }],
        },
      }),
    });

    const ideLogger = createMockLogger();
    const ide = await KiroIdeHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: true,
      logger: ideLogger,
    });
    expect(ideLogger.warn).toHaveBeenCalledTimes(1);
    expect(ideLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Kiro IDE does not run the CLI-only "SessionEnd", "SubagentStop"'),
    );

    const cliLogger = createMockLogger();
    const cli = await KiroCliHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: true,
      logger: cliLogger,
    });
    expect(cliLogger.warn).not.toHaveBeenCalled();
    // The triggers are still written, so the shared file is the same for both targets.
    expect(ide.getFileContent()).toBe(cli.getFileContent());
  });

  it("keeps the compaction-reason matcher on PreCompact / PostCompact without warning (CLI 3.9.0+)", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: {
          preCompact: [{ command: "./snapshot.sh", matcher: "manual" }],
          postCompact: [{ command: "./restore.sh", matcher: "auto|overflow" }],
        },
      }),
    });

    const cliLogger = createMockLogger();
    const cli = await KiroCliHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: true,
      logger: cliLogger,
    });
    expect(cliLogger.warn).not.toHaveBeenCalled();
    const entries = JSON.parse(cli.getFileContent()).hooks as Array<{
      trigger: string;
      matcher?: string;
    }>;
    expect(entries.map(({ trigger, matcher }) => ({ trigger, matcher }))).toEqual([
      { trigger: "PreCompact", matcher: "manual" },
      { trigger: "PostCompact", matcher: "auto|overflow" },
    ]);

    // Both targets write the same file, so kiro-ide keeps the matcher too.
    const ide = await KiroIdeHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: true,
      logger: createMockLogger(),
    });
    expect(ide.getFileContent()).toBe(cli.getFileContent());
  });

  it("maps sessionEnd and subagentStop to Kiro CLI V3's SessionEnd and SubagentStop triggers", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({
        hooks: {
          // A separate trigger, not folded into Stop the way the legacy format did.
          sessionEnd: [{ command: "echo bye" }],
          subagentStop: [{ matcher: "reviewer", command: "./check-subagent.sh" }],
        },
      }),
    });

    const hooks = await KiroCliHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      validate: true,
    });

    const entries = JSON.parse(hooks.getFileContent()).hooks as Array<{
      trigger: string;
      matcher?: string;
      action: { type: string; command?: string };
    }>;
    expect(entries.map((entry) => entry.trigger)).toEqual(["SessionEnd", "SubagentStop"]);
    expect(entries[0]?.matcher).toBeUndefined();
    expect(entries[1]?.matcher).toBe("reviewer");
    expect(entries[1]?.action).toEqual({ type: "command", command: "./check-subagent.sh" });

    // Import maps both triggers back to the canonical events.
    await writeFileContent(
      join(testDir, ".kiro", "hooks", "rulesync.json"),
      hooks.getFileContent(),
    );
    const imported = JSON.parse(
      (await KiroCliHooks.fromFile({ outputRoot: testDir })).toRulesyncHooks().getFileContent(),
    );
    expect(imported.hooks.sessionEnd[0].command).toBe("echo bye");
    expect(imported.hooks.subagentStop[0]).toMatchObject({
      matcher: "reviewer",
      command: "./check-subagent.sh",
    });
  });

  it("keeps its own class identity through forDeletion", () => {
    const deleted = KiroCliHooks.forDeletion({
      outputRoot: testDir,
      relativeDirPath: join(".kiro", "hooks"),
      relativeFilePath: "rulesync.json",
    });
    expect(deleted).toBeInstanceOf(KiroCliHooks);
    expect(JSON.parse(deleted.getFileContent()).hooks).toEqual([]);
  });

  it("reads and writes the user-scope hooks file in global mode", async () => {
    const rulesyncHooks = new RulesyncHooks({
      outputRoot: "/mock",
      relativeDirPath: ".rulesync",
      relativeFilePath: "hooks.json",
      fileContent: JSON.stringify({ hooks: { stop: [{ command: "echo global" }] } }),
    });

    const hooks = await KiroCliHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks,
      global: true,
      validate: true,
    });

    // Kiro CLI 2.13.0 added the user-scope `~/.kiro/hooks/` location; the
    // relative path is the same and the scope is resolved by `outputRoot`.
    expect(hooks.getRelativeDirPath()).toBe(join(".kiro", "hooks"));
    expect(JSON.parse(hooks.getFileContent()).hooks[0].action.command).toBe("echo global");
  });
});
