import { chmod, link, mkdir, readdir, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../constants/rulesync-paths.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import {
  displayPath,
  isPathAbsent,
  readFileContentOrNull,
  removeFileWithoutFollowingSymlinks,
  tryRemoveFile,
  writeFileContent,
} from "../utils/file.js";
import { recordPreviewWrite, withPreviewWriteOverlay } from "../utils/preview-write-overlay.js";
import { AiFile } from "./ai-file.js";
import {
  ClaimedIdentities,
  FeatureProcessor,
  formatCuratedCaseCollisionWarning,
  groupSpellingsByCaseFoldedIdentity,
  mergeByCaseInsensitiveIdentity,
  mergeByIdentity,
  pickLastRootWithFile,
  resetRootShadowingWarnings,
} from "./feature-processor.js";
import { RulesyncFile } from "./rulesync-file.js";
import { ToolFile } from "./tool-file.js";

vi.mock("../utils/file.js", async () => {
  const actual = await vi.importActual<typeof import("../utils/file.js")>("../utils/file.js");
  return {
    ...actual,
    getHomeDirectory: vi.fn().mockReturnValue("/home/test-user"),
    // Most cases below sweep made-up paths and mock the removal itself.
    isPathAbsent: vi.fn().mockResolvedValue(false),
    readFileContentOrNull: vi.fn().mockResolvedValue(null),
    removeFileWithoutFollowingSymlinks: vi.fn(),
    tryRemoveFile: vi.fn(),
    writeFileContent: vi.fn(),
  };
});

/**
 * Minimal `AiFile` stand-in. `shouldSkipCreationWhenPayloadEmpty` deliberately
 * delegates to the real `AiFile.prototype` implementation (which keys off the
 * relative path), so these tests exercise the production predicate rather than a
 * hand-written stub.
 */
function createMockFile(
  filePath: string,
  {
    fileContent = "content",
    outputRoot = "/",
    removeWhenEmpty = false,
    removalRefusal,
    writeRefusal,
    leftEmptyRemovable = true,
  }: {
    fileContent?: string;
    outputRoot?: string;
    removeWhenEmpty?: boolean;
    removalRefusal?: string;
    writeRefusal?: string;
    /** False stands for a global-scope file. */
    leftEmptyRemovable?: boolean;
  } = {},
): AiFile {
  const file = {
    getFilePath: () => filePath,
    getOutputRoot: () => outputRoot,
    getFileContent: () => fileContent,
    getRelativePathFromCwd: () => filePath,
    // Declared on the AiFile base class; defaults to false for non-merging files.
    shouldMergeExistingFileContent: () => false,
    composeWrittenContent: (params: Parameters<AiFile["composeWrittenContent"]>[0]) =>
      AiFile.prototype.composeWrittenContent.call(file, params),
    describeWriteRefusal: (_params: Parameters<AiFile["describeWriteRefusal"]>[0]) => writeRefusal,
    describeRefusedWriteSubject: (shownPath: string) =>
      AiFile.prototype.describeRefusedWriteSubject.call(file, shownPath),
    hasRefusedWriteSubject: (existingContent: string | null) =>
      AiFile.prototype.hasRefusedWriteSubject.call(file, existingContent),
    describeWriteWarning: (_params: Parameters<AiFile["describeWriteWarning"]>[0]) => undefined,
    keepsContentOnRemoval: () => false,
    shouldSkipCreationWhenPayloadEmpty: () =>
      AiFile.prototype.shouldSkipCreationWhenPayloadEmpty.call(file),
    shouldRemoveWhenPayloadEmpty: () => removeWhenEmpty,
    describeRemovalRefusal: () => removalRefusal,
    shouldRemoveWhenLeftEmpty: () =>
      leftEmptyRemovable && AiFile.prototype.shouldSkipCreationWhenPayloadEmpty.call(file),
  } as AiFile;
  return file;
}

class TestProcessor extends FeatureProcessor {
  protected isGlobalScope(): boolean {
    return false;
  }

  loadRulesyncFiles(): Promise<RulesyncFile[]> {
    return Promise.resolve([]);
  }

  loadToolFiles(): Promise<ToolFile[]> {
    return Promise.resolve([]);
  }

  convertRulesyncFilesToToolFiles(): Promise<ToolFile[]> {
    return Promise.resolve([]);
  }

  convertToolFilesToRulesyncFiles(): Promise<RulesyncFile[]> {
    return Promise.resolve([]);
  }
}

/** A processor for global scope, whose sweep may follow in-root links. */
class GlobalTestProcessor extends TestProcessor {
  protected override sweepsThroughInRootLinks(): boolean {
    return true;
  }
}

describe("FeatureProcessor", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.clearAllMocks();
  });

  describe("removeOrphanAiFiles", () => {
    it("should remove files that exist in existing but not in generated", async () => {
      const logger = createMockLogger();
      const processor = new TestProcessor({ logger, outputRoot: testDir });

      const existingFiles = [
        createMockFile("/path/to/orphan1.md"),
        createMockFile("/path/to/orphan2.md"),
        createMockFile("/path/to/kept.md"),
      ];

      const generatedFiles = [createMockFile("/path/to/kept.md")];

      const count = await processor.removeOrphanAiFiles(existingFiles, generatedFiles);

      expect(count).toBe(2);
      expect(tryRemoveFile).toHaveBeenCalledTimes(2);
      expect(tryRemoveFile).toHaveBeenCalledWith("/path/to/orphan1.md");
      expect(tryRemoveFile).toHaveBeenCalledWith("/path/to/orphan2.md");
      // A real `--delete` run has to say what it deleted: a file swept from a
      // directory rulesync shares with another vendor would otherwise disappear
      // without a trace.
      expect(logger.info).toHaveBeenCalledWith("Deleted: /path/to/orphan1.md");
      expect(logger.info).toHaveBeenCalledWith("Deleted: /path/to/orphan2.md");
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining("kept.md"));
    });

    it("should warn instead of claiming a file it could not delete", async () => {
      const logger = createMockLogger();
      const processor = new TestProcessor({ logger, outputRoot: testDir });
      vi.mocked(tryRemoveFile).mockResolvedValueOnce(
        Object.assign(new Error("EACCES: permission denied, unlink '/path/to/locked.md'"), {
          code: "EACCES",
        }),
      );

      const count = await processor.removeOrphanAiFiles(
        [createMockFile("/path/to/locked.md"), createMockFile("/path/to/orphan.md")],
        [],
      );

      // Only the file that is really gone is counted, logged and recorded, and
      // the processor says that one is still owed.
      expect(count).toBe(1);
      expect(processor.hasFailedRemoval()).toBe(true);
      expect(processor.getRemovedPaths()).toEqual([{ path: "/path/to/orphan.md", kind: "file" }]);
      expect(logger.info).toHaveBeenCalledWith("Deleted: /path/to/orphan.md");
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining("locked.md"));
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        `Could not delete file "/path/to/locked.md": Error: EACCES: permission denied, unlink '/path/to/locked.md'`,
      );
    });

    it("should report the same removed paths on a dry run as on a real run", async () => {
      const existingFiles = [
        createMockFile("/path/to/orphan.md"),
        createMockFile("/path/to/kept.md"),
      ];
      const generatedFiles = [createMockFile("/path/to/kept.md")];

      const dryRunProcessor = new TestProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        dryRun: true,
      });
      await dryRunProcessor.removeOrphanAiFiles(existingFiles, generatedFiles);

      const realProcessor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });
      await realProcessor.removeOrphanAiFiles(existingFiles, generatedFiles);

      const expected = [{ path: "/path/to/orphan.md", kind: "file" }];
      expect(dryRunProcessor.getRemovedPaths()).toEqual(expected);
      expect(realProcessor.getRemovedPaths()).toEqual(expected);
      expect(tryRemoveFile).toHaveBeenCalledExactlyOnceWith("/path/to/orphan.md");
    });

    it.skipIf(process.platform === "win32").each([{ dryRun: true }, { dryRun: false }])(
      "should not report a file that does not exist as removed (dryRun: $dryRun)",
      async ({ dryRun }) => {
        const actual = await vi.importActual<typeof import("../utils/file.js")>("../utils/file.js");
        const missing = join(testDir, "missing.md");
        const brokenLink = join(testDir, "broken-link.md");
        await symlink(join(testDir, "moved-away.md"), brokenLink);
        vi.mocked(isPathAbsent)
          .mockImplementationOnce(actual.isPathAbsent)
          .mockImplementationOnce(actual.isPathAbsent);
        const logger = createMockLogger();
        const processor = new TestProcessor({ logger, outputRoot: testDir, dryRun });

        const count = await processor.removeOrphanAiFiles(
          [
            createMockFile(missing, { outputRoot: testDir }),
            createMockFile(brokenLink, { outputRoot: testDir }),
          ],
          [],
        );

        // The broken link is still an entry on disk, so it is swept.
        expect(count).toBe(1);
        expect(processor.getRemovedPaths()).toEqual([{ path: brokenLink, kind: "file" }]);
        expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining("missing.md"));
        expect(tryRemoveFile).not.toHaveBeenCalledWith(missing);
      },
    );

    it("should preview a path two processors sweep once", async () => {
      const logger = createMockLogger();
      const sweep = () =>
        new TestProcessor({ logger, outputRoot: testDir, dryRun: true }).removeOrphanAiFiles(
          [createMockFile("/path/to/shared.json")],
          [],
        );

      const counts = await withPreviewWriteOverlay(async () => [await sweep(), await sweep()]);

      expect(counts).toEqual([1, 0]);
      expect(logger.info).toHaveBeenCalledExactlyOnceWith(
        "[DRY RUN] Would delete: /path/to/shared.json",
      );
    });

    it("should strip control characters from the deletion log", async () => {
      const logger = createMockLogger();
      const processor = new TestProcessor({ logger, outputRoot: testDir });

      // The path is an on-disk name rulesync did not choose, so a name carrying
      // `\x1b[2K\r` must not be able to rewrite the line and hide the deletion.
      const existingFiles = [createMockFile("/path/to/\u001b[2K\r-innocent.md")];

      const count = await processor.removeOrphanAiFiles(existingFiles, []);

      expect(count).toBe(1);
      expect(logger.info).toHaveBeenCalledWith("Deleted: /path/to/[2K-innocent.md");
    });

    it("should not remove any files when all existing files are in generated", async () => {
      const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

      const existingFiles = [
        createMockFile("/path/to/file1.md"),
        createMockFile("/path/to/file2.md"),
      ];

      const generatedFiles = [
        createMockFile("/path/to/file1.md"),
        createMockFile("/path/to/file2.md"),
      ];

      const count = await processor.removeOrphanAiFiles(existingFiles, generatedFiles);

      expect(count).toBe(0);
      expect(tryRemoveFile).not.toHaveBeenCalled();
    });

    it("should not treat a case-only rename as an orphan", async () => {
      const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

      // On a case-insensitive filesystem, renaming `my-skill.md` to
      // `My-Skill.md` writes the generated file over the existing one, so the
      // existing path here is not actually a leftover from the old spelling.
      const existingFiles = [createMockFile("/path/to/my-skill.md")];
      const generatedFiles = [createMockFile("/path/to/My-Skill.md")];

      const count = await processor.removeOrphanAiFiles(existingFiles, generatedFiles);

      expect(count).toBe(0);
      expect(tryRemoveFile).not.toHaveBeenCalled();
    });

    it.for([false, true])(
      "should keep but warn about a separate file whose name differs only in case (dryRun: %s)",
      async (dryRun, { skip }) => {
        const stale = join(testDir, "reviewer.toml");
        const generated = join(testDir, "Reviewer.toml");
        await writeFile(stale, "id = 'reviewer'\n");
        // Only a case-sensitive filesystem keeps the two names apart.
        await writeFile(generated, "id = 'Reviewer'\n");
        if ((await readdir(testDir)).length !== 2) {
          skip();
        }
        const logger = createMockLogger();
        const processor = new TestProcessor({ logger, outputRoot: testDir, dryRun });

        const count = await processor.removeOrphanAiFiles(
          [
            createMockFile(generated, { outputRoot: testDir }),
            createMockFile(stale, { outputRoot: testDir }),
          ],
          [createMockFile(generated, { outputRoot: testDir })],
        );

        // Never deleted: on a case-insensitive filesystem it would be the file
        // just written.
        expect(count).toBe(0);
        expect(tryRemoveFile).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
          `Kept ${JSON.stringify(stale)}: its name differs only in case or Unicode normalization from ${JSON.stringify(generated)}, which this run generates, so it is not deleted as an orphan. On this file system the two are separate files; remove the old one by hand if it is a stale copy.`,
        );
      },
    );

    it("should not warn when both spellings name one file", async () => {
      const onDisk = join(testDir, "reviewer.toml");
      const otherSpelling = join(testDir, "Reviewer.toml");
      await writeFile(onDisk, "id = 'reviewer'\n");
      // A second name for the same inode stands for what a case-insensitive
      // filesystem does with the two spellings.
      await link(onDisk, otherSpelling).catch(() => undefined);
      const logger = createMockLogger();
      const processor = new TestProcessor({ logger, outputRoot: testDir });

      const count = await processor.removeOrphanAiFiles(
        [createMockFile(onDisk, { outputRoot: testDir })],
        [createMockFile(otherSpelling, { outputRoot: testDir })],
      );

      expect(count).toBe(0);
      expect(tryRemoveFile).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should remove all files when generated is empty", async () => {
      const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

      const existingFiles = [
        createMockFile("/path/to/file1.md"),
        createMockFile("/path/to/file2.md"),
      ];

      const generatedFiles: AiFile[] = [];

      const count = await processor.removeOrphanAiFiles(existingFiles, generatedFiles);

      expect(count).toBe(2);
      expect(tryRemoveFile).toHaveBeenCalledTimes(2);
      expect(tryRemoveFile).toHaveBeenCalledWith("/path/to/file1.md");
      expect(tryRemoveFile).toHaveBeenCalledWith("/path/to/file2.md");
    });

    it("should return count without removing files in dry-run mode", async () => {
      const logger = createMockLogger();
      const processor = new TestProcessor({
        logger,
        outputRoot: testDir,
        dryRun: true,
      });

      const existingFiles = [
        createMockFile("/path/to/orphan1.md"),
        createMockFile("/path/to/orphan2.md"),
        createMockFile("/path/to/kept.md"),
      ];

      const generatedFiles = [createMockFile("/path/to/kept.md")];

      const count = await processor.removeOrphanAiFiles(existingFiles, generatedFiles);

      expect(count).toBe(2);
      expect(tryRemoveFile).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith("[DRY RUN] Would delete: /path/to/orphan1.md");
      expect(logger.info).toHaveBeenCalledWith("[DRY RUN] Would delete: /path/to/orphan2.md");
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining("kept.md"));
    });

    it.skipIf(process.platform === "win32")(
      "should refuse to delete through a linked directory that leads out of the output root",
      async () => {
        const logger = createMockLogger();
        const root = join(testDir, "root");
        const outside = join(testDir, "outside");
        await mkdir(root, { recursive: true });
        await mkdir(outside, { recursive: true });
        // A checked-out repository can link a whole output directory elsewhere;
        // the files listed through it belong to that directory, not the project.
        await symlink(outside, join(root, ".tool"));
        const processor = new TestProcessor({ logger, outputRoot: root });

        const linkedPath = join(root, ".tool", "notes.md");
        const orphanPath = join(root, "orphan.md");
        const count = await processor.removeOrphanAiFiles(
          [
            createMockFile(linkedPath, { outputRoot: root }),
            createMockFile(orphanPath, { outputRoot: root }),
          ],
          [],
        );

        expect(count).toBe(1);
        expect(tryRemoveFile).toHaveBeenCalledExactlyOnceWith(orphanPath);
        expect(processor.getRemovedPaths()).toEqual([{ path: orphanPath, kind: "file" }]);
        expect(logger.warn).toHaveBeenCalledWith(
          `Refusing to delete files in ${JSON.stringify(join(root, ".tool"))}: it resolves ` +
            `outside ${JSON.stringify(root)} through a symbolic link`,
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should warn once per linked directory that leads out of the output root",
      async () => {
        const logger = createMockLogger();
        const root = join(testDir, "root");
        const outside = join(testDir, "outside");
        await mkdir(root, { recursive: true });
        await mkdir(join(outside, "nested"), { recursive: true });
        await symlink(outside, join(root, ".tool"));
        const processor = new TestProcessor({ logger, outputRoot: root });

        const count = await processor.removeOrphanAiFiles(
          [
            createMockFile(join(root, ".tool", "a.md"), { outputRoot: root }),
            createMockFile(join(root, ".tool", "b.md"), { outputRoot: root }),
            createMockFile(join(root, ".tool", "c.md"), { outputRoot: root }),
            createMockFile(join(root, ".tool", "nested", "d.md"), { outputRoot: root }),
          ],
          [],
        );

        // One line per directory, not per file, so a large linked directory
        // does not flood every `--check`.
        expect(count).toBe(0);
        expect(tryRemoveFile).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledTimes(2);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`files in ${JSON.stringify(join(root, ".tool"))}:`),
        );
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`files in ${JSON.stringify(join(root, ".tool", "nested"))}:`),
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should refuse a linked directory out of the output root before the dry-run report",
      async () => {
        const logger = createMockLogger();
        const root = join(testDir, "root");
        const outside = join(testDir, "outside");
        await mkdir(root, { recursive: true });
        await mkdir(outside, { recursive: true });
        await symlink(outside, join(root, ".tool"));
        const processor = new TestProcessor({ logger, outputRoot: root, dryRun: true });

        const count = await processor.removeOrphanAiFiles(
          [createMockFile(join(root, ".tool", "notes.md"), { outputRoot: root })],
          [],
        );

        // `--check` must not report a deletion a real run would refuse.
        expect(count).toBe(0);
        expect(processor.getRemovedPaths()).toEqual([]);
        expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining("[DRY RUN]"));
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("through a symbolic link"),
        );
      },
    );

    it.skipIf(process.platform === "win32").each([{ dryRun: true }, { dryRun: false }])(
      "should not warn about a linked directory when the listed orphan path does not exist (dryRun: $dryRun)",
      async ({ dryRun }) => {
        const actual = await vi.importActual<typeof import("../utils/file.js")>("../utils/file.js");
        const logger = createMockLogger();
        const root = join(testDir, "root");
        const outside = join(testDir, "outside");
        await mkdir(root, { recursive: true });
        await mkdir(outside, { recursive: true });
        await writeFile(join(outside, "user-notes.txt"), "keep me");
        await symlink(outside, join(root, ".tool"));
        vi.mocked(isPathAbsent).mockImplementation(actual.isPathAbsent);
        try {
          const processor = new TestProcessor({ logger, outputRoot: root, dryRun });

          const count = await processor.removeOrphanAiFiles(
            [createMockFile(join(root, ".tool", "mcp.json"), { outputRoot: root })],
            [],
          );

          expect(count).toBe(0);
          expect(tryRemoveFile).not.toHaveBeenCalled();
          expect(logger.warn).not.toHaveBeenCalled();
          expect(logger.info).not.toHaveBeenCalled();
        } finally {
          vi.mocked(isPathAbsent).mockResolvedValue(false);
        }
      },
    );

    it.skipIf(process.platform === "win32")(
      "should still refuse when at least one listed orphan exists in the linked directory",
      async () => {
        const actual = await vi.importActual<typeof import("../utils/file.js")>("../utils/file.js");
        const logger = createMockLogger();
        const root = join(testDir, "root");
        const outside = join(testDir, "outside");
        await mkdir(root, { recursive: true });
        await mkdir(outside, { recursive: true });
        await writeFile(join(outside, "existing.json"), "{}");
        await symlink(outside, join(root, ".tool"));
        vi.mocked(isPathAbsent).mockImplementation(actual.isPathAbsent);
        try {
          const processor = new TestProcessor({ logger, outputRoot: root });

          const count = await processor.removeOrphanAiFiles(
            [
              createMockFile(join(root, ".tool", "absent.json"), { outputRoot: root }),
              createMockFile(join(root, ".tool", "existing.json"), { outputRoot: root }),
            ],
            [],
          );

          expect(count).toBe(0);
          expect(tryRemoveFile).not.toHaveBeenCalled();
          expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
            `Refusing to delete files in ${JSON.stringify(join(root, ".tool"))}: it resolves ` +
              `outside ${JSON.stringify(root)} through a symbolic link`,
          );
        } finally {
          vi.mocked(isPathAbsent).mockResolvedValue(false);
        }
      },
    );

    it.skipIf(process.platform === "win32")(
      "should still delete an orphan that is itself a link out of the output root",
      async () => {
        const logger = createMockLogger();
        const root = join(testDir, "root");
        const outside = join(testDir, "outside.md");
        await mkdir(join(root, ".tool"), { recursive: true });
        await writeFile(outside, "outside");
        // Removing the link unlinks it where it is spelled; its target is untouched.
        const linkPath = join(root, ".tool", "linked.md");
        await symlink(outside, linkPath);
        const processor = new TestProcessor({ logger, outputRoot: root });

        const count = await processor.removeOrphanAiFiles(
          [createMockFile(linkPath, { outputRoot: root })],
          [],
        );

        expect(count).toBe(1);
        expect(tryRemoveFile).toHaveBeenCalledExactlyOnceWith(linkPath);
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );

    it.skipIf(process.platform === "win32")(
      "should refuse to delete through a linked directory in project scope, even inside the root",
      async () => {
        const logger = createMockLogger();
        const root = join(testDir, "root");
        await mkdir(join(root, ".claude"), { recursive: true });
        await mkdir(join(root, "notes"), { recursive: true });
        await writeFile(join(root, "notes", "mine.md"), "operator notes");
        // A cloned repository can commit `.claude/rules -> ..`: every untracked
        // `*.md` in the project would then read as an orphan.
        await symlink("..", join(root, ".claude", "rules"));
        const processor = new TestProcessor({ logger, outputRoot: root });

        const linkedDir = join(root, ".claude", "rules", "notes");
        const count = await processor.removeOrphanAiFiles(
          [createMockFile(join(linkedDir, "mine.md"), { outputRoot: root })],
          [],
        );

        expect(count).toBe(0);
        expect(tryRemoveFile).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
          `Refusing to delete files in ${JSON.stringify(linkedDir)}: it is reached ` +
            `through a symbolic link`,
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should refuse to delete through a link into .git even in global scope",
      async () => {
        const logger = createMockLogger();
        const root = join(testDir, "root");
        await mkdir(join(root, ".git", "hooks"), { recursive: true });
        await mkdir(join(root, ".tool"), { recursive: true });
        await symlink(join(root, ".git", "hooks"), join(root, ".tool", "commands"));
        const processor = new GlobalTestProcessor({ logger, outputRoot: root });

        const linkedDir = join(root, ".tool", "commands");
        const count = await processor.removeOrphanAiFiles(
          [createMockFile(join(linkedDir, "pre-commit.md"), { outputRoot: root })],
          [],
        );

        expect(count).toBe(0);
        expect(tryRemoveFile).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
          `Refusing to delete files in ${JSON.stringify(linkedDir)}: it resolves into ` +
            `version-control metadata through a symbolic link`,
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should delete through a linked directory that stays inside the output root in global scope",
      async () => {
        const logger = createMockLogger();
        const root = join(testDir, "root");
        await mkdir(join(root, "dotfiles", ".tool"), { recursive: true });
        await symlink(join(root, "dotfiles", ".tool"), join(root, ".tool"));
        const processor = new GlobalTestProcessor({ logger, outputRoot: root });

        const linkedPath = join(root, ".tool", "orphan.md");
        const count = await processor.removeOrphanAiFiles(
          [createMockFile(linkedPath, { outputRoot: root })],
          [],
        );

        expect(count).toBe(1);
        expect(tryRemoveFile).toHaveBeenCalledExactlyOnceWith(linkedPath);
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );

    describe("an orphan whose removal rewrites it, keeping the rest of its content", () => {
      /** An orphan like Codex CLI's `AGENTS.md`: removing it takes out rulesync's block only. */
      const createRewrittenOrphan = (filePath: string, outputRoot: string): AiFile =>
        Object.assign(createMockFile(filePath, { outputRoot }), {
          keepsContentOnRemoval: () => true,
          composeContentAfterRemoval: () => ({ action: "rewrite" as const, content: "rest\n" }),
        });

      beforeEach(() => {
        vi.mocked(readFileContentOrNull).mockResolvedValue("block\nrest\n");
      });

      it.skipIf(process.platform === "win32").each([false, true])(
        "should not rewrite a file the orphan links to outside the output root (dryRun: %s)",
        async (dryRun) => {
          const logger = createMockLogger();
          const root = join(testDir, "root");
          const outside = join(testDir, "outside.md");
          await mkdir(root, { recursive: true });
          await writeFile(outside, "block\nrest\n");
          const linkPath = join(root, "AGENTS.md");
          await symlink(outside, linkPath);
          const processor = new GlobalTestProcessor({ logger, outputRoot: root, dryRun });

          const count = await processor.removeOrphanAiFiles(
            [createRewrittenOrphan(linkPath, root)],
            [],
          );

          // Refused before the read and the dry-run report, so `--check` and
          // a real run agree, in global scope too.
          expect(count).toBe(0);
          expect(readFileContentOrNull).not.toHaveBeenCalled();
          expect(writeFileContent).not.toHaveBeenCalled();
          expect(processor.getSweepWrites().paths).toEqual([]);
          expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining("Would rewrite"));
          expect(logger.warn).toHaveBeenCalledWith(
            `Refusing to write ${JSON.stringify(linkPath)}: it resolves outside ` +
              `${JSON.stringify(root)} through a symbolic link` +
              "; replace the link, or point it inside that directory",
          );
        },
      );

      it.skipIf(process.platform === "win32").each([
        { dryRun: false, written: 1, report: "Removed the generated block from" },
        { dryRun: true, written: 0, report: "[DRY RUN] Would rewrite" },
      ])(
        "should rewrite an orphan that is a link inside the output root in project scope, naming the file it changes (dryRun: $dryRun)",
        async ({ dryRun, written, report }) => {
          const logger = createMockLogger();
          const root = join(testDir, "root");
          await mkdir(join(root, "docs"), { recursive: true });
          await writeFile(join(root, "docs", "AGENTS.md"), "block\nrest\n");
          const linkPath = join(root, "AGENTS.md");
          await symlink(join("docs", "AGENTS.md"), linkPath);
          const processor = new TestProcessor({ logger, outputRoot: root, dryRun });

          const count = await processor.removeOrphanAiFiles(
            [createRewrittenOrphan(linkPath, root)],
            [],
          );

          // Written through as generate writes through an in-root link, with
          // the warning generate gives, in a dry run too.
          expect(count).toBe(1);
          expect(vi.mocked(writeFileContent).mock.calls).toEqual(
            Array.from({ length: written }, () => [linkPath, "rest\n"]),
          );
          expect(tryRemoveFile).not.toHaveBeenCalled();
          expect(logger.info).toHaveBeenCalledWith(expect.stringContaining(report));
          expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining(`${JSON.stringify(linkPath)} is a symbolic link to `),
          );
        },
      );

      it.skipIf(process.platform === "win32")(
        "should rewrite an orphan that is a link inside the output root in global scope",
        async () => {
          const logger = createMockLogger();
          const root = join(testDir, "root");
          await mkdir(join(root, "dotfiles"), { recursive: true });
          await writeFile(join(root, "dotfiles", "AGENTS.md"), "block\nrest\n");
          const linkPath = join(root, "AGENTS.md");
          await symlink(join("dotfiles", "AGENTS.md"), linkPath);
          const processor = new GlobalTestProcessor({ logger, outputRoot: root });

          const count = await processor.removeOrphanAiFiles(
            [createRewrittenOrphan(linkPath, root)],
            [],
          );

          expect(count).toBe(1);
          expect(writeFileContent).toHaveBeenCalledExactlyOnceWith(linkPath, "rest\n");
        },
      );

      it("should rewrite an orphan that is not a link", async () => {
        const logger = createMockLogger();
        const root = join(testDir, "root");
        await mkdir(root, { recursive: true });
        const filePath = join(root, "AGENTS.md");
        await writeFile(filePath, "block\nrest\n");
        const processor = new TestProcessor({ logger, outputRoot: root });

        const count = await processor.removeOrphanAiFiles(
          [createRewrittenOrphan(filePath, root)],
          [],
        );

        expect(count).toBe(1);
        expect(writeFileContent).toHaveBeenCalledExactlyOnceWith(filePath, "rest\n");
        expect(logger.warn).not.toHaveBeenCalled();
      });
    });

    it("should not remove any files when existing is empty", async () => {
      const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

      const existingFiles: AiFile[] = [];
      const generatedFiles = [createMockFile("/path/to/file1.md")];

      await processor.removeOrphanAiFiles(existingFiles, generatedFiles);

      expect(tryRemoveFile).not.toHaveBeenCalled();
    });
  });

  describe("writeAiFiles", () => {
    it("should remove an existing file that opts in when its payload is empty", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue('{"stop":[]}');
      const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

      const result = await processor.writeAiFiles([
        createMockFile("/path/to/hooks.json", { fileContent: "{}", removeWhenEmpty: true }),
      ]);

      // A removal is a deletion in the mutation plan, not a write.
      expect(result).toEqual({
        count: 0,
        paths: [],
        deletedPaths: [{ path: "/path/to/hooks.json", kind: "file" }],
      });
      expect(removeFileWithoutFollowingSymlinks).toHaveBeenCalledWith({
        rootPath: "/",
        targetPath: "/path/to/hooks.json",
      });
      expect(tryRemoveFile).not.toHaveBeenCalled();
      expect(writeFileContent).not.toHaveBeenCalled();
    });

    it("should warn and not count an empty-payload removal that fails", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue('{"stop":[]}');
      vi.mocked(removeFileWithoutFollowingSymlinks).mockRejectedValueOnce(
        new Error("symbolic link below root"),
      );
      const logger = createMockLogger();
      const processor = new TestProcessor({ logger, outputRoot: testDir });

      const result = await processor.writeAiFiles([
        createMockFile("/path/to/hooks.json", { fileContent: "{}", removeWhenEmpty: true }),
      ]);

      expect(result).toEqual({ count: 0, paths: [] });
      expect(writeFileContent).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("symbolic link below root"));
    });

    it("should warn and leave a file that refuses removal untouched", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue('{"stop":[]}');
      const logger = createMockLogger();
      const processor = new TestProcessor({ logger, outputRoot: testDir });

      const result = await processor.writeAiFiles([
        createMockFile("/path/to/hooks.json", {
          fileContent: "{}",
          removeWhenEmpty: true,
          removalRefusal: "it is the user file",
        }),
      ]);

      expect(result).toEqual({ count: 0, paths: [] });
      expect(removeFileWithoutFollowingSymlinks).not.toHaveBeenCalled();
      expect(writeFileContent).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("it is the user file"));
    });

    // A file that does not exist yet is reported as not written, also under a
    // preview, where an earlier write of the previewed run may have removed it.
    const left = "Left /path/to/AGENTS.md as it is";
    const notWritten = "Did not write /path/to/AGENTS.md";
    it.each([
      { onDisk: "old", removedByPreview: false, dryRun: false, warning: left },
      { onDisk: "old", removedByPreview: false, dryRun: true, warning: left },
      { onDisk: null, removedByPreview: false, dryRun: false, warning: notWritten },
      { onDisk: null, removedByPreview: false, dryRun: true, warning: notWritten },
      { onDisk: "old", removedByPreview: true, dryRun: true, warning: notWritten },
    ])(
      "should refuse a write and report it (on disk: $onDisk, removed by preview: $removedByPreview, dryRun: $dryRun)",
      async ({ onDisk, removedByPreview, dryRun, warning }) => {
        vi.mocked(readFileContentOrNull).mockResolvedValue(onDisk);
        const logger = createMockLogger();
        const processor = new TestProcessor({ logger, outputRoot: testDir, dryRun });

        const result = await withPreviewWriteOverlay(async () => {
          if (removedByPreview) {
            recordPreviewWrite({ filePath: "/path/to/AGENTS.md", content: null });
          }
          return await processor.writeAiFiles([
            createMockFile("/path/to/AGENTS.md", {
              fileContent: "new",
              writeRefusal: "its markers do not pair up",
            }),
            createMockFile("/path/to/other.md", { fileContent: "new" }),
          ]);
        });

        expect(result).toEqual({
          count: 1,
          paths: ["/path/to/other.md"],
          refusedPaths: ["/path/to/AGENTS.md"],
        });
        expect(writeFileContent).not.toHaveBeenCalledWith("/path/to/AGENTS.md", expect.anything());
        expect(logger.warn).toHaveBeenCalledWith(`${warning}: its markers do not pair up`);
      },
    );

    it("should name the output root of each refused file it warns about", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue("old");
      const logger = createMockLogger();
      const processor = new TestProcessor({ logger, outputRoot: testDir });
      const refused = (root: string) =>
        createMockFile(join(testDir, root, "AGENTS.md"), {
          outputRoot: join(testDir, root),
          writeRefusal: "its markers do not pair up",
        });

      const result = await processor.writeAiFiles([refused("a"), refused("b")]);

      // One warning, and one refused path, per file: the root-relative path
      // alone would fold the second output root into the first.
      expect(result.refusedPaths).toEqual(["a/AGENTS.md", "b/AGENTS.md"]);
      expect(logger.warn).toHaveBeenCalledWith(
        "Left a/AGENTS.md as it is: its markers do not pair up",
      );
      expect(logger.warn).toHaveBeenCalledWith(
        "Left b/AGENTS.md as it is: its markers do not pair up",
      );
    });

    it("should not create an opted-in file whose payload is empty, nor remove on a dry run", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValueOnce(null).mockResolvedValueOnce("{}");
      const processor = new TestProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        dryRun: true,
      });

      const result = await processor.writeAiFiles([
        createMockFile("/path/to/new.json", { fileContent: "{}", removeWhenEmpty: true }),
        createMockFile("/path/to/old.json", { fileContent: "{}", removeWhenEmpty: true }),
      ]);

      expect(result).toEqual({
        count: 0,
        paths: [],
        deletedPaths: [{ path: "/path/to/old.json", kind: "file" }],
      });
      expect(removeFileWithoutFollowingSymlinks).not.toHaveBeenCalled();
      expect(writeFileContent).not.toHaveBeenCalled();
    });

    it("should write all files and return count when files are new", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue(null);
      const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

      const files = [createMockFile("/path/to/file1.md"), createMockFile("/path/to/file2.md")];

      const result = await processor.writeAiFiles(files);

      expect(result).toEqual({ count: 2, paths: ["/path/to/file1.md", "/path/to/file2.md"] });
      expect(writeFileContent).toHaveBeenCalledTimes(2);
    });

    it.skipIf(process.platform === "win32")(
      "should refuse to write through a link that leads out of the output root",
      async () => {
        vi.mocked(readFileContentOrNull).mockResolvedValue(null);
        const logger = createMockLogger();
        const root = join(testDir, "root");
        const outside = join(testDir, "outside");
        await mkdir(root, { recursive: true });
        await mkdir(outside, { recursive: true });
        // A checked-out repository can carry this link; the write must not land
        // in the directory it points to.
        await symlink(outside, join(root, ".tool"));
        const processor = new TestProcessor({ logger, outputRoot: root });

        const linkedPath = join(root, ".tool", "rules.md");
        const result = await processor.writeAiFiles([
          createMockFile(linkedPath, { outputRoot: root }),
          createMockFile(join(root, "kept.md"), { outputRoot: root }),
        ]);

        expect(result).toEqual({
          count: 1,
          paths: [join(root, "kept.md")],
          refusedPaths: [displayPath({ filePath: linkedPath })],
        });
        expect(writeFileContent).toHaveBeenCalledTimes(1);
        expect(writeFileContent).not.toHaveBeenCalledWith(linkedPath, expect.anything());
        expect(readFileContentOrNull).not.toHaveBeenCalledWith(linkedPath);
        expect(logger.warn).toHaveBeenCalledWith(
          `Refusing to write ${JSON.stringify(linkedPath)}: it resolves outside ` +
            `${JSON.stringify(root)} through a symbolic link` +
            "; replace the link, or point it inside that directory",
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should write through a link that stays inside the output root",
      async () => {
        vi.mocked(readFileContentOrNull).mockResolvedValue(null);
        const logger = createMockLogger();
        const root = join(testDir, "root");
        await mkdir(join(root, "dotfiles", ".tool"), { recursive: true });
        await symlink(join(root, "dotfiles", ".tool"), join(root, ".tool"));
        const processor = new TestProcessor({ logger, outputRoot: root });

        const linkedPath = join(root, ".tool", "rules.md");
        const result = await processor.writeAiFiles([
          createMockFile(linkedPath, { outputRoot: root }),
        ]);

        expect(result).toEqual({ count: 1, paths: [linkedPath] });
        expect(writeFileContent).toHaveBeenCalledWith(linkedPath, "content\n");
        // Written through, but the file it really changes is named.
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
          `${JSON.stringify(join(root, ".tool"))} is a symbolic link to ` +
            `${JSON.stringify(await realpath(join(root, "dotfiles", ".tool")))}; ` +
            "files rulesync writes through it land there",
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should warn once for many files written below one linked directory",
      async () => {
        vi.mocked(readFileContentOrNull).mockResolvedValue(null);
        const logger = createMockLogger();
        const root = join(testDir, "root");
        await mkdir(join(root, "dotfiles", ".tool"), { recursive: true });
        // `~/.claude -> ~/dotfiles/.claude` under `--global`.
        await symlink(join(root, "dotfiles", ".tool"), join(root, ".tool"));
        const processor = new TestProcessor({ logger, outputRoot: root });

        const files = ["a.md", "b.md", join("nested", "c.md")].map((name) =>
          createMockFile(join(root, ".tool", name), { outputRoot: root }),
        );
        const result = await processor.writeAiFiles(files);

        expect(result.count).toBe(3);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`${JSON.stringify(join(root, ".tool"))} is a symbolic link to`),
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should also name the file's own landing when a further link below the first redirects it",
      async () => {
        vi.mocked(readFileContentOrNull).mockResolvedValue(null);
        const logger = createMockLogger();
        const root = join(testDir, "home");
        await mkdir(join(root, "dotfiles", ".codex"), { recursive: true });
        await mkdir(join(root, "dotfiles", ".claude"), { recursive: true });
        await writeFile(join(root, "dotfiles", ".claude", "CLAUDE.md"), "kept\n");
        // `~/.codex -> ~/dotfiles/.codex`, and inside it
        // `AGENTS.md -> ../.claude/CLAUDE.md`.
        await symlink(join(root, "dotfiles", ".codex"), join(root, ".codex"));
        await symlink(
          join("..", ".claude", "CLAUDE.md"),
          join(root, "dotfiles", ".codex", "AGENTS.md"),
        );
        const processor = new TestProcessor({ logger, outputRoot: root });

        const linkedPath = join(root, ".codex", "AGENTS.md");
        await processor.writeAiFiles([createMockFile(linkedPath, { outputRoot: root })]);

        expect(logger.warn).toHaveBeenCalledTimes(2);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`${JSON.stringify(join(root, ".codex"))} is a symbolic link to`),
        );
        expect(logger.warn).toHaveBeenCalledWith(
          `${JSON.stringify(linkedPath)} is reached through further symbolic links; ` +
            `rulesync writes it to ` +
            `${JSON.stringify(await realpath(join(root, "dotfiles", ".claude", "CLAUDE.md")))}`,
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should not warn when only the output root itself is a link",
      async () => {
        vi.mocked(readFileContentOrNull).mockResolvedValue(null);
        const logger = createMockLogger();
        const root = join(testDir, "root");
        await mkdir(root, { recursive: true });
        const rootLink = join(testDir, "root-link");
        await symlink(root, rootLink);
        const processor = new TestProcessor({ logger, outputRoot: rootLink });

        const result = await processor.writeAiFiles([
          createMockFile(join(rootLink, "AGENTS.md"), { outputRoot: rootLink }),
        ]);

        expect(result.count).toBe(1);
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );

    it.skipIf(process.platform === "win32")(
      "should warn when a file link inside the output root redirects a write onto another file",
      async () => {
        vi.mocked(readFileContentOrNull).mockResolvedValue("# Project instructions\n");
        const logger = createMockLogger();
        const root = join(testDir, "root");
        await mkdir(join(root, ".claude"), { recursive: true });
        await writeFile(join(root, ".claude", "CLAUDE.md"), "# Project instructions\n");
        // `AGENTS.md -> .claude/CLAUDE.md`: Codex CLI's root rule would replace
        // Claude Code's instructions file.
        await symlink(join(".claude", "CLAUDE.md"), join(root, "AGENTS.md"));
        const processor = new TestProcessor({ logger, outputRoot: root });

        const linkedPath = join(root, "AGENTS.md");
        const result = await processor.writeAiFiles([
          createMockFile(linkedPath, { outputRoot: root }),
        ]);

        expect(result).toEqual({ count: 1, paths: [linkedPath] });
        expect(writeFileContent).toHaveBeenCalledWith(linkedPath, "content\n");
        expect(logger.warn).toHaveBeenCalledWith(
          `${JSON.stringify(linkedPath)} is a symbolic link to ` +
            `${JSON.stringify(await realpath(join(root, ".claude", "CLAUDE.md")))}; ` +
            "files rulesync writes through it land there",
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should warn about a write through an in-root link in a dry run too",
      async () => {
        vi.mocked(readFileContentOrNull).mockResolvedValue(null);
        const logger = createMockLogger();
        const root = join(testDir, "root");
        await mkdir(join(root, ".claude"), { recursive: true });
        await writeFile(join(root, ".claude", "CLAUDE.md"), "kept\n");
        await symlink(join(".claude", "CLAUDE.md"), join(root, "AGENTS.md"));
        const processor = new TestProcessor({ logger, outputRoot: root, dryRun: true });

        const linkedPath = join(root, "AGENTS.md");
        await processor.writeAiFiles([createMockFile(linkedPath, { outputRoot: root })]);

        expect(writeFileContent).not.toHaveBeenCalled();
        expect(logger.info).toHaveBeenCalledWith(`[DRY RUN] Would write: ${linkedPath}`);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`${JSON.stringify(linkedPath)} is a symbolic link to`),
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should not warn about an in-root link whose content is already up to date",
      async () => {
        vi.mocked(readFileContentOrNull).mockResolvedValue("content\n");
        const logger = createMockLogger();
        const root = join(testDir, "root");
        await mkdir(join(root, ".claude"), { recursive: true });
        await writeFile(join(root, ".claude", "CLAUDE.md"), "content\n");
        await symlink(join(".claude", "CLAUDE.md"), join(root, "AGENTS.md"));
        const processor = new TestProcessor({ logger, outputRoot: root });

        const result = await processor.writeAiFiles([
          createMockFile(join(root, "AGENTS.md"), { outputRoot: root }),
        ]);

        expect(result).toEqual({ count: 0, paths: [] });
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );

    it.skipIf(process.platform === "win32")(
      "should warn once per run when two processors write the same linked file",
      async () => {
        vi.mocked(readFileContentOrNull).mockResolvedValue(null);
        const logger = createMockLogger();
        const root = join(testDir, "root");
        await mkdir(join(root, ".claude"), { recursive: true });
        await writeFile(join(root, ".claude", "CLAUDE.md"), "kept\n");
        await symlink(join(".claude", "CLAUDE.md"), join(root, "AGENTS.md"));
        const linkedPath = join(root, "AGENTS.md");

        // Codex CLI and OpenCode both write the project-root `AGENTS.md`.
        for (const fileContent of ["codex", "opencode"]) {
          const processor = new TestProcessor({ logger, outputRoot: root });
          await processor.writeAiFiles([
            createMockFile(linkedPath, { fileContent, outputRoot: root }),
          ]);
        }

        expect(writeFileContent).toHaveBeenCalledTimes(2);
        expect(logger.warn).toHaveBeenCalledTimes(1);
      },
    );

    it("should not warn about a write whose path has no link on it", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue(null);
      const logger = createMockLogger();
      const processor = new TestProcessor({ logger, outputRoot: testDir });

      await processor.writeAiFiles([
        createMockFile(join(testDir, "AGENTS.md"), { outputRoot: testDir }),
      ]);

      expect(writeFileContent).toHaveBeenCalledTimes(1);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it.skipIf(process.platform === "win32")(
      "should refuse to write through a link that lands in .git inside the output root",
      async () => {
        vi.mocked(readFileContentOrNull).mockResolvedValue(null);
        const logger = createMockLogger();
        const root = join(testDir, "root");
        await mkdir(join(root, ".git"), { recursive: true });
        await writeFile(join(root, ".git", "config"), "[core]\n");
        // A cloned repository can commit `CLAUDE.md -> .git/config`; a root rule
        // written through it would set `core.fsmonitor` for the next git command.
        await symlink(join(".git", "config"), join(root, "CLAUDE.md"));
        const processor = new TestProcessor({ logger, outputRoot: root });

        const linkedPath = join(root, "CLAUDE.md");
        const result = await processor.writeAiFiles([
          createMockFile(linkedPath, { outputRoot: root }),
        ]);

        expect(result).toEqual({
          count: 0,
          paths: [],
          refusedPaths: [displayPath({ filePath: linkedPath })],
        });
        expect(writeFileContent).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
          `Refusing to write ${JSON.stringify(linkedPath)}: it resolves into ` +
            `version-control metadata through a symbolic link` +
            "; replace the link",
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should refuse to write through a linked tool directory that lands in .git",
      async () => {
        vi.mocked(readFileContentOrNull).mockResolvedValue(null);
        const logger = createMockLogger();
        const root = join(testDir, "root");
        await mkdir(join(root, ".git", "hooks"), { recursive: true });
        await mkdir(join(root, ".tool"), { recursive: true });
        await symlink(join("..", ".git", "hooks"), join(root, ".tool", "commands"));
        const processor = new TestProcessor({ logger, outputRoot: root });

        const linkedPath = join(root, ".tool", "commands", "pre-commit");
        const result = await processor.writeAiFiles([
          createMockFile(linkedPath, { outputRoot: root }),
        ]);

        expect(result).toEqual({
          count: 0,
          paths: [],
          refusedPaths: [displayPath({ filePath: linkedPath })],
        });
        expect(writeFileContent).not.toHaveBeenCalled();
      },
    );

    it.skipIf(process.platform === "win32")(
      "should refuse to create a file through a dangling link that leads out of the output root",
      async () => {
        vi.mocked(readFileContentOrNull).mockResolvedValue(null);
        const logger = createMockLogger();
        const root = join(testDir, "root");
        await mkdir(root, { recursive: true });
        // The target does not exist yet (`~/.zshenv` on a machine without one),
        // so resolving the link's real path cannot tell where the write lands.
        await symlink(join(testDir, "not-yet"), join(root, "AGENTS.md"));
        const processor = new TestProcessor({ logger, outputRoot: root });

        const linkedPath = join(root, "AGENTS.md");
        const result = await processor.writeAiFiles([
          createMockFile(linkedPath, { outputRoot: root }),
        ]);

        expect(result).toEqual({
          count: 0,
          paths: [],
          refusedPaths: [displayPath({ filePath: linkedPath })],
        });
        expect(writeFileContent).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
          `Refusing to write ${JSON.stringify(linkedPath)}: it resolves outside ` +
            `${JSON.stringify(root)} through a symbolic link` +
            "; replace the link, or point it inside that directory",
        );
      },
    );

    it.skipIf(process.platform === "win32")(
      "should not report a refused file that would not have been created anyway",
      async () => {
        const root = join(testDir, "root");
        await mkdir(root, { recursive: true });
        await symlink(join(testDir, "not-yet"), join(root, "hooks.json"));
        const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: root });
        const linkedPath = join(root, "hooks.json");
        const file = createMockFile(linkedPath, {
          outputRoot: root,
          fileContent: "{}",
          removeWhenEmpty: true,
        });

        expect(await processor.writeAiFiles([file])).toEqual({ count: 0, paths: [] });

        // With a file at the link's target, what it holds would have to change.
        await writeFile(join(testDir, "not-yet"), "{}");
        expect((await processor.writeAiFiles([file])).refusedPaths).toHaveLength(1);
      },
    );

    it.skipIf(process.platform === "win32")(
      "should refuse a link out of the output root before the dry-run report",
      async () => {
        vi.mocked(readFileContentOrNull).mockResolvedValue(null);
        const logger = createMockLogger();
        const root = join(testDir, "root");
        const outside = join(testDir, "outside");
        await mkdir(root, { recursive: true });
        await mkdir(outside, { recursive: true });
        await symlink(outside, join(root, ".tool"));
        const processor = new TestProcessor({ logger, outputRoot: root, dryRun: true });

        const linkedPath = join(root, ".tool", "rules.md");
        const result = await processor.writeAiFiles([
          createMockFile(linkedPath, { outputRoot: root }),
        ]);

        // A dry run reports what a real run would do, and a real run skips it.
        expect(result).toEqual({
          count: 0,
          paths: [],
          refusedPaths: [displayPath({ filePath: linkedPath })],
        });
        expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining("[DRY RUN]"));
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("through a symbolic link"),
        );
      },
    );

    it("should skip unchanged files and return 0", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue("content\n");
      const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

      const files = [createMockFile("/path/to/file1.md"), createMockFile("/path/to/file2.md")];

      const result = await processor.writeAiFiles(files);

      expect(result).toEqual({ count: 0, paths: [] });
      expect(writeFileContent).not.toHaveBeenCalled();
    });

    describe("a file whose key order carries meaning", () => {
      const generated = '{"permission":{"bash":{"*":"allow","rm *":"deny"}}}';
      const stale = '{"permission":{"bash":{"rm *":"deny","*":"allow"}}}\n';
      const fileWith = (orderedKeyPaths: string[][] | undefined): AiFile => {
        const file = createMockFile(join(testDir, "opencode.jsonc"), {
          fileContent: generated,
          outputRoot: testDir,
        });
        return orderedKeyPaths === undefined
          ? file
          : Object.assign(file, { getOrderedKeyPaths: () => orderedKeyPaths });
      };

      it("rewrites the same entries in another order under an ordered path", async () => {
        vi.mocked(readFileContentOrNull).mockResolvedValue(stale);
        const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

        const result = await processor.writeAiFiles([fileWith([["permission"]])]);

        expect(result.count).toBe(1);
        expect(writeFileContent).toHaveBeenCalledWith(
          join(testDir, "opencode.jsonc"),
          `${generated}\n`,
        );
      });

      it("still skips the same entries in another order without one", async () => {
        vi.mocked(readFileContentOrNull).mockResolvedValue(stale);
        const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

        const result = await processor.writeAiFiles([fileWith(undefined)]);

        expect(result).toEqual({ count: 0, paths: [] });
        expect(writeFileContent).not.toHaveBeenCalled();
      });
    });

    describe("the mode of an unchanged file", () => {
      const skipOnWindows = it.skipIf(process.platform === "win32");

      /** A file on disk with `mode` whose content the read reports as unchanged. */
      const setUpUnchangedFile = async ({ mode }: { mode: number }) => {
        const filePath = join(testDir, "hook.sh");
        await writeFile(filePath, "content\n");
        await chmod(filePath, mode);
        vi.mocked(readFileContentOrNull).mockResolvedValue("content\n");
        return filePath;
      };
      const withMode = (
        filePath: string,
        { fileMode, enforcesFileMode }: { fileMode: number; enforcesFileMode: boolean },
      ): AiFile =>
        Object.assign(createMockFile(filePath, { outputRoot: testDir }), {
          getFileMode: () => fileMode,
          enforcesFileMode: () => enforcesFileMode,
        });
      const modeOf = async (filePath: string) => (await stat(filePath)).mode & 0o777;

      skipOnWindows("keeps a stricter executable mode when the mode is not enforced", async () => {
        const filePath = await setUpUnchangedFile({ mode: 0o700 });
        const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

        const result = await processor.writeAiFiles([
          withMode(filePath, { fileMode: 0o755, enforcesFileMode: false }),
        ]);

        expect(result).toEqual({ count: 0, paths: [] });
        expect(await modeOf(filePath)).toBe(0o700);
        expect(writeFileContent).not.toHaveBeenCalled();
      });

      skipOnWindows("applies the mode when the file enforces it", async () => {
        const filePath = await setUpUnchangedFile({ mode: 0o775 });
        const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

        const result = await processor.writeAiFiles([
          withMode(filePath, { fileMode: 0o600, enforcesFileMode: true }),
        ]);

        expect(result).toEqual({ count: 0, paths: [] });
        expect(await modeOf(filePath)).toBe(0o600);
        expect(writeFileContent).not.toHaveBeenCalled();
      });

      skipOnWindows("does not change the mode in a dry run", async () => {
        const filePath = await setUpUnchangedFile({ mode: 0o775 });
        const processor = new TestProcessor({
          logger: createMockLogger(),
          outputRoot: testDir,
          dryRun: true,
        });

        await processor.writeAiFiles([
          withMode(filePath, { fileMode: 0o600, enforcesFileMode: true }),
        ]);

        expect(await modeOf(filePath)).toBe(0o775);
      });

      skipOnWindows("tolerates an enforced file that vanished after it was read", async () => {
        // The read reports the content, but the file is gone by the chmod.
        vi.mocked(readFileContentOrNull).mockResolvedValue("content\n");
        const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

        await expect(
          processor.writeAiFiles([
            withMode(join(testDir, "gone.json"), { fileMode: 0o600, enforcesFileMode: true }),
          ]),
        ).resolves.toEqual({ count: 0, paths: [] });
      });
    });

    it("should only write changed files and return changed count", async () => {
      vi.mocked(readFileContentOrNull)
        .mockResolvedValueOnce("content\n") // file1: unchanged
        .mockResolvedValueOnce(null); // file2: new
      const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

      const files = [createMockFile("/path/to/file1.md"), createMockFile("/path/to/file2.md")];

      const result = await processor.writeAiFiles(files);

      expect(result).toEqual({ count: 1, paths: ["/path/to/file2.md"] });
      expect(writeFileContent).toHaveBeenCalledTimes(1);
    });

    it("should return changed count without writing files in dry-run mode", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue(null);
      const processor = new TestProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        dryRun: true,
      });

      const files = [createMockFile("/path/to/file1.md"), createMockFile("/path/to/file2.md")];

      const result = await processor.writeAiFiles(files);

      expect(result).toEqual({ count: 2, paths: ["/path/to/file1.md", "/path/to/file2.md"] });
      expect(writeFileContent).not.toHaveBeenCalled();
    });

    it("should strip control characters from the dry-run write log", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue(null);
      const logger = createMockLogger();
      const processor = new TestProcessor({ logger, outputRoot: testDir, dryRun: true });

      // Dry-run output is what a user reads to see what a run would do, and the
      // name comes from a `.rulesync/**` file `rulesync fetch` may have supplied.
      const files = [createMockFile("/path/to/\u001b[2K\r-innocent.md")];

      await processor.writeAiFiles(files);

      expect(logger.info).toHaveBeenCalledWith("[DRY RUN] Would write: /path/to/[2K-innocent.md");
    });

    it("should not create a missing shared config file when the payload is empty", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue(null);
      const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

      const files = [
        createMockFile(".antigravity/settings.json", { fileContent: "{}" }),
        createMockFile(".devin/config.json", {
          fileContent: JSON.stringify({ mcpServers: {}, permissions: {} }),
        }),
      ];

      const result = await processor.writeAiFiles(files);

      expect(result).toEqual({ count: 0, paths: [] });
      expect(writeFileContent).not.toHaveBeenCalled();
    });

    it("should still create a missing shared config file when the payload has content", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue(null);
      const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

      const files = [
        createMockFile(".antigravity/settings.json", {
          fileContent: JSON.stringify({ permissions: { allow: ["read"] } }),
        }),
      ];

      const result = await processor.writeAiFiles(files);

      expect(result).toEqual({ count: 1, paths: [".antigravity/settings.json"] });
      expect(writeFileContent).toHaveBeenCalledTimes(1);
    });

    it("should still write an empty payload into a shared config file that already exists", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue(
        JSON.stringify({ permissions: { allow: ["read"] } }),
      );
      const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

      const files = [
        createMockFile(".antigravity/settings.json", {
          fileContent: JSON.stringify({ permissions: {} }),
        }),
      ];

      const result = await processor.writeAiFiles(files);

      expect(result).toEqual({ count: 1, paths: [".antigravity/settings.json"] });
      expect(writeFileContent).toHaveBeenCalledTimes(1);
    });

    it("should remove a shared config file Rulesync took its last content out of", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue('[mcp_servers.foo]\ncommand = "foo"\n');
      const logger = createMockLogger();
      const processor = new TestProcessor({ logger, outputRoot: testDir });

      const result = await processor.writeAiFiles([
        createMockFile(".codex/config.toml", { fileContent: "" }),
      ]);

      expect(result).toEqual({
        count: 0,
        paths: [],
        deletedPaths: [{ path: ".codex/config.toml", kind: "file" }],
        keyOperations: [
          {
            action: "delete",
            path: ".codex/config.toml",
            key: "mcp_servers",
            keyPath: ["mcp_servers"],
          },
        ],
      });
      expect(removeFileWithoutFollowingSymlinks).toHaveBeenCalledExactlyOnceWith({
        rootPath: "/",
        targetPath: ".codex/config.toml",
      });
      expect(writeFileContent).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith("Removed: .codex/config.toml");
    });

    it("should report the same removal of an emptied shared config file on a dry run", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue('[mcp_servers.foo]\ncommand = "foo"\n');
      const processor = new TestProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        dryRun: true,
      });

      const result = await processor.writeAiFiles([
        createMockFile(".codex/config.toml", { fileContent: "" }),
      ]);

      expect(result).toEqual({
        count: 0,
        paths: [],
        deletedPaths: [{ path: ".codex/config.toml", kind: "file" }],
        keyOperations: [
          {
            action: "delete",
            path: ".codex/config.toml",
            key: "mcp_servers",
            keyPath: ["mcp_servers"],
          },
        ],
      });
      expect(removeFileWithoutFollowingSymlinks).not.toHaveBeenCalled();
      expect(writeFileContent).not.toHaveBeenCalled();
    });

    it("should keep rewriting an emptied shared config file when anything else is left", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue(
        '# my notes\n[mcp_servers.foo]\ncommand = "foo"\n',
      );
      const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

      // The merge kept the user's comment, so the file is not empty.
      const result = await processor.writeAiFiles([
        createMockFile(".codex/config.toml", { fileContent: "# my notes\n" }),
      ]);

      expect(result).toEqual({
        count: 1,
        paths: [".codex/config.toml"],
        keyOperations: [
          {
            action: "delete",
            path: ".codex/config.toml",
            key: "mcp_servers",
            keyPath: ["mcp_servers"],
          },
        ],
      });
      expect(removeFileWithoutFollowingSymlinks).not.toHaveBeenCalled();
      expect(writeFileContent).toHaveBeenCalledTimes(1);
    });

    it("should not remove an emptied file Rulesync would create again, or a global one", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue('{"foo":1}');
      const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

      const result = await processor.writeAiFiles([
        // Not a shared, user-managed config file: the next run would write it again.
        createMockFile("owned/config.json", { fileContent: "{}" }),
        createMockFile(".antigravity/settings.json", {
          fileContent: "{}",
          leftEmptyRemovable: false,
        }),
      ]);

      expect(result).toEqual({
        count: 2,
        paths: ["owned/config.json", ".antigravity/settings.json"],
      });
      expect(removeFileWithoutFollowingSymlinks).not.toHaveBeenCalled();
    });

    it("should not remove an emptied shared config file in a global-scope run or under the home directory", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue('[mcp_servers.foo]\ncommand = "foo"\n');
      const globalProcessor = new (class extends TestProcessor {
        protected override isGlobalScope(): boolean {
          return true;
        }
      })({ logger: createMockLogger(), outputRoot: testDir });
      const homeProcessor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });
      const homeFile = createMockFile(join("/home/test-user", ".codex", "config.toml"), {
        fileContent: "",
        outputRoot: "/home/test-user",
      });
      homeFile.getRelativePathFromCwd = () => ".codex/config.toml";
      // Sanity: everything but the output root would let it go.
      expect(homeFile.shouldRemoveWhenLeftEmpty()).toBe(true);

      const globalResult = await globalProcessor.writeAiFiles([
        createMockFile(".codex/config.toml", { fileContent: "" }),
      ]);
      const homeResult = await homeProcessor.writeAiFiles([homeFile]);

      for (const result of [globalResult, homeResult]) {
        expect(result.count).toBe(1);
        expect(result.deletedPaths).toBeUndefined();
      }
      expect(removeFileWithoutFollowingSymlinks).not.toHaveBeenCalled();
    });

    it.skipIf(process.platform === "win32")(
      "should rewrite, not remove, an emptied shared config file that is a symbolic link",
      async () => {
        const root = join(testDir, "root");
        await mkdir(join(root, ".codex"), { recursive: true });
        await writeFile(join(root, "codex.toml"), '[mcp_servers.foo]\ncommand = "foo"\n');
        await symlink(join(root, "codex.toml"), join(root, ".codex", "config.toml"));
        vi.mocked(readFileContentOrNull).mockResolvedValue('[mcp_servers.foo]\ncommand = "foo"\n');
        const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: root });

        const linkedFile = createMockFile(join(root, ".codex", "config.toml"), {
          fileContent: "",
          outputRoot: root,
        });
        linkedFile.getRelativePathFromCwd = () => ".codex/config.toml";
        expect(linkedFile.shouldRemoveWhenLeftEmpty()).toBe(true);

        const result = await processor.writeAiFiles([linkedFile]);

        expect(result.deletedPaths).toBeUndefined();
        expect(removeFileWithoutFollowingSymlinks).not.toHaveBeenCalled();
        expect(writeFileContent).toHaveBeenCalledTimes(1);
      },
    );

    it("should not remove a shared config file that was already empty", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue("{}\n");
      const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

      const result = await processor.writeAiFiles([
        createMockFile(".antigravity/settings.json", { fileContent: "{}" }),
      ]);

      expect(result).toEqual({ count: 0, paths: [] });
      expect(removeFileWithoutFollowingSymlinks).not.toHaveBeenCalled();
    });

    it("should let a dry run read back what an earlier write of the run would leave", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue(null);
      const processor = new TestProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        dryRun: true,
      });

      const result = await withPreviewWriteOverlay(async () => {
        const first = await processor.writeAiFiles([
          createMockFile("/path/to/shared.md", { fileContent: "same" }),
        ]);
        // A real run would find the first write on disk and skip this one.
        const second = await processor.writeAiFiles([
          createMockFile("/path/to/shared.md", { fileContent: "same" }),
        ]);
        return { first, second };
      });

      expect(result.first).toEqual({ count: 1, paths: ["/path/to/shared.md"] });
      expect(result.second).toEqual({ count: 0, paths: [] });
      expect(readFileContentOrNull).toHaveBeenCalledTimes(1);
    });

    it("should report the owned keys a shared config write changes, in dry-run mode too", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue(
        'model = "gpt-5"\n\n[mcp_servers.foo]\ncommand = "foo"\n',
      );
      const processor = new TestProcessor({
        logger: createMockLogger(),
        outputRoot: testDir,
        dryRun: true,
      });

      const files = [createMockFile(".codex/config.toml", { fileContent: 'model = "gpt-5"\n' })];

      const result = await processor.writeAiFiles(files);

      expect(result).toEqual({
        count: 1,
        paths: [".codex/config.toml"],
        keyOperations: [
          {
            action: "delete",
            path: ".codex/config.toml",
            key: "mcp_servers",
            keyPath: ["mcp_servers"],
          },
        ],
      });
      expect(writeFileContent).not.toHaveBeenCalled();
    });

    it("should create a missing rulesync-owned file even when the payload is empty", async () => {
      vi.mocked(readFileContentOrNull).mockResolvedValue(null);
      const processor = new TestProcessor({ logger: createMockLogger(), outputRoot: testDir });

      // `.agents/hooks.json` is owned wholesale by rulesync, so its existence is
      // part of what generation produces even when it holds no hooks.
      const files = [createMockFile(".agents/hooks.json", { fileContent: "{}" })];

      const result = await processor.writeAiFiles(files);

      expect(result).toEqual({ count: 1, paths: [".agents/hooks.json"] });
      expect(writeFileContent).toHaveBeenCalledTimes(1);
    });
  });
});

