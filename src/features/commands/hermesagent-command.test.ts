import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { hasPython3, runHermesPlugin } from "../../test-utils/hermes-plugin-runner.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { CommandsProcessor } from "./commands-processor.js";
import { HermesagentCommand } from "./hermesagent-command.js";
import { RulesyncCommand } from "./rulesync-command.js";

let testDir: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ testDir, cleanup } = await setupTestDirectory());
});

const originalHermesHome = process.env.HERMES_HOME;

afterEach(async () => {
  if (originalHermesHome === undefined) delete process.env.HERMES_HOME;
  else process.env.HERMES_HOME = originalHermesHome;
  await cleanup();
});

function rulesyncCommand(path = ".rulesync/commands/review.md"): RulesyncCommand {
  return new RulesyncCommand({
    relativeDirPath: ".rulesync/commands",
    relativeFilePath: path,
    frontmatter: { description: "Review the current changes" },
    body: "Review the diff carefully.",
  });
}

describe("HermesagentCommand", () => {
  it("generates an isolated JSON command spec", () => {
    const command = HermesagentCommand.fromRulesyncCommand({
      outputRoot: ".",
      rulesyncCommand: rulesyncCommand(),
    });

    expect(command.getRelativePathFromCwd()).toBe(".hermes/rulesync/commands/review.json");
    expect(JSON.parse(command.getFileContent())).toEqual({
      slug: "review",
      description: "Review the current changes",
      prompt: "Review the diff carefully.",
    });
  });

  it("imports a JSON command spec back to a rulesync command", () => {
    const command = new HermesagentCommand({
      relativeDirPath: ".hermes/rulesync/commands",
      relativeFilePath: "review.json",
      fileContent: JSON.stringify({
        slug: "review",
        description: "Review the current changes",
        prompt: "Review the diff carefully.",
      }),
    });

    const result = command.toRulesyncCommand();

    expect(result.getFrontmatter().description).toBe("Review the current changes");
    expect(result.getBody()).toBe("Review the diff carefully.");
  });

  it("generates a native plugin and preserves existing Hermes plugins", async () => {
    process.env.HERMES_HOME = testDir;
    const files = await HermesagentCommand.getAuxiliaryFiles({
      toolCommands: [
        HermesagentCommand.fromRulesyncCommand({
          rulesyncCommand: rulesyncCommand(),
          global: true,
        }),
      ],
      global: true,
    });
    const init = files.find((file) => file.getRelativeFilePath() === "__init__.py");
    const config = files.find((file) => file.getRelativePathFromCwd() === "config.yaml");
    expect(config).toBeDefined();

    expect(init?.getFileContent()).toContain("ctx.register_command(slug, handler, description)");
    // A slash command has no parent agent, so delegate_task cannot be called
    // from it; the prompt is queued as a user message instead (issue #3563).
    expect(init?.getFileContent()).not.toContain("ctx.dispatch_tool(");
    expect(init?.getFileContent()).toContain(
      'Path(__file__).resolve().parents[2] / "rulesync" / "commands"',
    );
    expect(init?.getFileContent()).not.toContain('Path.home() / ".hermes"');
    config?.setFileContent("plugins:\n  enabled:\n    - existing-plugin\n");
    expect(config?.getFileContent()).toContain("- existing-plugin");
    expect(config?.getFileContent()).toContain("- rulesync-commands");
  });

  it("generates the project plugin without a project config.yaml", async () => {
    const files = await HermesagentCommand.getAuxiliaryFiles({
      toolCommands: [
        HermesagentCommand.fromRulesyncCommand({ rulesyncCommand: rulesyncCommand() }),
      ],
    });

    // The project plugin is enabled in the resolved Hermes profile by the
    // shared project-plugin activation step, never in a project-local file.
    expect(files.map((file) => file.getRelativePathFromCwd()).toSorted()).toEqual([
      ".hermes/plugins/rulesync-commands/.rulesync-owned",
      ".hermes/plugins/rulesync-commands/__init__.py",
      ".hermes/plugins/rulesync-commands/plugin.yaml",
    ]);
    const init = files.find((file) => file.getRelativeFilePath() === "__init__.py");
    expect(init?.getFileContent()).toContain(
      'Path(__file__).resolve().parents[2] / "rulesync" / "commands"',
    );
  });

  it.runIf(hasPython3)(
    "queues the command prompt as a user message and reports a refused injection",
    async () => {
      const files = await HermesagentCommand.getAuxiliaryFiles({
        toolCommands: [
          HermesagentCommand.fromRulesyncCommand({ rulesyncCommand: rulesyncCommand() }),
        ],
      });
      const init = files.find((file) => file.getRelativeFilePath() === "__init__.py");
      if (!init) throw new Error("Hermes commands plugin was not generated");
      const spec = {
        slug: "review",
        description: "Review the current changes",
        prompt: "Review the diff carefully.",
      };

      const accepted = await runHermesPlugin({
        root: join(testDir, "accepted"),
        pluginName: "rulesync-commands",
        pluginInit: init.getFileContent(),
        specKind: "commands",
        specs: { "review.json": spec },
        args: "src/",
        handlerKwargs: { session_key: "agent:main:cli:abc" },
      });
      expect(accepted.commands).toEqual(["review"]);
      expect(accepted.injected).toEqual([
        {
          content: "Review the diff carefully.\n\nUser arguments:\nsrc/",
          role: "user",
          kwargs: { session_key: "agent:main:cli:abc" },
        },
      ]);
      expect(accepted.replies.review).toBe("Queued the /review command.");

      const refused = await runHermesPlugin({
        root: join(testDir, "refused"),
        pluginName: "rulesync-commands",
        pluginInit: init.getFileContent(),
        specKind: "commands",
        specs: { "review.json": spec },
        args: "",
        injectResult: false,
        contextSessionKey: "agent:main:telegram:dm:1",
      });
      expect(refused.injected[0]?.kwargs).toEqual({ session_key: "agent:main:telegram:dm:1" });
      expect(refused.replies.review).toBe(
        "Hermes refused to queue the /review command: there is no active session, or this plugin " +
          "may not inject messages. In gateway sessions, set " +
          "plugins.entries.rulesync-commands.allow_gateway_injection: true in config.yaml.",
      );
    },
  );

  it("cleans the commands plugin only when its ownership marker matches", async () => {
    const pluginDir = join(testDir, ".hermes", "plugins", "rulesync-commands");
    const markerPath = join(pluginDir, ".rulesync-owned");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(markerPath, "user-managed\n", "utf8");
    expect(await HermesagentCommand.canDeleteAuxiliaryFiles({ outputRoot: testDir })).toBe(false);

    await writeFile(markerPath, "Generated and owned by RuleSync.\n", "utf8");
    expect(await HermesagentCommand.canDeleteAuxiliaryFiles({ outputRoot: testDir })).toBe(true);
    const files = await HermesagentCommand.getAuxiliaryFiles({
      toolCommands: [],
      outputRoot: testDir,
      forDeletion: true,
    });
    expect(files.map((file) => file.getRelativeFilePath())).toContain(".rulesync-owned");
  });

  it("fails when a Hermes command and skill expose the same slash name", async () => {
    const skillDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "review");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nname: review\ndescription: Review changes\n---\n",
      "utf8",
    );
    const processor = new CommandsProcessor({
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      toolTarget: "hermesagent",
      global: true,
      logger: createMockLogger(),
    });

    await expect(processor.convertRulesyncFilesToToolFiles([rulesyncCommand()])).rejects.toThrow(
      "Hermes command and skill slash-name collision: review",
    );
  });

  it("fails when nested commands normalize to the same Hermes slash name", async () => {
    const processor = new CommandsProcessor({
      toolTarget: "hermesagent",
      global: true,
      logger: createMockLogger(),
    });

    await expect(
      processor.convertRulesyncFilesToToolFiles([
        rulesyncCommand(".rulesync/commands/a/review.md"),
        rulesyncCommand(".rulesync/commands/b/review.md"),
      ]),
    ).rejects.toThrow("Hermes command slash-name collision");
  });

  it("uses Hermes slash normalization for commands and skill frontmatter names", async () => {
    const skillDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "different-directory");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      '---\nname: Review_PR\ndescription: Review changes\ntargets: ["hermesagent"]\n---\n',
      "utf8",
    );
    const processor = new CommandsProcessor({
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      toolTarget: "hermesagent",
      global: true,
      logger: createMockLogger(),
    });

    await expect(
      processor.convertRulesyncFilesToToolFiles([
        rulesyncCommand(".rulesync/commands/review-pr.md"),
      ]),
    ).rejects.toThrow("Hermes command and skill slash-name collision: review-pr");
  });

  it("ignores slash-name collisions with skills that do not target Hermes", async () => {
    const skillDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "review");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      '---\nname: review\ndescription: Review changes\ntargets: ["claudecode"]\n---\n',
      "utf8",
    );
    const processor = new CommandsProcessor({
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      toolTarget: "hermesagent",
      global: true,
      logger: createMockLogger(),
    });

    await expect(
      processor.convertRulesyncFilesToToolFiles([rulesyncCommand()]),
    ).resolves.toBeDefined();
  });

  it("ignores a skill directory whose name it cannot address", async () => {
    // Globbed, `back\\slash` came back as two segments and `RulesyncSkill.fromDir`
    // threw over `.../skills/back/slash` — a directory that does not exist —
    // failing the whole run. The skills processor only reports such a name, so
    // the collision check must not be the thing that stops generation.
    const skillDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "back\\slash");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      '---\nname: review\ndescription: Review changes\ntargets: ["hermesagent"]\n---\n',
      "utf8",
    );
    const processor = new CommandsProcessor({
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      toolTarget: "hermesagent",
      global: true,
      logger: createMockLogger(),
    });

    await expect(
      processor.convertRulesyncFilesToToolFiles([rulesyncCommand()]),
    ).resolves.toBeDefined();
  });

  it("ignores a SKILL.md nested below a skill directory", async () => {
    // The `**` glob this used to walk built the name `review/examples`, which no
    // `AiDir` accepts, so a skill shipping an example of its own broke the run.
    const nestedDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "review", "examples");
    await mkdir(nestedDir, { recursive: true });
    await writeFile(
      join(nestedDir, "SKILL.md"),
      '---\nname: examples\ndescription: An example\ntargets: ["hermesagent"]\n---\n',
      "utf8",
    );
    await writeFile(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "review", "SKILL.md"),
      '---\nname: review\ndescription: Review changes\ntargets: ["claudecode"]\n---\n',
      "utf8",
    );
    const processor = new CommandsProcessor({
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      toolTarget: "hermesagent",
      global: true,
      logger: createMockLogger(),
    });

    await expect(
      processor.convertRulesyncFilesToToolFiles([rulesyncCommand()]),
    ).resolves.toBeDefined();
  });

  it("lets a later root's case-variant skill directory shadow an earlier root's skill", async () => {
    // The skills processor treats `Review` and `review` as one directory, so
    // the collision check must resolve the same single winner instead of
    // seeing both spellings and failing on the shadowed one.
    const baseSkillDir = join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "Review");
    const overlaySkillDir = join(testDir, ".rulesync.local", "skills", "review");
    await mkdir(baseSkillDir, { recursive: true });
    await mkdir(overlaySkillDir, { recursive: true });
    await writeFile(
      join(baseSkillDir, "SKILL.md"),
      '---\nname: review\ndescription: Review changes\ntargets: ["hermesagent"]\n---\n',
      "utf8",
    );
    await writeFile(
      join(overlaySkillDir, "SKILL.md"),
      '---\nname: review\ndescription: Review changes\ntargets: ["claudecode"]\n---\n',
      "utf8",
    );
    const processor = new CommandsProcessor({
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH), join(testDir, ".rulesync.local")],
      toolTarget: "hermesagent",
      global: true,
      logger: createMockLogger(),
    });

    await expect(
      processor.convertRulesyncFilesToToolFiles([rulesyncCommand()]),
    ).resolves.toBeDefined();
  });

  it("rejects command names that collide after case normalization", async () => {
    const processor = new CommandsProcessor({
      inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
      toolTarget: "hermesagent",
      global: true,
      logger: createMockLogger(),
    });

    await expect(
      processor.convertRulesyncFilesToToolFiles([
        rulesyncCommand(".rulesync/commands/Review.md"),
        rulesyncCommand(".rulesync/commands/review.md"),
      ]),
    ).rejects.toThrow('both normalize to "review"');
  });

  describe("removeOrphanAiFiles", () => {
    const enabledConfig = "plugins:\n  enabled:\n    - existing-plugin\n    - rulesync-commands\n";

    async function sweepCommandsPlugin({
      outputRoot,
      dryRun = false,
      global = true,
    }: {
      outputRoot: string;
      dryRun?: boolean;
      global?: boolean;
    }) {
      // Global scope with `HERMES_HOME` pointing at the output root, so the
      // profile layout (`plugins/`, `config.yaml`) is the same on every platform.
      if (global) process.env.HERMES_HOME = outputRoot;
      const processor = new CommandsProcessor({
        outputRoot,
        inputRoots: [join(outputRoot, RULESYNC_RELATIVE_DIR_PATH)],
        toolTarget: "hermesagent",
        dryRun,
        global,
        logger: createMockLogger(),
      });
      const existingFiles = await processor.loadToolFiles({ forDeletion: true });
      await processor.removeOrphanAiFiles(existingFiles, []);
      return processor.getSweepWrites();
    }

    // The config rewrite is part of the mutation plan, listed under `commands`
    // with the `plugins` key it changes — identically in a dry run.
    const expectedSweepWrites = {
      paths: ["config.yaml"],
      keyOperations: [
        { action: "write", path: "config.yaml", key: "plugins", keyPath: ["plugins"] },
      ],
    };

    it("disables the commands plugin once its ownership marker is swept", async () => {
      const markerPath = join(testDir, "plugins", "rulesync-commands", ".rulesync-owned");
      const configPath = join(testDir, "config.yaml");
      await mkdir(join(testDir, "plugins", "rulesync-commands"), { recursive: true });
      await writeFile(markerPath, "Generated and owned by RuleSync.\n", "utf8");
      await writeFile(configPath, enabledConfig, "utf8");

      expect(await sweepCommandsPlugin({ outputRoot: testDir })).toEqual(expectedSweepWrites);

      const config = await readFile(configPath, "utf8");
      expect(config).toContain("- existing-plugin");
      expect(config).not.toContain("- rulesync-commands");
    });

    it("reports the same config rewrite under --dry-run without writing it", async () => {
      const markerDir = join(testDir, "plugins", "rulesync-commands");
      const configPath = join(testDir, "config.yaml");
      await mkdir(markerDir, { recursive: true });
      await writeFile(join(markerDir, ".rulesync-owned"), "Generated and owned by RuleSync.\n");
      await writeFile(configPath, enabledConfig, "utf8");

      expect(await sweepCommandsPlugin({ outputRoot: testDir, dryRun: true })).toEqual(
        expectedSweepWrites,
      );

      expect(await readFile(configPath, "utf8")).toBe(enabledConfig);
    });

    it.skipIf(process.platform === "win32")(
      "keeps the commands plugin enabled when the sweep refuses to delete its marker",
      async () => {
        // The plugin directory is a link out of the output root, so the base
        // sweep keeps the marker; disabling the plugin anyway would leave a
        // marker behind for a plugin rulesync no longer enables.
        const outputRoot = join(testDir, "project");
        const outsideDir = join(testDir, "outside");
        const markerPath = join(outsideDir, ".rulesync-owned");
        const configPath = join(outputRoot, "config.yaml");
        await mkdir(outsideDir, { recursive: true });
        await mkdir(join(outputRoot, "plugins"), { recursive: true });
        await writeFile(markerPath, "Generated and owned by RuleSync.\n", "utf8");
        await symlink(outsideDir, join(outputRoot, "plugins", "rulesync-commands"));
        await writeFile(configPath, enabledConfig, "utf8");

        expect(await sweepCommandsPlugin({ outputRoot })).toEqual({
          paths: [],
          keyOperations: [],
        });

        expect(await readFile(markerPath, "utf8")).toContain("owned by RuleSync");
        expect(await readFile(configPath, "utf8")).toBe(enabledConfig);
      },
    );

    it("removes the project plugin without rewriting any config", async () => {
      const pluginDir = join(testDir, ".hermes", "plugins", "rulesync-commands");
      const projectConfigPath = join(testDir, ".hermes", "config.yaml");
      await mkdir(pluginDir, { recursive: true });
      await writeFile(join(pluginDir, ".rulesync-owned"), "Generated and owned by RuleSync.\n");
      await writeFile(join(pluginDir, "__init__.py"), "", "utf8");
      // Hermes does not read a project-local config.yaml; a file at that path
      // belongs to the user and must be left untouched by the project sweep.
      await writeFile(projectConfigPath, enabledConfig, "utf8");

      expect(await sweepCommandsPlugin({ outputRoot: testDir, global: false })).toEqual({
        paths: [],
        keyOperations: [],
      });

      await expect(readFile(join(pluginDir, ".rulesync-owned"), "utf8")).rejects.toThrow();
      expect(await readFile(projectConfigPath, "utf8")).toBe(enabledConfig);
    });
  });
});
