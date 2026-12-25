import { chmod, rm, symlink } from "node:fs/promises";
import { join } from "node:path";

import { dump, load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createOrphanSweepPlan } from "../../lib/orphan-sweep.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, fileExists, readFileContent, writeFileContent } from "../../utils/file.js";
import { getPreviewChanges, withPreviewWriteOverlay } from "../../utils/preview-write-overlay.js";
import { isRecord } from "../../utils/type-guards.js";
import { CommandsProcessor } from "./commands-processor.js";
import { RovodevCommand } from "./rovodev-command.js";
import { RulesyncCommand } from "./rulesync-command.js";
import { ToolCommand } from "./tool-command.js";

describe("RovodevCommand", () => {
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

  describe("removeOrphanAiFiles", () => {
    async function sweep({
      toolTarget,
      global,
      dryRun = false,
      logger = createMockLogger(),
    }: {
      toolTarget: "rovo" | "rovodev";
      global: boolean;
      dryRun?: boolean;
      logger?: ReturnType<typeof createMockLogger>;
    }) {
      const processor = new CommandsProcessor({
        outputRoot: testDir,
        toolTarget,
        global,
        dryRun,
        logger,
      });
      const existingFiles = await processor.loadToolFiles({ forDeletion: true });
      await processor.removeOrphanAiFiles(existingFiles, []);
      return processor.getSweepWrites().paths;
    }

    it.each([
      { toolTarget: "rovo", global: true },
      { toolTarget: "rovodev", global: true },
      { toolTarget: "rovodev", global: false },
    ] as const)(
      "prunes the last $toolTarget prompt after deletion (global: $global)",
      async ({ toolTarget, global }) => {
        const dir = join(testDir, `.${toolTarget}`);
        const path = join(dir, "prompts.yml");
        const body = join(dir, "prompts", "review.md");
        const keep = [
          { name: "external", content_file: "prompts/../custom/mine.md" },
          { name: "inline", content: "custom" },
          { name: "missing", content_file: "prompts/missing.md" },
          { name: "other", content_file: "prompts/extra.txt" },
        ];
        const original = dump({
          setting: true,
          prompts: [{ name: "review", content_file: "./prompts/review.md" }, ...keep],
        });
        await writeFileContent(path, original);
        await writeFileContent(body, "body");

        const writes = [`.${toolTarget}/prompts.yml`];
        expect(await sweep({ toolTarget, global, dryRun: true })).toEqual(writes);
        expect(await readFileContent(path)).toBe(original);
        expect(await readFileContent(body)).toBe("body");

        const logger = createMockLogger();
        expect(await sweep({ toolTarget, global, logger })).toEqual(writes);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"review"'));
        expect(await fileExists(body)).toBe(false);
        expect(load(await readFileContent(path))).toEqual({ setting: true, prompts: keep });
        expect(await sweep({ toolTarget, global, dryRun: true })).toEqual([]);
      },
    );

    it("records the pruned manifest of a dry run as the real run writes it", async () => {
      const path = join(testDir, ".rovodev", "prompts.yml");
      await writeFileContent(
        path,
        dump({
          prompts: [
            { name: "review", content_file: "prompts/review.md" },
            { name: "inline", content: "custom" },
          ],
        }),
      );
      await writeFileContent(join(testDir, ".rovodev", "prompts", "review.md"), "body");

      const previewed = await withPreviewWriteOverlay(async () => {
        await sweep({ toolTarget: "rovodev", global: false, dryRun: true });
        return getPreviewChanges().get(path);
      });
      await sweep({ toolTarget: "rovodev", global: false });

      expect(previewed).toBe(await readFileContent(path));
    });

    it("prunes an absolute content_file entry and keeps the other absolute entries", async () => {
      const promptsDir = join(testDir, ".rovodev", "prompts");
      const path = join(testDir, ".rovodev", "prompts.yml");
      const keep = [
        { name: "missing", content_file: join(promptsDir, "missing.md") },
        { name: "outside", content_file: join(testDir, "mine.md") },
      ];
      await writeFileContent(
        path,
        dump({
          prompts: [{ name: "review", content_file: join(promptsDir, "review.md") }, ...keep],
        }),
      );
      await writeFileContent(join(promptsDir, "review.md"), "body");

      const writes = [".rovodev/prompts.yml"];
      expect(await sweep({ toolTarget: "rovodev", global: false, dryRun: true })).toEqual(writes);
      expect(await sweep({ toolTarget: "rovodev", global: false })).toEqual(writes);
      expect(load(await readFileContent(path))).toEqual({ prompts: keep });
    });

    it("prunes a content_file that reaches prompts/ through a ../ detour", async () => {
      const path = join(testDir, ".rovodev", "prompts.yml");
      const keep = [{ name: "outside", content_file: "../mine.md" }];
      await writeFileContent(
        path,
        dump({
          prompts: [{ name: "review", content_file: "../.rovodev/prompts/review.md" }, ...keep],
        }),
      );
      await writeFileContent(join(testDir, ".rovodev", "prompts", "review.md"), "body");

      await sweep({ toolTarget: "rovodev", global: false });
      expect(load(await readFileContent(path))).toEqual({ prompts: keep });
    });

    it.each(["invalid: [", "prompts: {}\n", "# mine\nprompts: []\n"])(
      "leaves unrelated or malformed YAML unchanged: %s",
      async (content) => {
        const path = join(testDir, ".rovo", "prompts.yml");
        await writeFileContent(path, content);
        await writeFileContent(join(testDir, ".rovo", "prompts", "removed.md"), "body");
        expect(await sweep({ toolTarget: "rovo", global: true })).toEqual([]);
        expect(await readFileContent(path)).toBe(content);
      },
    );

    async function sweepWithPlan({ dryRun }: { dryRun: boolean }) {
      const logger = createMockLogger();
      const processor = new CommandsProcessor({
        outputRoot: testDir,
        toolTarget: "rovodev",
        dryRun,
        logger,
      });
      const plan = createOrphanSweepPlan({ logger });
      plan.forFeature("commands").defer({
        sweep: async () =>
          (await processor.removeOrphanAiFiles(
            await processor.loadToolFiles({ forDeletion: true }),
            [],
          )) > 0,
        reportWritten: () => processor.getSweepWrites(),
      });
      const hasDiff = await plan.run();
      return { hasDiff, refused: plan.getRefusedPathsByFeature().get("commands"), logger };
    }

    async function writeReviewPrompt(manifest: string) {
      const path = join(testDir, ".rovodev", "prompts.yml");
      const body = join(testDir, ".rovodev", "prompts", "review.md");
      await writeFileContent(path, manifest);
      await writeFileContent(body, "body");
      return { path, body };
    }

    const reviewManifest = dump({
      prompts: [{ name: "review", content_file: "prompts/review.md" }],
    });

    it.each(["prompts: [", "- a\n", "prompts: {}\n"])(
      "keeps the content files, and reports the run as pending, while the manifest is broken: %s",
      async (content) => {
        const { path, body } = await writeReviewPrompt(content);

        for (const dryRun of [false, true]) {
          const { hasDiff, refused, logger } = await sweepWithPlan({ dryRun });
          expect(hasDiff).toBe(true);
          expect(refused).toEqual([expect.stringContaining("prompts.yml")]);
          expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("not deleting 1 "));
          expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining("run the command again"),
          );
        }
        expect(await readFileContent(body)).toBe("body");

        // Once it is fixed, the entry goes together with the file.
        await writeFileContent(path, reviewManifest);
        expect((await sweepWithPlan({ dryRun: false })).refused).toBeUndefined();
        expect(await fileExists(body)).toBe(false);
        expect(load(await readFileContent(path))).toEqual({ prompts: [] });
        expect((await sweepWithPlan({ dryRun: true })).hasDiff).toBe(false);
      },
    );

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "keeps the content files while the manifest cannot be read or written",
      async () => {
        const { path, body } = await writeReviewPrompt(reviewManifest);

        for (const mode of [0o000, 0o444]) {
          await chmod(path, mode);
          for (const dryRun of [true, false]) {
            const { hasDiff, refused } = await sweepWithPlan({ dryRun });
            expect(hasDiff).toBe(true);
            expect(refused).toHaveLength(1);
          }
        }
        expect(await fileExists(body)).toBe(true);

        await chmod(path, 0o644);
        await sweepWithPlan({ dryRun: false });
        expect(await fileExists(body)).toBe(false);
        expect(load(await readFileContent(path))).toEqual({ prompts: [] });
      },
    );

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "deletes the content files under a read-only manifest that has no entry for them",
      async () => {
        const manifest = dump({ prompts: [{ name: "mine", content_file: "custom/mine.md" }] });
        const { path, body } = await writeReviewPrompt(manifest);
        await chmod(path, 0o444);

        const { refused, logger } = await sweepWithPlan({ dryRun: false });
        expect(refused).toBeUndefined();
        expect(logger.warn).not.toHaveBeenCalled();
        expect(await fileExists(body)).toBe(false);
        expect(await readFileContent(path)).toBe(manifest);
      },
    );

    it("deletes the content files when there is no manifest", async () => {
      const { path, body } = await writeReviewPrompt("");
      await rm(path);
      await sweepWithPlan({ dryRun: false });
      expect(await fileExists(body)).toBe(false);
      expect(await fileExists(path)).toBe(false);
    });
  });

  describe("constructor", () => {
    it("should create a valid RovodevCommand instance", () => {
      const command = new RovodevCommand({
        outputRoot: testDir,
        relativeDirPath: join(".rovodev", "prompts"),
        relativeFilePath: "review-pr.md",
        name: "review-pr",
        description: "Review a pull request",
        body: "Check the PR diff and provide feedback.",
      });

      expect(command).toBeInstanceOf(RovodevCommand);
      expect(command.getName()).toBe("review-pr");
      expect(command.getDescription()).toBe("Review a pull request");
      expect(command.getBody()).toBe("Check the PR diff and provide feedback.");
    });

    it("should write the body verbatim as file content (no frontmatter)", () => {
      const command = new RovodevCommand({
        outputRoot: testDir,
        relativeDirPath: join(".rovodev", "prompts"),
        relativeFilePath: "review-pr.md",
        name: "review-pr",
        description: "Review a pull request",
        body: "Check the PR diff and provide feedback.",
      });

      expect(command.getFileContent()).toBe("Check the PR diff and provide feedback.");
    });

    it("should throw when validate is true and name is empty", () => {
      expect(() => {
        new RovodevCommand({
          outputRoot: testDir,
          relativeDirPath: join(".rovodev", "prompts"),
          relativeFilePath: "review-pr.md",
          name: "",
          description: "Review a pull request",
          body: "Body",
          validate: true,
        });
      }).toThrow(/must not be empty/);
    });

    it("should skip validation when validate is false", () => {
      expect(() => {
        new RovodevCommand({
          outputRoot: testDir,
          relativeDirPath: join(".rovodev", "prompts"),
          relativeFilePath: "review-pr.md",
          name: "",
          description: "",
          body: "",
          validate: false,
        });
      }).not.toThrow();
    });
  });

  describe("getSettablePaths", () => {
    it("should return .rovodev/prompts as relativeDirPath", () => {
      const paths = RovodevCommand.getSettablePaths();
      expect(paths.relativeDirPath).toBe(join(".rovodev", "prompts"));
    });

    it("should return the same relativeDirPath in global mode (outputRoot switches to home)", () => {
      const paths = RovodevCommand.getSettablePaths({ global: true });
      expect(paths.relativeDirPath).toBe(join(".rovodev", "prompts"));
    });
  });

  describe("toRulesyncCommand", () => {
    it("should convert to RulesyncCommand correctly", () => {
      const command = new RovodevCommand({
        outputRoot: testDir,
        relativeDirPath: join(".rovodev", "prompts"),
        relativeFilePath: "review-pr.md",
        name: "review-pr",
        description: "Review a pull request",
        body: "Check the PR diff and provide feedback.",
      });

      const rulesyncCommand = command.toRulesyncCommand();

      expect(rulesyncCommand).toBeInstanceOf(RulesyncCommand);
      expect(rulesyncCommand.getRelativeFilePath()).toBe("review-pr.md");
      expect(rulesyncCommand.getFrontmatter()).toEqual({
        targets: ["*"],
        description: "Review a pull request",
      });
      expect(rulesyncCommand.getBody()).toBe("Check the PR diff and provide feedback.");
    });
  });

  describe("fromRulesyncCommand", () => {
    it("should create RovodevCommand from RulesyncCommand", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/commands",
        relativeFilePath: "review-pr.md",
        frontmatter: {
          targets: ["rovodev"],
          description: "Review a pull request",
        },
        body: "Check the PR diff and provide feedback.",
      });

      const command = RovodevCommand.fromRulesyncCommand({ rulesyncCommand });

      expect(command).toBeInstanceOf(RovodevCommand);
      expect(command.getRelativeDirPath()).toBe(join(".rovodev", "prompts"));
      expect(command.getRelativeFilePath()).toBe("review-pr.md");
      expect(command.getName()).toBe("review-pr");
      expect(command.getDescription()).toBe("Review a pull request");
      expect(command.getBody()).toBe("Check the PR diff and provide feedback.");
    });

    it("should use global path when global is true", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/commands",
        relativeFilePath: "review-pr.md",
        frontmatter: {
          targets: ["rovodev"],
          description: "Review a pull request",
        },
        body: "Body",
      });

      const command = RovodevCommand.fromRulesyncCommand({ rulesyncCommand, global: true });

      expect(command.getRelativeDirPath()).toBe(join(".rovodev", "prompts"));
    });

    it("should default description to an empty string when missing", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/commands",
        relativeFilePath: "no-desc.md",
        frontmatter: {
          targets: ["rovodev"],
        },
        body: "Body",
      });

      const command = RovodevCommand.fromRulesyncCommand({ rulesyncCommand });

      expect(command.getDescription()).toBe("");
    });
  });

  describe("isTargetedByRulesyncCommand", () => {
    it("should return true if targets includes *", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/commands",
        relativeFilePath: "test.md",
        frontmatter: { targets: ["*"], description: "Test" },
        body: "Body",
      });

      expect(RovodevCommand.isTargetedByRulesyncCommand(rulesyncCommand)).toBe(true);
    });

    it("should return true if targets includes rovodev", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/commands",
        relativeFilePath: "test.md",
        frontmatter: { targets: ["rovodev"], description: "Test" },
        body: "Body",
      });

      expect(RovodevCommand.isTargetedByRulesyncCommand(rulesyncCommand)).toBe(true);
    });

    it("should return false if targets does not include rovodev or *", () => {
      const rulesyncCommand = new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: ".rulesync/commands",
        relativeFilePath: "test.md",
        frontmatter: { targets: ["other-tool"] as any, description: "Test" },
        body: "Body",
      });

      expect(RovodevCommand.isTargetedByRulesyncCommand(rulesyncCommand)).toBe(false);
    });
  });

  describe("fromFile", () => {
    it("should load RovodevCommand from a content file with no manifest present", async () => {
      const relativeDirPath = join(".rovodev", "prompts");
      const relativeFilePath = "review-pr.md";
      const body = "Check the PR diff and provide feedback.";

      await ensureDir(join(testDir, relativeDirPath));
      await writeFileContent(join(testDir, relativeDirPath, relativeFilePath), body);

      const command = await RovodevCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath,
      });

      expect(command).toBeInstanceOf(RovodevCommand);
      expect(command.getName()).toBe("review-pr");
      expect(command.getDescription()).toBe("");
      expect(command.getBody()).toBe(body);
    });

    it("should recover the description from the sibling prompts.yml manifest", async () => {
      const relativeDirPath = join(".rovodev", "prompts");
      const relativeFilePath = "review-pr.md";
      const body = "Check the PR diff and provide feedback.";

      await ensureDir(join(testDir, relativeDirPath));
      await writeFileContent(join(testDir, relativeDirPath, relativeFilePath), body);
      await writeFileContent(
        join(testDir, ".rovodev", "prompts.yml"),
        dump({
          prompts: [
            {
              name: "review-pr",
              description: "Review a pull request",
              content_file: "prompts/review-pr.md",
            },
          ],
        }),
      );

      const command = await RovodevCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath,
      });

      expect(command.getDescription()).toBe("Review a pull request");
    });

    it("should load RovodevCommand from a global content file", async () => {
      const relativeDirPath = join(".rovodev", "prompts");
      const relativeFilePath = "global-prompt.md";
      const body = "Global body";

      await ensureDir(join(testDir, relativeDirPath));
      await writeFileContent(join(testDir, relativeDirPath, relativeFilePath), body);

      const command = await RovodevCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath,
        global: true,
      });

      expect(command).toBeInstanceOf(RovodevCommand);
      expect(command.getRelativeDirPath()).toBe(join(".rovodev", "prompts"));
      expect(command.getBody()).toBe(body);
    });

    it("should tolerate an unparsable prompts.yml manifest", async () => {
      const relativeDirPath = join(".rovodev", "prompts");
      const relativeFilePath = "review-pr.md";
      const body = "Body";

      await ensureDir(join(testDir, relativeDirPath));
      await writeFileContent(join(testDir, relativeDirPath, relativeFilePath), body);
      await writeFileContent(join(testDir, ".rovodev", "prompts.yml"), "not: [valid: yaml");

      const command = await RovodevCommand.fromFile({
        outputRoot: testDir,
        relativeFilePath,
      });

      expect(command.getDescription()).toBe("");
    });
  });

  describe("forDeletion", () => {
    it("should create a minimal RovodevCommand for deletion", () => {
      const command = RovodevCommand.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".rovodev", "prompts"),
        relativeFilePath: "review-pr.md",
      });

      expect(command).toBeInstanceOf(RovodevCommand);
      expect(command.getRelativeDirPath()).toBe(join(".rovodev", "prompts"));
      expect(command.getRelativeFilePath()).toBe("review-pr.md");
      expect(command.getBody()).toBe("");
      expect(command.isDeletable()).toBe(true);
    });
  });

  describe("getAuxiliaryFiles", () => {
    it("should return an empty array when there are no RovodevCommand instances", async () => {
      const auxiliaryFiles = await RovodevCommand.getAuxiliaryFiles({
        toolCommands: [],
        outputRoot: testDir,
      });

      expect(auxiliaryFiles).toEqual([]);
    });

    it("should build a prompts.yml manifest entry per command, sorted by name", async () => {
      const first = new RovodevCommand({
        outputRoot: testDir,
        relativeDirPath: join(".rovodev", "prompts"),
        relativeFilePath: "zebra.md",
        name: "zebra",
        description: "Zebra prompt",
        body: "Zebra body",
      });
      const second = new RovodevCommand({
        outputRoot: testDir,
        relativeDirPath: join(".rovodev", "prompts"),
        relativeFilePath: "alpha.md",
        name: "alpha",
        description: "Alpha prompt",
        body: "Alpha body",
      });

      const auxiliaryFiles = await RovodevCommand.getAuxiliaryFiles({
        toolCommands: [first, second],
        outputRoot: testDir,
      });

      expect(auxiliaryFiles).toHaveLength(1);
      const manifest = auxiliaryFiles[0];
      expect(manifest).toBeDefined();
      expect(manifest?.getRelativeDirPath()).toBe(".rovodev");
      expect(manifest?.getRelativeFilePath()).toBe("prompts.yml");
      expect(manifest?.isDeletable()).toBe(false);

      const parsed = load(manifest?.getFileContent() ?? "");
      expect(parsed).toEqual({
        prompts: [
          { name: "alpha", description: "Alpha prompt", content_file: "prompts/alpha.md" },
          { name: "zebra", description: "Zebra prompt", content_file: "prompts/zebra.md" },
        ],
      });
    });

    it("should ignore non-RovodevCommand tool commands", async () => {
      const other = { relativeFilePath: "not-a-rovodev-command" } as unknown as ToolCommand;

      const auxiliaryFiles = await RovodevCommand.getAuxiliaryFiles({
        toolCommands: [other],
        outputRoot: testDir,
      });

      expect(auxiliaryFiles).toEqual([]);
    });

    it("should replace stale prompts/ entries with a warning while preserving other keys and external entries", async () => {
      const logger = createMockLogger();
      await ensureDir(join(testDir, ".rovodev"));
      await writeFileContent(
        join(testDir, ".rovodev", "prompts.yml"),
        dump({
          some_other_setting: true,
          prompts: [
            { name: "stale", description: "Stale prompt", content_file: "prompts/stale.md" },
            { name: "ext", description: "External", content_file: "custom/ext.md" },
            { name: "parent", description: "Parent", content_file: "prompts/../other.md" },
            { name: "inline", description: "No file" },
            { name: "review-pr", description: "Hand", content_file: "custom/review-pr.md" },
            { name: "dot-stale", description: "Dot", content_file: "./prompts/dot-stale.md" },
          ],
        }),
      );

      const command = new RovodevCommand({
        outputRoot: testDir,
        relativeDirPath: join(".rovodev", "prompts"),
        relativeFilePath: "review-pr.md",
        name: "review-pr",
        description: "Review a pull request",
        body: "Body",
      });

      const auxiliaryFiles = await RovodevCommand.getAuxiliaryFiles({
        toolCommands: [command],
        outputRoot: testDir,
        logger,
      });

      const parsed = load(auxiliaryFiles[0]?.getFileContent() ?? "");
      expect(isRecord(parsed) && parsed.some_other_setting).toBe(true);
      expect(parsed).toEqual({
        some_other_setting: true,
        prompts: [
          {
            name: "review-pr",
            description: "Review a pull request",
            content_file: "prompts/review-pr.md",
          },
          { name: "ext", description: "External", content_file: "custom/ext.md" },
          { name: "parent", description: "Parent", content_file: "prompts/../other.md" },
          { name: "inline", description: "No file" },
        ],
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"review-pr"'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"stale"'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"dot-stale"'));
    });

    // The refused write is what makes `--check` report the file.
    function expectRefusedManifest(
      auxiliaryFiles: Awaited<ReturnType<typeof RovodevCommand.getAuxiliaryFiles>>,
    ) {
      expect(auxiliaryFiles).toHaveLength(1);
      expect(auxiliaryFiles[0]?.getRelativeFilePath()).toBe("prompts.yml");
      expect(
        auxiliaryFiles[0]?.describeWriteRefusal({ existingContent: "", generatedContent: "" }),
      ).toContain("not indexed");
    }

    async function reconcile(prompts: unknown[]) {
      const logger = createMockLogger();
      await writeFileContent(join(testDir, ".rovodev", "prompts.yml"), dump({ prompts }));
      const auxiliaryFiles = await RovodevCommand.getAuxiliaryFiles({
        toolCommands: [
          new RovodevCommand({
            outputRoot: testDir,
            relativeDirPath: join(".rovodev", "prompts"),
            relativeFilePath: "review-pr.md",
            name: "review-pr",
            description: "Review a pull request",
            body: "Body",
          }),
        ],
        outputRoot: testDir,
        logger,
      });
      const manifest = load(auxiliaryFiles[0]?.getFileContent() ?? "");
      return {
        prompts: isRecord(manifest) ? manifest.prompts : undefined,
        warnings: vi.mocked(logger.warn).mock.calls.map(([message]) => message),
      };
    }

    const generatedEntry = {
      name: "review-pr",
      description: "Review a pull request",
      content_file: "prompts/review-pr.md",
    };

    it("should replace an entry silently only when its name and content_file are both generated", async () => {
      const own = await reconcile([generatedEntry]);
      const renamed = await reconcile([{ ...generatedEntry, name: "My review" }]);
      const otherFile = await reconcile([{ ...generatedEntry, content_file: "prompts/mine.md" }]);

      expect(own).toEqual({ prompts: [generatedEntry], warnings: [] });
      expect(renamed.prompts).toEqual([generatedEntry]);
      expect(renamed.warnings).toEqual([expect.stringContaining('content_file: "My review"')]);
      expect(otherFile.prompts).toEqual([generatedEntry]);
      expect(otherFile.warnings).toEqual([expect.stringContaining('content_file: "review-pr"')]);
    });

    it("should recognize a content_file under prompts/ that is spelled another way", async () => {
      const promptsDir = join(testDir, ".rovodev", "prompts");
      await ensureDir(promptsDir);
      // Stands for `Prompts/` on a case-insensitive file system.
      await symlink(promptsDir, join(testDir, ".rovodev", "Alias"), "junction");
      await writeFileContent(join(promptsDir, "live.md"), "Mine");
      const external = [
        { name: "outside", content_file: join(testDir, "mine.md") },
        // No generated command has these files, but they are there.
        { name: "live", content_file: join(promptsDir, "live.md") },
        { name: "live-alias", content_file: "Alias/live.md" },
        { name: "elsewhere", content_file: "Other/mine.md" },
      ];

      const { prompts, warnings } = await reconcile([
        { name: "absolute", content_file: join(promptsDir, "gone.md") },
        { name: "alias", content_file: "Alias/gone.md" },
        { ...generatedEntry, content_file: join(promptsDir, "review-pr.md") },
        ...external,
      ]);

      expect(prompts).toEqual([generatedEntry, ...external]);
      expect(warnings).toEqual([expect.stringContaining('"absolute", "alias"')]);
    });

    it("should recognize a content_file that reaches prompts/ through a ../ detour", async () => {
      await writeFileContent(join(testDir, ".rovodev", "prompts", "live.md"), "Mine");
      // No generated command has this file, but it is there: kept as authored.
      const live = { name: "live", content_file: "../.rovodev/prompts/live.md" };

      const { prompts, warnings } = await reconcile([
        { ...generatedEntry, content_file: "../.rovodev/prompts/review-pr.md" },
        { name: "gone", content_file: "../.rovodev/prompts/gone.md" },
        live,
      ]);

      expect(prompts).toEqual([generatedEntry, live]);
      expect(warnings).toEqual([expect.stringContaining('"gone"')]);
    });

    it("should leave an unparseable manifest unchanged and warn without leaking its content", async () => {
      const logger = createMockLogger();
      await ensureDir(join(testDir, ".rovodev"));
      await writeFileContent(join(testDir, ".rovodev", "prompts.yml"), "secret: tok\nnot: [valid");

      const command = new RovodevCommand({
        outputRoot: testDir,
        relativeDirPath: join(".rovodev", "prompts"),
        relativeFilePath: "review-pr.md",
        name: "review-pr",
        description: "Review a pull request",
        body: "Body",
      });

      const auxiliaryFiles = await RovodevCommand.getAuxiliaryFiles({
        toolCommands: [command],
        outputRoot: testDir,
        logger,
      });

      expectRefusedManifest(auxiliaryFiles);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("cannot be parsed"));
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("tok"));
    });

    it("should leave a non-mapping or non-list-prompts manifest unchanged and warn", async () => {
      await ensureDir(join(testDir, ".rovodev"));
      const command = new RovodevCommand({
        outputRoot: testDir,
        relativeDirPath: join(".rovodev", "prompts"),
        relativeFilePath: "review-pr.md",
        name: "review-pr",
        description: "Review a pull request",
        body: "Body",
      });

      for (const content of ["- name: list-entry\n", "prompts: invalid\n"]) {
        const logger = createMockLogger();
        await writeFileContent(join(testDir, ".rovodev", "prompts.yml"), content);
        const auxiliaryFiles = await RovodevCommand.getAuxiliaryFiles({
          toolCommands: [command],
          outputRoot: testDir,
          logger,
        });
        expectRefusedManifest(auxiliaryFiles);
        expect(logger.warn).toHaveBeenCalledTimes(1);
      }
    });

    it("should skip manifest work and warnings when forDeletion is true", async () => {
      const logger = createMockLogger();
      await ensureDir(join(testDir, ".rovodev"));
      await writeFileContent(join(testDir, ".rovodev", "prompts.yml"), "not: [valid: yaml");

      const command = new RovodevCommand({
        outputRoot: testDir,
        relativeDirPath: join(".rovodev", "prompts"),
        relativeFilePath: "review-pr.md",
        name: "review-pr",
        description: "Review a pull request",
        body: "Body",
      });

      const auxiliaryFiles = await RovodevCommand.getAuxiliaryFiles({
        toolCommands: [command],
        outputRoot: testDir,
        forDeletion: true,
        logger,
      });

      expect(auxiliaryFiles).toEqual([]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should treat an empty or comment-only manifest as empty without warning", async () => {
      const logger = createMockLogger();
      await ensureDir(join(testDir, ".rovodev"));
      await writeFileContent(join(testDir, ".rovodev", "prompts.yml"), "# just a comment\n");

      const command = new RovodevCommand({
        outputRoot: testDir,
        relativeDirPath: join(".rovodev", "prompts"),
        relativeFilePath: "review-pr.md",
        name: "review-pr",
        description: "Review a pull request",
        body: "Body",
      });

      const auxiliaryFiles = await RovodevCommand.getAuxiliaryFiles({
        toolCommands: [command],
        outputRoot: testDir,
        logger,
      });

      expect(load(auxiliaryFiles[0]?.getFileContent() ?? "")).toEqual({
        prompts: [
          {
            name: "review-pr",
            description: "Review a pull request",
            content_file: "prompts/review-pr.md",
          },
        ],
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });
});