describe("FeatureProcessor inputRoots default", () => {
  // `TestProcessor` re-exposes the protected `inputRoots` so we can assert
  // the base-class constructor's normalization directly. The singular
  // `inputRoot` alias is deliberately absent — it's collapsed to a
  // one-element `inputRoots` at the outer input surface (config
  // schema/resolver + CLI/programmatic API), and every internal consumer,
  // this base class included, only ever sees the plural form.
  class ProbeProcessor extends TestProcessor {
    getInputRoots(): readonly [string, ...string[]] {
      return this.inputRoots;
    }
  }

  it("stores the passed inputRoots verbatim (order preserved)", () => {
    const processor = new ProbeProcessor({
      logger: createMockLogger(),
      outputRoot: "/out",
      inputRoots: ["/a", "/b", "/c"],
    });
    expect(processor.getInputRoots()).toEqual(["/a", "/b", "/c"]);
  });

  it("falls back to [join(process.cwd(), '.rulesync')] when inputRoots is omitted", () => {
    const processor = new ProbeProcessor({
      logger: createMockLogger(),
      outputRoot: "/out",
    });
    expect(processor.getInputRoots()).toEqual([join(process.cwd(), RULESYNC_RELATIVE_DIR_PATH)]);
  });

  it("falls back to [join(process.cwd(), '.rulesync')] when inputRoots is an empty list", () => {
    const processor = new ProbeProcessor({
      logger: createMockLogger(),
      outputRoot: "/out",
      inputRoots: [],
    });
    expect(processor.getInputRoots()).toEqual([join(process.cwd(), RULESYNC_RELATIVE_DIR_PATH)]);
  });
});

describe("mergeByIdentity", () => {
  it("keeps later entries for the same identity while preserving first-appearance order", () => {
    const perRoot = [
      [
        { id: "a", value: "base-a" },
        { id: "b", value: "base-b" },
      ],
      [
        { id: "b", value: "overlay-b" },
        { id: "c", value: "overlay-c" },
      ],
    ];

    expect(mergeByIdentity({ perRoot, identity: (item) => item.id })).toEqual([
      { id: "a", value: "base-a" },
      { id: "b", value: "overlay-b" },
      { id: "c", value: "overlay-c" },
    ]);
  });

  it("returns an empty list when every root is empty", () => {
    expect(
      mergeByIdentity<{ id: string }>({
        perRoot: [[], []],
        identity: (item) => item.id,
      }),
    ).toEqual([]);
  });
});

describe("mergeByCaseInsensitiveIdentity", () => {
  it("warns when distinct casing collapses to one identity", () => {
    const logger = createMockLogger();
    const result = mergeByCaseInsensitiveIdentity({
      perRoot: [[{ id: "Review.md", value: "base" }], [{ id: "review.md", value: "overlay" }]],
      identity: (item) => item.id,
      artifactName: "rule",
      logger,
    });

    expect(result).toEqual([{ id: "review.md", value: "overlay" }]);
    expect(logger.warn).toHaveBeenCalledWith(
      "Case-insensitive rule collision: 'Review.md' and 'review.md' resolve to the same identity. The later entry wins.",
    );
  });

  it("does not warn for exact-name overlays", () => {
    const logger = createMockLogger();

    mergeByCaseInsensitiveIdentity({
      perRoot: [[{ id: "review.md" }], [{ id: "review.md" }]],
      identity: (item) => item.id,
      artifactName: "rule",
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("ClaimedIdentities", () => {
  it("returns null for an identity nothing claimed yet", () => {
    const claimed = new ClaimedIdentities();

    expect(claimed.claim({ identity: "review", source: ".junie/skills" })).toBeNull();
    expect(claimed.claim({ identity: "plan", source: ".junie/skills" })).toBeNull();
  });

  it("returns the standing claim for an exact repeat", () => {
    const claimed = new ClaimedIdentities();
    claimed.claim({ identity: "review", source: ".junie/skills" });

    expect(claimed.claim({ identity: "review", source: ".agents/skills" })).toEqual({
      spelling: "review",
      source: ".junie/skills",
    });
  });

  it("returns the first spelling for a case-only collision", () => {
    const claimed = new ClaimedIdentities();
    claimed.claim({ identity: "Dup-Skill", source: ".junie/skills" });

    expect(claimed.claim({ identity: "dup-skill", source: ".agents/skills" })?.spelling).toBe(
      "Dup-Skill",
    );
    expect(claimed.claim({ identity: "DUP-SKILL", source: ".agents/skills" })?.spelling).toBe(
      "Dup-Skill",
    );
  });

  it("reports the source that claimed the identity, so a same-source collision is tellable", () => {
    const claimed = new ClaimedIdentities();
    claimed.claim({ identity: "planner", source: ".junie/agents" });

    expect(claimed.claim({ identity: "Planner", source: ".junie/agents" })?.source).toBe(
      ".junie/agents",
    );
    expect(claimed.claim({ identity: "PLANNER", source: ".agents" })?.source).toBe(".junie/agents");
  });

  it("keeps the first spelling rather than the most recent one", () => {
    const claimed = new ClaimedIdentities();

    expect(claimed.claim({ identity: "Review.md", source: "a" })).toBeNull();
    expect(claimed.claim({ identity: "review.md", source: "b" })?.spelling).toBe("Review.md");
    expect(claimed.claim({ identity: "REVIEW.md", source: "c" })?.spelling).toBe("Review.md");
  });

  it("folds the composed and decomposed spellings of an accented name", () => {
    // macOS filesystems are normalization-insensitive as well as case-insensitive,
    // so these two are one directory there.
    // Written as escapes because the two literals are indistinguishable on
    // screen, and a tool that normalized one of them would leave the test
    // green while checking nothing.
    const composed = "caf\u00e9-skill";
    const decomposed = "cafe\u0301-skill";
    expect(composed).not.toBe(decomposed);
    const claimed = new ClaimedIdentities();

    expect(claimed.claim({ identity: composed, source: ".junie/skills" })).toBeNull();
    expect(claimed.claim({ identity: decomposed, source: ".agents/skills" })?.spelling).toBe(
      composed,
    );
  });

  it("treats identities that differ beyond case as distinct", () => {
    const claimed = new ClaimedIdentities();
    claimed.claim({ identity: "review", source: "a" });

    expect(claimed.claim({ identity: "reviewer", source: "a" })).toBeNull();
  });
});

describe("groupSpellingsByCaseFoldedIdentity", () => {
  it("keeps every spelling that folds onto the same identity, in order", () => {
    const grouped = groupSpellingsByCaseFoldedIdentity([
      "shared.md",
      "Shared.md",
      "other.md",
      "SHARED.MD",
    ]);

    expect(grouped.get("shared.md")).toEqual(["shared.md", "Shared.md", "SHARED.MD"]);
    expect(grouped.get("other.md")).toEqual(["other.md"]);
  });

  it("folds NFD spellings onto their NFC identity", () => {
    // macOS hands back decomposed filenames, so the same name typed on Linux
    // must land in the same group.
    const grouped = groupSpellingsByCaseFoldedIdentity(["caf\u00e9.md", "cafe\u0301.md"]);

    expect(grouped.size).toBe(1);
    expect(grouped.get("caf\u00e9.md".normalize("NFC"))).toEqual(["caf\u00e9.md", "cafe\u0301.md"]);
  });
});

describe("formatCuratedCaseCollisionWarning", () => {
  it("names the last local spelling as the winner and lists the rest", () => {
    // The last spelling wins because `mergeByCaseInsensitiveIdentity` keeps the
    // later entry, so the message must never point at one that loses.
    const message = formatCuratedCaseCollisionWarning({
      artifactKind: "rule",
      entryNoun: "file",
      treeDirPath: ".rulesync/rules",
      curatedSpelling: ".curated/shared.md",
      localSpellings: ["SHARED.MD", "Shared.md", "shared.md"],
    });

    expect(message).toBe(
      "Case-insensitive rule collision under .rulesync/rules: curated '.curated/shared.md' and " +
        "local 'shared.md' resolve to the same identity. The local file wins and the curated file " +
        "is skipped. Other local spellings that fold onto the same identity: 'SHARED.MD', " +
        "'Shared.md'.",
    );
  });

  it("omits the extra-spellings sentence when there is only one local spelling", () => {
    const message = formatCuratedCaseCollisionWarning({
      artifactKind: "skill",
      entryNoun: "skill",
      treeDirPath: ".rulesync/skills",
      curatedSpelling: "shared-skill",
      localSpellings: ["Shared-Skill"],
    });

    expect(message).toBe(
      "Case-insensitive skill collision under .rulesync/skills: curated 'shared-skill' and local " +
        "'Shared-Skill' resolve to the same identity. The local skill wins and the curated skill " +
        "is skipped.",
    );
  });

  it("strips control characters from every untrusted segment", () => {
    // `.curated/` names come from an external Git repository or npm package,
    // and the tree path comes from a config file that can be committed, so an
    // escape sequence must not reach the terminal from any of them.
    const eraseLine = "\u001b[2K";
    const message = formatCuratedCaseCollisionWarning({
      artifactKind: "rule",
      entryNoun: "file",
      treeDirPath: `.rulesync${eraseLine}/rules`,
      curatedSpelling: `.curated/${eraseLine}shared.md`,
      localSpellings: [`${eraseLine}SHARED.md`, "Shared.md"],
    });

    expect(message).not.toContain("\u001b");
  });
});

describe("pickLastRootWithFile", () => {
  // `writeFileContent` is mocked at the top of this file, so these cases use
  // the statically imported node:fs/promises helpers instead — we need real
  // files on disk for the real `fileExists` reachable via the `...actual`
  // spread to observe them.
  it("returns the last root that has any of the candidate files", async () => {
    const { testDir: root, cleanup } = await setupTestDirectory();
    try {
      const rootA = `${root}/a`;
      const rootB = `${root}/b`;
      const rootC = `${root}/c`;
      await mkdir(rootA, { recursive: true });
      await mkdir(rootB, { recursive: true });
      await mkdir(rootC, { recursive: true });
      await writeFile(`${rootA}/mcp.jsonc`, "{}");
      await writeFile(`${rootB}/mcp.jsonc`, "{}");

      expect(
        await pickLastRootWithFile({
          inputRoots: [rootA, rootB, rootC],
          relativePaths: ["mcp.jsonc"],
          logger: createMockLogger(),
          artifactName: "The hooks file",
        }),
      ).toBe(rootB);
    } finally {
      await cleanup();
    }
  });

  it("logs which root replaced which when several roots provide the file", async () => {
    const { testDir: root, cleanup } = await setupTestDirectory();
    try {
      const rootA = `${root}/a`;
      const rootB = `${root}/b`;
      await mkdir(rootA, { recursive: true });
      await mkdir(rootB, { recursive: true });
      await writeFile(`${rootA}/mcp.jsonc`, "{}");
      await writeFile(`${rootB}/mcp.jsonc`, "{}");
      const logger = createMockLogger();

      await pickLastRootWithFile({
        inputRoots: [rootA, rootB],
        relativePaths: ["mcp.jsonc"],
        logger,
        artifactName: "The hooks file",
      });

      expect(logger.warn).toHaveBeenCalledWith(
        `The hooks file is provided by more than one input root; '${rootB}' replaces the whole file from '${rootA}'.`,
      );
    } finally {
      await cleanup();
    }
  });

  it("logs the same shadowing only once per logger", async () => {
    // `generate` builds one single-file processor per tool target and per
    // output root, and every one of them re-resolves the same roots, so the
    // warning must not be repeated for each target.
    const { testDir: root, cleanup } = await setupTestDirectory();
    try {
      const rootA = `${root}/a`;
      const rootB = `${root}/b`;
      await mkdir(rootA, { recursive: true });
      await mkdir(rootB, { recursive: true });
      await writeFile(`${rootA}/mcp.jsonc`, "{}");
      await writeFile(`${rootB}/mcp.jsonc`, "{}");
      const logger = createMockLogger();

      for (let i = 0; i < 3; i++) {
        await pickLastRootWithFile({
          inputRoots: [rootA, rootB],
          relativePaths: ["mcp.jsonc"],
          logger,
          artifactName: "The hooks file",
        });
      }

      expect(logger.warn).toHaveBeenCalledTimes(1);

      // A different run gets a fresh logger, so it is told about it again.
      const nextLogger = createMockLogger();
      await pickLastRootWithFile({
        inputRoots: [rootA, rootB],
        relativePaths: ["mcp.jsonc"],
        logger: nextLogger,
        artifactName: "The hooks file",
      });

      expect(nextLogger.warn).toHaveBeenCalledTimes(1);
    } finally {
      await cleanup();
    }
  });

  it("logs the shadowing again after the suppression is reset for the run", async () => {
    // `--watch` reuses one logger for every regeneration, so `generate` resets
    // the suppression per run to keep reporting the replacement.
    const { testDir: root, cleanup } = await setupTestDirectory();
    try {
      const rootA = `${root}/a`;
      const rootB = `${root}/b`;
      await mkdir(rootA, { recursive: true });
      await mkdir(rootB, { recursive: true });
      await writeFile(`${rootA}/mcp.jsonc`, "{}");
      await writeFile(`${rootB}/mcp.jsonc`, "{}");
      const logger = createMockLogger();

      const pick = () =>
        pickLastRootWithFile({
          inputRoots: [rootA, rootB],
          relativePaths: ["mcp.jsonc"],
          logger,
          artifactName: "The hooks file",
        });

      await pick();
      await pick();
      expect(logger.warn).toHaveBeenCalledTimes(1);

      resetRootShadowingWarnings({ logger });
      await pick();

      expect(logger.warn).toHaveBeenCalledTimes(2);
    } finally {
      await cleanup();
    }
  });

  it("does not log when only one root provides the file", async () => {
    const { testDir: root, cleanup } = await setupTestDirectory();
    try {
      const rootA = `${root}/a`;
      await mkdir(rootA, { recursive: true });
      await writeFile(`${rootA}/mcp.jsonc`, "{}");
      const logger = createMockLogger();

      await pickLastRootWithFile({
        inputRoots: [rootA, `${root}/b`],
        relativePaths: ["mcp.jsonc"],
        logger,
        artifactName: "The hooks file",
      });

      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  it("returns undefined when no root has any candidate", async () => {
    const { testDir: root, cleanup } = await setupTestDirectory();
    try {
      expect(
        await pickLastRootWithFile({
          inputRoots: [`${root}/a`, `${root}/b`],
          relativePaths: ["mcp.jsonc"],
          logger: createMockLogger(),
          artifactName: "The hooks file",
        }),
      ).toBeUndefined();
    } finally {
      await cleanup();
    }
  });
});
