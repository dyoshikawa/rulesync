import { execFileSync, spawn } from "node:child_process";
import { chmod, chown, link, lstat, mkdir, realpath, stat, symlink } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../constants/rulesync-paths.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import {
  addTrailingNewline,
  applyFileMode,
  createFileContent,
  assertDirectoryIfExists,
  assertLandingOutsideVcsMetadata,
  firstLinkBelowRoot,
  assertNoSymlinkBelowRoot,
  assertTreeContainsNoSymlinks,
  assertPathResolvesInsideRoot,
  assertWritablePathInsideRoot,
  checkPathTraversal,
  directoryExists,
  directoryExistsStrict,
  ensureDir,
  fileExists,
  fileExistsStrict,
  filterOutPathsInGitIgnoredDirectories,
  findFilesByGlobs,
  getFileSizeAndExecutableBit,
  getHomeDirectory,
  isFileNotFoundError,
  isPermissionError,
  isFileSystemError,
  isPathAbsent,
  isPresentButUnresolvable,
  isSameFileOnDisk,
  isSameInode,
  landingEntersVcsMetadata,
  listDirectoryEntryNames,
  listFileNames,
  listFilePathsRecursively,
  listSubdirectoryNames,
  PathOutsideRootError,
  posixRelativePathEscapesRoot,
  readFileBufferOrNull,
  readFileContentOrNull,
  readFileContent,
  relativeWriteLanding,
  removeDirectory,
  removeFile,
  removeTempDirectory,
  resolvedPathEscapesRoot,
  writablePathEscapesRoot,
  resolvedRelativePath,
  resolvePath,
  restoreMissingExecutableBit,
  runWithDirectoryRollback,
  sharedTrailingSegments,
  SymlinkRefusedError,
  toKebabCaseFilename,
  toPosixPath,
  tryRemoveDirectory,
  tryRemoveFile,
  removeFileOrThrow,
  validateOutputRoot,
  writeFileBuffer,
  writeFileContent,
  writeFileContentAtomic,
  writeLandingPath,
} from "./file.js";
import { withWriteLandingCache } from "./write-landing-cache.js";

const statOverride = vi.hoisted(() => ({
  current: undefined as
    | ((path: string, stats: any, options?: { bigint?: boolean }) => any)
    | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    stat: async (path: Parameters<typeof actual.stat>[0], options?: { bigint?: boolean }) => {
      const stats = await actual.stat(path, options as any);
      return statOverride.current ? statOverride.current(String(path), stats, options) : stats;
    },
  };
});

describe("file utilities", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  describe("applyFileMode and restoreMissingExecutableBit", () => {
    const skipOnWindows = it.skipIf(process.platform === "win32");

    skipOnWindows(
      "should apply a mode to a file and repair a stripped executable bit",
      async () => {
        const scriptPath = join(testDir, "run.sh");
        await writeFileContent(scriptPath, "#!/bin/sh\n");
        await chmod(scriptPath, 0o644);

        await applyFileMode(scriptPath, 0o755);
        expect((await stat(scriptPath)).mode & 0o777).toBe(0o755);

        await chmod(scriptPath, 0o644);
        await restoreMissingExecutableBit(scriptPath, 0o755);
        expect((await stat(scriptPath)).mode & 0o777).toBe(0o755);
      },
    );

    skipOnWindows("should report whether a file carries an execute bit", async () => {
      const scriptPath = join(testDir, "run.sh");
      await writeFileContent(scriptPath, "#!/bin/sh\n");
      await chmod(scriptPath, 0o644);
      expect(await getFileSizeAndExecutableBit(scriptPath)).toEqual({
        size: 10,
        executable: false,
      });

      await chmod(scriptPath, 0o755);
      expect(await getFileSizeAndExecutableBit(scriptPath)).toEqual({
        size: 10,
        executable: true,
      });
    });

    skipOnWindows("should leave a stricter executable mode alone", async () => {
      const scriptPath = join(testDir, "run.sh");
      await writeFileContent(scriptPath, "#!/bin/sh\n");
      await chmod(scriptPath, 0o700);

      await restoreMissingExecutableBit(scriptPath, 0o755);
      expect((await stat(scriptPath)).mode & 0o777).toBe(0o700);
    });

    skipOnWindows("should never change the target of a symbolic link", async () => {
      // A chmod that followed the link would land on a file Rulesync did not
      // write, possibly outside the output tree.
      const targetPath = join(testDir, "target.sh");
      const linkPath = join(testDir, "link.sh");
      await writeFileContent(targetPath, "#!/bin/sh\n");
      await chmod(targetPath, 0o644);
      await symlink(targetPath, linkPath);

      await applyFileMode(linkPath, 0o755);
      await restoreMissingExecutableBit(linkPath, 0o755);

      expect((await stat(targetPath)).mode & 0o777).toBe(0o644);
    });

    skipOnWindows(
      "should throw on a missing file only when applying, not when restoring",
      async () => {
        const missingPath = join(testDir, "missing.sh");

        await expect(applyFileMode(missingPath, 0o755)).rejects.toThrow();
        await expect(restoreMissingExecutableBit(missingPath, 0o755)).resolves.toBeUndefined();
      },
    );
  });

  describe("ensureDir", () => {
    it("should create directory if it doesn't exist", async () => {
      const dirPath = join(testDir, "newdir");

      await ensureDir(dirPath);

      expect(await directoryExists(dirPath)).toBe(true);
    });

    it("should not fail if directory already exists", async () => {
      const dirPath = join(testDir, "existingdir");
      await ensureDir(dirPath);

      await expect(ensureDir(dirPath)).resolves.toBeUndefined();
      expect(await directoryExists(dirPath)).toBe(true);
    });

    it.skipIf(process.platform === "win32")(
      "should fail with the error of mkdir() below a dangling link",
      async () => {
        await symlink("missing", join(testDir, "dangling"));
        const dirPath = join(testDir, "dangling", "child");
        const expected: unknown = await mkdir(dirPath, { recursive: true }).catch(
          (error: unknown) => error,
        );

        expect(expected).toBeInstanceOf(Error);
        await expect(ensureDir(dirPath)).rejects.toThrow(expected as Error);
      },
    );
  });

  describe.skipIf(process.platform === "win32")("safe writable paths", () => {
    describe("assertNoSymlinkBelowRoot", () => {
      it("should accept a path that does not exist yet", async () => {
        await expect(
          assertNoSymlinkBelowRoot({
            rootPath: testDir,
            targetPath: join(testDir, "a", "b", "c.md"),
          }),
        ).resolves.toBeUndefined();
      });

      it("should accept an existing regular file", async () => {
        await writeFileContent(join(testDir, "a", "b.md"), "x");
        await expect(
          assertNoSymlinkBelowRoot({ rootPath: testDir, targetPath: join(testDir, "a", "b.md") }),
        ).resolves.toBeUndefined();
      });

      it("should accept a root that is itself a symbolic link", async () => {
        const realRoot = join(testDir, "real");
        await ensureDir(realRoot);
        await symlink(realRoot, join(testDir, "linked"));
        await expect(
          assertNoSymlinkBelowRoot({
            rootPath: join(testDir, "linked"),
            targetPath: join(testDir, "linked", "a", "b.md"),
          }),
        ).resolves.toBeUndefined();
      });

      it("should refuse a target that is a symbolic link staying inside the root", async () => {
        await writeFileContent(join(testDir, ".git", "config"), "[core]");
        await ensureDir(join(testDir, "skills", "s"));
        await symlink("../../.git/config", join(testDir, "skills", "s", "config"));
        await expect(
          assertNoSymlinkBelowRoot({
            rootPath: testDir,
            targetPath: join(testDir, "skills", "s", "config"),
          }),
        ).rejects.toThrow(SymlinkRefusedError);
      });

      it("should refuse a symlinked directory on the way to the target", async () => {
        await ensureDir(join(testDir, ".git"));
        await symlink(".git", join(testDir, "skills"));
        await expect(
          assertNoSymlinkBelowRoot({
            rootPath: testDir,
            targetPath: join(testDir, "skills", "s", "SKILL.md"),
          }),
        ).rejects.toThrow(/Refusing to follow a symbolic link/);
      });

      it("should refuse a dangling symbolic link", async () => {
        await symlink("missing", join(testDir, "dangling"));
        await expect(
          assertNoSymlinkBelowRoot({ rootPath: testDir, targetPath: join(testDir, "dangling") }),
        ).rejects.toThrow(PathOutsideRootError);
      });

      it("should refuse a target outside the root or the root itself", async () => {
        await expect(
          assertNoSymlinkBelowRoot({ rootPath: testDir, targetPath: join(testDir, "..", "x") }),
        ).rejects.toThrow(PathOutsideRootError);
        await expect(
          assertNoSymlinkBelowRoot({ rootPath: testDir, targetPath: testDir }),
        ).rejects.toThrow(PathOutsideRootError);
      });
    });

    describe("assertPathResolvesInsideRoot", () => {
      it("should accept a path that does not exist yet", async () => {
        await expect(
          assertPathResolvesInsideRoot({
            rootPath: testDir,
            targetPath: join(testDir, "a", "b", "c.md"),
          }),
        ).resolves.toBeUndefined();
      });

      it("should accept any path under a root that does not exist yet", async () => {
        await expect(
          assertPathResolvesInsideRoot({
            rootPath: join(testDir, "missing-root"),
            targetPath: join(testDir, "missing-root", "a", "b.md"),
          }),
        ).resolves.toBeUndefined();
      });

      it("should reject a root that is a dangling symbolic link", async () => {
        const linkedRoot = join(testDir, "linked-root");
        await symlink(join(testDir, "missing", "target"), linkedRoot);

        await expect(
          assertPathResolvesInsideRoot({
            rootPath: linkedRoot,
            targetPath: join(linkedRoot, "a.md"),
          }),
        ).rejects.toThrow("dangling symbolic link");
      });

      it("should accept a symbolic link that resolves inside the root", async () => {
        const sharedDir = join(testDir, "shared");
        await ensureDir(sharedDir);
        await symlink(sharedDir, join(testDir, "linked"));

        await expect(
          assertPathResolvesInsideRoot({
            rootPath: testDir,
            targetPath: join(testDir, "linked", "nested", "file.md"),
          }),
        ).resolves.toBeUndefined();
      });

      it("should reject an ancestor symbolic link that resolves outside the root", async () => {
        const rootDir = join(testDir, "project");
        const outsideDir = join(testDir, "outside");
        await ensureDir(rootDir);
        await ensureDir(outsideDir);
        await symlink(outsideDir, join(rootDir, "linked"));

        await expect(
          assertPathResolvesInsideRoot({
            rootPath: rootDir,
            targetPath: join(rootDir, "linked", "nested", "file.md"),
          }),
        ).rejects.toThrow("resolves outside");
      });

      it("should reject an existing file link that resolves outside the root", async () => {
        const rootDir = join(testDir, "project");
        const outsideFile = join(testDir, "outside.md");
        await ensureDir(rootDir);
        await writeFileContent(outsideFile, "secret");
        await symlink(outsideFile, join(rootDir, "linked.md"));

        await expect(
          assertPathResolvesInsideRoot({
            rootPath: rootDir,
            targetPath: join(rootDir, "linked.md"),
          }),
        ).rejects.toThrow("resolves outside");
      });

      it("should reject a dangling symbolic link", async () => {
        const rootDir = join(testDir, "project");
        await ensureDir(rootDir);
        await symlink(join(testDir, "missing", "dir"), join(rootDir, "dangling"));

        await expect(
          assertPathResolvesInsideRoot({
            rootPath: rootDir,
            targetPath: join(rootDir, "dangling", "file.md"),
          }),
        ).rejects.toThrow("dangling symbolic link");
      });

      it("should throw PathOutsideRootError only for a link that escapes the root", async () => {
        const rootDir = join(testDir, "project");
        const outsideDir = join(testDir, "outside");
        await ensureDir(rootDir);
        await ensureDir(outsideDir);
        await symlink(outsideDir, join(rootDir, "linked"));
        await symlink(join(testDir, "missing"), join(rootDir, "dangling"));
        await symlink("loop", join(rootDir, "loop"));

        await expect(
          assertPathResolvesInsideRoot({ rootPath: rootDir, targetPath: join(rootDir, "linked") }),
        ).rejects.toBeInstanceOf(PathOutsideRootError);
        await expect(
          assertPathResolvesInsideRoot({
            rootPath: rootDir,
            targetPath: join(rootDir, "dangling", "file.md"),
          }),
        ).rejects.toBeInstanceOf(PathOutsideRootError);
        const loopError = await assertPathResolvesInsideRoot({
          rootPath: rootDir,
          targetPath: join(rootDir, "loop", "file.md"),
        }).catch((error: unknown) => error);
        expect(loopError).not.toBeInstanceOf(PathOutsideRootError);
        expect(loopError).toMatchObject({ code: "ELOOP" });
      });
    });

    it("should reject a curated directory that is a symbolic link", async () => {
      const actualDir = join(testDir, "actual");
      const linkedDir = join(testDir, "linked");
      await ensureDir(actualDir);
      await symlink(actualDir, linkedDir);

      await expect(
        assertWritablePathInsideRoot({ rootPath: testDir, targetPath: linkedDir }),
      ).rejects.toThrow("Refusing to write through a symbolic link");
    });

    it("should reject a symbolic link in a writable path's ancestor", async () => {
      const actualDir = join(testDir, "actual");
      const linkedDir = join(testDir, "linked");
      await ensureDir(actualDir);
      await symlink(actualDir, linkedDir);

      await expect(
        assertWritablePathInsideRoot({
          rootPath: testDir,
          targetPath: join(linkedDir, "nested", "rules"),
        }),
      ).rejects.toThrow("Refusing to write through a symbolic link");
    });

    it("should reject a symbolic link nested in a writable tree", async () => {
      const treeDir = join(testDir, "tree");
      const actualFile = join(testDir, "actual.md");
      await ensureDir(treeDir);
      await writeFileContent(actualFile, "content");
      await symlink(actualFile, join(treeDir, "linked.md"));

      await expect(assertTreeContainsNoSymlinks(treeDir)).rejects.toThrow(
        "tree containing a symbolic link",
      );
    });

    it("should reject a file where a writable directory is expected", async () => {
      const filePath = join(testDir, "not-a-directory");
      await writeFileContent(filePath, "content");

      await expect(assertDirectoryIfExists(filePath)).rejects.toThrow("Expected a directory");
    });
  });

  describe("runWithDirectoryRollback", () => {
    it("should restore all directories when an action fails", async () => {
      const skillsDir = join(testDir, "curated-skills");
      const rulesDir = join(testDir, "curated-rules");
      const oldSkillPath = join(skillsDir, "old", "SKILL.md");
      const oldRulePath = join(rulesDir, "old.md");
      await writeFileContent(oldSkillPath, "old skill");
      await writeFileContent(oldRulePath, "old rule");

      await expect(
        runWithDirectoryRollback({
          directoryPaths: [skillsDir, rulesDir],
          action: async () => {
            await removeDirectory(skillsDir);
            await removeDirectory(rulesDir);
            await writeFileContent(join(skillsDir, "new", "SKILL.md"), "new skill");
            await writeFileContent(join(rulesDir, "new.md"), "new rule");
            throw new Error("source failed");
          },
        }),
      ).rejects.toThrow("source failed");

      expect(await readFileContent(oldSkillPath)).toBe("old skill");
      expect(await readFileContent(oldRulePath)).toBe("old rule");
      expect(await fileExists(join(skillsDir, "new", "SKILL.md"))).toBe(false);
      expect(await fileExists(join(rulesDir, "new.md"))).toBe(false);
    });

    it("should preserve the backup when rollback also fails", async () => {
      const parentPath = join(testDir, "blocked-parent");
      const curatedDir = join(parentPath, "curated");
      await writeFileContent(join(curatedDir, "old.md"), "old content");

      let caughtError: unknown;
      try {
        await runWithDirectoryRollback({
          directoryPaths: [curatedDir],
          action: async () => {
            await removeDirectory(parentPath);
            await writeFileContent(parentPath, "blocking file");
            throw new Error("source failed");
          },
        });
      } catch (error) {
        caughtError = error;
      }

      expect(caughtError).toBeInstanceOf(AggregateError);
      const backupPath = (caughtError as Error).message.match(/Backup preserved at (.+)\.$/)?.[1];
      expect(backupPath).toBeDefined();
      expect(await directoryExists(backupPath!)).toBe(true);
      await removeTempDirectory(backupPath!);
    });
  });

  describe("toPosixPath", () => {
    it.each([
      ["backslashes to forward slashes", "packages\\shared\\nested", "packages/shared/nested"],
      ["already POSIX path unchanged", "packages/shared/nested", "packages/shared/nested"],
      ["mixed separators", "packages/shared\\nested", "packages/shared/nested"],
      ["consecutive backslashes", "packages\\\\shared", "packages//shared"],
      ["empty string", "", ""],
      ["single backslash", "\\", "/"],
      ["root-like path", "\\packages\\shared", "/packages/shared"],
    ])("should convert %s", (_label, input, expected) => {
      expect(toPosixPath(input)).toBe(expected);
    });
  });

  describe("sharedTrailingSegments", () => {
    it("should count the segments a Windows-style path shares with its posix identity", () => {
      // The identity `realpath` returns is rewritten to posix separators; the
      // candidate is spelled the way the platform reported it. Splitting both
      // on either separator is what lets the two compare on Windows without a
      // rewrite of the candidate first. This pins that both sides are split on
      // both separators: it fails if `splitPathSegments` narrows to one.
      expect(sharedTrailingSegments("C:\\proj\\zzz\\x.md", "C:/proj/zzz/x.md")).toBe(4);
      expect(sharedTrailingSegments("C:\\proj\\aaa\\x.md", "C:/proj/zzz/x.md")).toBe(1);
    });

    it("should split a backslash inside a name the same way on both sides", () => {
      // On a posix platform a backslash is an ordinary character, and neither
      // side is rewritten: the count stays symmetric because both are split on
      // it alike, so a path that walked through no link still shares everything.
      expect(sharedTrailingSegments("/proj/a\\b/x.md", "/proj/a\\b/x.md")).toBe(5);
      expect(sharedTrailingSegments("/proj/aaa/x.md", "/proj/a\\b/x.md")).toBe(1);
    });
  });

  describe("addTrailingNewline", () => {
    it("should add newline to content without trailing newline", () => {
      const result = addTrailingNewline("content");
      expect(result).toBe("content\n");
    });

    it("should keep single newline if already present", () => {
      const result = addTrailingNewline("content\n");
      expect(result).toBe("content\n");
    });

    it("should reduce multiple trailing newlines to one", () => {
      const result = addTrailingNewline("content\n\n\n");
      expect(result).toBe("content\n");
    });

    it("should handle empty string", () => {
      const result = addTrailingNewline("");
      expect(result).toBe("\n");
    });

    it("should remove trailing spaces and tabs before newline", () => {
      const result = addTrailingNewline("content  \t  ");
      expect(result).toBe("content\n");
    });

    it("should handle content with mixed trailing whitespace", () => {
      const result = addTrailingNewline("content \n \t\n");
      expect(result).toBe("content\n");
    });

    it("should handle Windows line endings", () => {
      const result = addTrailingNewline("content\r\n");
      expect(result).toBe("content\n");
    });

    it("should normalize Windows line endings throughout the content", () => {
      const result = addTrailingNewline("line1\r\nline2\r\nline3\r\n");
      expect(result).toBe("line1\nline2\nline3\n");
    });

    it("should normalize standalone carriage returns", () => {
      const result = addTrailingNewline("line1\rline2\r");
      expect(result).toBe("line1\nline2\n");
    });

    it("should handle multiple lines with trailing whitespace", () => {
      const result = addTrailingNewline("line1\nline2  \t");
      expect(result).toBe("line1\nline2\n");
    });
  });

  describe("resolvePath", () => {
    it("should return path as-is when no outputRoot provided", () => {
      const path = "some/path";
      expect(resolvePath(path)).toBe(path);
    });

    it("should resolve relative path correctly", () => {
      const resolved = resolvePath("subdir/file.txt", testDir);
      expect(resolved).toBe(resolve(testDir, "subdir/file.txt"));
    });

    it("should prevent path traversal attacks", () => {
      expect(() => resolvePath("../../../etc/passwd", testDir)).toThrow("Path traversal detected");
      expect(() => resolvePath("../outside", testDir)).toThrow("Path traversal detected");
    });

    it("should handle absolute paths safely", () => {
      const absolutePath = join(testDir, "safe", "path");
      const resolved = resolvePath(absolutePath, testDir);
      expect(resolved).toBe(resolve(testDir, absolutePath));
    });
  });

  describe("directoryExists", () => {
    it("should return true for existing directory", async () => {
      expect(await directoryExists(testDir)).toBe(true);
    });

    it("should return false for non-existent directory", async () => {
      expect(await directoryExists(join(testDir, "nonexistent"))).toBe(false);
    });

    it("should return false for a file (not directory)", async () => {
      const filePath = join(testDir, "file.txt");
      await writeFileContent(filePath, "content");

      expect(await directoryExists(filePath)).toBe(false);
    });
  });

  it("should let timers run while one lookup after another is awaited", async () => {
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 1);
    const until = performance.now() + 100;
    try {
      while (performance.now() < until) await fileExists(testDir);
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThanOrEqual(3);
  });

  describe("file operations", () => {
    describe("readFileContent and writeFileContent", () => {
      let testFilePath: string;
      const testContent = "Hello, World!\nLine 2\n";

      beforeEach(() => {
        testFilePath = join(testDir, "nested", "file.txt");
      });

      it("should write and read file content correctly", async () => {
        await writeFileContent(testFilePath, testContent);

        const content = await readFileContent(testFilePath);
        expect(content).toBe(testContent);
      });

      it("should create nested directories when writing", async () => {
        await writeFileContent(testFilePath, testContent);

        expect(await directoryExists(join(testDir, "nested"))).toBe(true);
        expect(await fileExists(testFilePath)).toBe(true);
      });

      it("should write and read a file too large for a synchronous call", async () => {
        const content = "é".repeat(1024 * 1024 + 1);
        await writeFileContent(testFilePath, content);
        expect((await readFileContent(testFilePath)) === content).toBe(true);

        await writeFileContent(testFilePath, testContent);
        expect(await readFileContent(testFilePath)).toBe(testContent);
      });

      it("should read an empty file, and write over it", async () => {
        await writeFileContent(testFilePath, "");
        expect(await readFileContent(testFilePath)).toBe("");
        await writeFileContent(testFilePath, testContent);
        expect(await readFileContent(testFilePath)).toBe(testContent);
      });

      it.runIf(process.platform === "linux")(
        "should read a file of /proc, which reports no size",
        async () => {
          expect(await readFileContent("/proc/self/stat")).toContain(`${process.pid} (`);
        },
      );

      // A read or write that blocks the process would still finish here, once the
      // other end of the FIFO opens, but with no timer run by then.
      describe.skipIf(process.platform === "win32")("on a FIFO", () => {
        const runWithTimer = async <T>(operation: () => Promise<T>) => {
          let timerRan = false;
          const timer = setTimeout(() => (timerRan = true), 10);
          const result = await operation();
          clearTimeout(timer);
          return { result, timerRan };
        };
        const openOtherEndLater = (script: string) =>
          spawn("sh", ["-c", `sleep 0.3; ${script}`], { cwd: testDir, stdio: "ignore" });

        beforeEach(() => {
          execFileSync("mkfifo", [join(testDir, "fifo")]);
        });

        it("should keep the process running while it waits for a writer", async () => {
          openOtherEndLater("printf late > fifo");
          const { result, timerRan } = await runWithTimer(() =>
            readFileContent(join(testDir, "fifo")),
          );
          expect({ result, timerRan }).toEqual({ result: "late", timerRan: true });
        });

        it("should keep the process running while it waits for a reader", async () => {
          const reader = openOtherEndLater("cat fifo > received");
          const closed = new Promise((onClosed) => reader.on("close", onClosed));
          const { timerRan } = await runWithTimer(() =>
            writeFileContent(join(testDir, "fifo"), "text"),
          );
          await closed;
          expect(timerRan).toBe(true);
          expect(await readFileContent(join(testDir, "received"))).toBe("text");
        });
      });
    });

    describe("readFileBufferOrNull", () => {
      it("should return null when the file does not exist", async () => {
        expect(await readFileBufferOrNull(join(testDir, "missing", "file.bin"))).toBeNull();
      });

      it("should return the exact bytes of an existing file", async () => {
        const filePath = join(testDir, "binary.bin");
        const fileBuffer = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01, 0xfe]);
        await writeFileBuffer(filePath, fileBuffer);

        const result = await readFileBufferOrNull(filePath);

        expect(result).not.toBeNull();
        expect(result?.equals(fileBuffer)).toBe(true);
      });

      it("should return null when an ancestor of the path is a file", async () => {
        const filePath = join(testDir, "plain.txt");
        await writeFileContent(filePath, "content");

        expect(await readFileBufferOrNull(join(filePath, "child.bin"))).toBeNull();
      });

      it("should throw the read error when the path is a directory", async () => {
        await ensureDir(join(testDir, "a-directory"));

        await expect(readFileBufferOrNull(join(testDir, "a-directory"))).rejects.toThrow(/EISDIR/);
      });
    });

    describe("readFileContentOrNull", () => {
      it("should return null when the file does not exist", async () => {
        expect(await readFileContentOrNull(join(testDir, "missing", "file.md"))).toBeNull();
      });

      it("should return the content of an existing file", async () => {
        const filePath = join(testDir, "existing.md");
        await writeFileContent(filePath, "# Title\n");

        expect(await readFileContentOrNull(filePath)).toBe("# Title\n");
      });

      it("should return null when an ancestor of the path is a file", async () => {
        const filePath = join(testDir, "plain.md");
        await writeFileContent(filePath, "content");

        expect(await readFileContentOrNull(join(filePath, "child.md"))).toBeNull();
      });

      it("should throw the read error when the path is a directory", async () => {
        await ensureDir(join(testDir, "another-directory"));

        await expect(readFileContentOrNull(join(testDir, "another-directory"))).rejects.toThrow(
          /EISDIR/,
        );
      });
    });

    describe("filterOutPathsInGitIgnoredDirectories", () => {
      it("should drop files inside an ignored directory but keep the rest", async () => {
        await writeFileContent(join(testDir, ".gitignore"), "vendored/\n");
        const kept = join(testDir, "packages", "api", "AGENTS.md");
        const dropped = join(testDir, "vendored", "dep", "AGENTS.md");
        await writeFileContent(kept, "keep");
        await writeFileContent(dropped, "drop");

        expect(
          filterOutPathsInGitIgnoredDirectories({ rootDir: testDir, filePaths: [kept, dropped] }),
        ).toEqual([kept]);
      });

      it("should ignore a rule that matches the files themselves", async () => {
        // `rulesync gitignore` writes `**/AGENTS.md` for its own output; testing
        // the files rather than their directories would disable every scan.
        await writeFileContent(join(testDir, ".gitignore"), "**/AGENTS.md\n");
        const filePath = join(testDir, "packages", "api", "AGENTS.md");
        await writeFileContent(filePath, "keep");

        expect(
          filterOutPathsInGitIgnoredDirectories({ rootDir: testDir, filePaths: [filePath] }),
        ).toEqual([filePath]);
      });

      it("should skip testing only the owned directory's last segment", async () => {
        // `rulesync gitignore` writes `**/.trae/rules/` for Trae's output, whose
        // per-subdirectory copies are what the Trae nested scan discovers.
        await writeFileContent(
          join(testDir, ".gitignore"),
          "**/.trae/rules/\nvendored/\nignored/.trae/\n",
        );
        const kept = join(testDir, "packages", "api", ".trae", "rules", "sub", "api.md");
        const dropped = join(testDir, "vendored", "dep", ".trae", "rules", "dep.md");
        // The user's own rule on `<dir>/.trae/` still applies.
        const droppedTrae = join(testDir, "ignored", ".trae", "rules", "x.md");
        await writeFileContent(kept, "keep");
        await writeFileContent(dropped, "drop");
        await writeFileContent(droppedTrae, "drop");

        expect(
          filterOutPathsInGitIgnoredDirectories({
            rootDir: testDir,
            filePaths: [kept, dropped, droppedTrae],
            ownedDirPath: join(".trae", "rules"),
          }),
        ).toEqual([kept]);
        expect(
          filterOutPathsInGitIgnoredDirectories({ rootDir: testDir, filePaths: [kept, dropped] }),
        ).toEqual([]);
      });

      it("should not recurse forever for a path outside the root", () => {
        // `dirname("/")` is `"/"`, so walking ancestors would not terminate.
        expect(
          filterOutPathsInGitIgnoredDirectories({
            rootDir: join(testDir, "nested"),
            filePaths: ["/etc/hostname"],
          }),
        ).toEqual(["/etc/hostname"]);
      });

      it("should not consult the .gitignore of a parent repository", async () => {
        // The scans honour only the `.gitignore` files at and below `rootDir`,
        // so a project kept inside a directory its parent repository ignores
        // still has its nested files found.
        const repoDir = join(testDir, "repo");
        await ensureDir(join(repoDir, ".git"));
        await writeFileContent(join(repoDir, ".gitignore"), "scratch/\nvendored/\n");
        const rootDir = join(repoDir, "scratch", "project");
        const kept = join(rootDir, "packages", "api", "AGENTS.md");
        const keptVendored = join(rootDir, "vendored", "dep", "AGENTS.md");
        await writeFileContent(kept, "keep");
        await writeFileContent(keptVendored, "keep");

        expect(
          filterOutPathsInGitIgnoredDirectories({ rootDir, filePaths: [kept, keptVendored] }),
        ).toEqual([kept, keptVendored]);
      });

      it("should honour a negation that re-includes an ignored directory", async () => {
        await writeFileContent(join(testDir, ".gitignore"), "build*/\n!build-keep/\n");
        const kept = join(testDir, "build-keep", "AGENTS.md");
        const dropped = join(testDir, "build-out", "AGENTS.md");
        await writeFileContent(kept, "keep");
        await writeFileContent(dropped, "drop");

        expect(
          filterOutPathsInGitIgnoredDirectories({ rootDir: testDir, filePaths: [kept, dropped] }),
        ).toEqual([kept]);
      });

      it("should anchor a nested .gitignore's rule to its own directory", async () => {
        // `/gen/` in `packages/api/.gitignore` names `packages/api/gen` only.
        await writeFileContent(join(testDir, "packages", "api", ".gitignore"), "/gen/\n");
        const dropped = join(testDir, "packages", "api", "gen", "AGENTS.md");
        const keptDeeper = join(testDir, "packages", "api", "src", "gen", "AGENTS.md");
        const keptElsewhere = join(testDir, "packages", "web", "gen", "AGENTS.md");
        await writeFileContent(dropped, "drop");
        await writeFileContent(keptDeeper, "keep");
        await writeFileContent(keptElsewhere, "keep");

        expect(
          filterOutPathsInGitIgnoredDirectories({
            rootDir: testDir,
            filePaths: [dropped, keptDeeper, keptElsewhere],
          }),
        ).toEqual([keptDeeper, keptElsewhere]);
      });

      it("should keep everything when the project has no ignore rules", async () => {
        const filePath = join(testDir, "packages", "api", "AGENTS.md");
        await writeFileContent(filePath, "keep");

        expect(
          filterOutPathsInGitIgnoredDirectories({ rootDir: testDir, filePaths: [filePath] }),
        ).toEqual([filePath]);
      });

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "should warn about an unreadable .gitignore that suppressErrors skips",
        async () => {
          const gitignorePath = join(testDir, "packages", "api", ".gitignore");
          await writeFileContent(gitignorePath, "/gen/\n");
          const filePath = join(testDir, "packages", "api", "gen", "AGENTS.md");
          await writeFileContent(filePath, "keep");
          await chmod(gitignorePath, 0o000);
          const logger = createMockLogger();
          try {
            expect(
              filterOutPathsInGitIgnoredDirectories({
                rootDir: testDir,
                filePaths: [filePath],
                suppressErrors: true,
                logger,
              }),
            ).toEqual([filePath]);
          } finally {
            await chmod(gitignorePath, 0o644);
          }

          expect(logger.warn).toHaveBeenCalledTimes(1);
          expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining(
              'Could not read "packages/api/.gitignore", so its ignore rules were not applied',
            ),
          );
          expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("EACCES"));
        },
      );

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "should keep the unreadable .gitignore warning on one line",
        async () => {
          // The error names the absolute path, so a line feed in a directory
          // name would otherwise start a forged line of its own.
          const gitignorePath = join(testDir, "a\nWARN forged", ".gitignore");
          await writeFileContent(gitignorePath, "/gen/\n");
          const filePath = join(testDir, "a\nWARN forged", "gen", "AGENTS.md");
          await writeFileContent(filePath, "keep");
          await chmod(gitignorePath, 0o000);
          const logger = createMockLogger();
          try {
            filterOutPathsInGitIgnoredDirectories({
              rootDir: testDir,
              filePaths: [filePath],
              suppressErrors: true,
              logger,
            });
          } finally {
            await chmod(gitignorePath, 0o644);
          }

          expect(logger.warn).toHaveBeenCalledTimes(1);
          expect(logger.warn.mock.calls[0]?.[0]).not.toContain("\n");
        },
      );

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "should not warn about an unreadable .gitignore inside an ignored directory",
        async () => {
          // Neither git nor this filter reads a `.gitignore` below an ignored
          // directory, so this one, above the dropped file, changes nothing.
          await writeFileContent(join(testDir, ".gitignore"), "vendored/\n");
          const gitignorePath = join(testDir, "vendored", "dep", ".gitignore");
          await writeFileContent(gitignorePath, "*\n");
          const kept = join(testDir, "packages", "api", "AGENTS.md");
          const dropped = join(testDir, "vendored", "dep", "sub", "AGENTS.md");
          await writeFileContent(kept, "keep");
          await writeFileContent(dropped, "drop");
          await chmod(gitignorePath, 0o000);
          const logger = createMockLogger();
          try {
            expect(
              filterOutPathsInGitIgnoredDirectories({
                rootDir: testDir,
                filePaths: [kept, dropped],
                suppressErrors: true,
                logger,
              }),
            ).toEqual([kept]);
          } finally {
            await chmod(gitignorePath, 0o644);
          }

          expect(logger.warn).not.toHaveBeenCalled();
        },
      );

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "should not warn about the unreadable .gitignore of a tested directory itself",
        async () => {
          // A `.gitignore` covers what is below its directory, never the
          // directory itself, so it cannot change whether that is ignored.
          const ownGitignore = join(testDir, "packages", "api", ".gitignore");
          const ownedGitignore = join(testDir, "pkg", ".trae", ".gitignore");
          await writeFileContent(ownGitignore, "*\n");
          await writeFileContent(ownedGitignore, "*\n");
          const kept = join(testDir, "packages", "api", "AGENTS.md");
          const keptTrae = join(testDir, "pkg", ".trae", "rules", "x.md");
          await writeFileContent(kept, "keep");
          await writeFileContent(keptTrae, "keep");
          await chmod(ownGitignore, 0o000);
          await chmod(ownedGitignore, 0o000);
          const logger = createMockLogger();
          try {
            expect(
              filterOutPathsInGitIgnoredDirectories({
                rootDir: testDir,
                filePaths: [kept, keptTrae],
                ownedDirPath: join(".trae", "rules"),
                suppressErrors: true,
                logger,
              }),
            ).toEqual([kept, keptTrae]);
          } finally {
            await chmod(ownGitignore, 0o644);
            await chmod(ownedGitignore, 0o644);
          }

          expect(logger.warn).not.toHaveBeenCalled();
        },
      );
    });

    describe("fileExists", () => {
      it("should return true for existing file", async () => {
        const filePath = join(testDir, "exists.txt");
        await writeFileContent(filePath, "content");

        expect(await fileExists(filePath)).toBe(true);
      });

      it("should return false for non-existent file", async () => {
        expect(await fileExists(join(testDir, "nonexistent.txt"))).toBe(false);
      });

      it("should return true for directory", async () => {
        expect(await fileExists(testDir)).toBe(true);
      });
    });

    describe("isFileNotFoundError", () => {
      it("should recognize an ENOENT error", async () => {
        const error = await readFileContent(join(testDir, "nonexistent.txt")).catch(
          (caught: unknown) => caught,
        );

        expect(isFileNotFoundError(error)).toBe(true);
      });

      it("should recognize an ENOENT error wrapped as a cause", () => {
        const enoent = Object.assign(new Error("ENOENT"), { code: "ENOENT" });

        expect(isFileNotFoundError(new Error("failed to read", { cause: enoent }))).toBe(true);
      });

      it("should reject errors that are not about a missing path", () => {
        expect(isFileNotFoundError(new Error("invalid schema"))).toBe(false);
        expect(isFileNotFoundError(Object.assign(new Error("denied"), { code: "EACCES" }))).toBe(
          false,
        );
        expect(isFileNotFoundError("ENOENT")).toBe(false);
        expect(isFileNotFoundError(undefined)).toBe(false);
      });
    });

    describe("isPermissionError", () => {
      it("should recognize EACCES and EPERM, also wrapped as a cause", () => {
        const eacces = Object.assign(new Error("denied"), { code: "EACCES" });
        const eperm = Object.assign(new Error("not permitted"), { code: "EPERM" });

        expect(isPermissionError(eacces)).toBe(true);
        expect(isPermissionError(eperm)).toBe(true);
        expect(isPermissionError(new Error("failed to read", { cause: eacces }))).toBe(true);
      });

      it("should reject errors that are not about permissions", () => {
        expect(isPermissionError(Object.assign(new Error("loop"), { code: "ELOOP" }))).toBe(false);
        expect(isPermissionError(Object.assign(new Error("missing"), { code: "ENOENT" }))).toBe(
          false,
        );
        expect(isPermissionError("EACCES")).toBe(false);
        expect(isPermissionError(undefined)).toBe(false);
      });
    });

    describe("isSameFileOnDisk", () => {
      it("should tell one file under two names from two files and from a missing name", async () => {
        const existingPath = join(testDir, "reviewer.toml");
        await writeFileContent(existingPath, "a\n");
        await link(existingPath, join(testDir, "linked.toml"));
        await writeFileContent(join(testDir, "other.toml"), "b\n");

        expect(
          await isSameFileOnDisk({ existingPath, otherPath: join(testDir, "linked.toml") }),
        ).toBe(true);
        expect(
          await isSameFileOnDisk({ existingPath, otherPath: join(testDir, "other.toml") }),
        ).toBe(false);
        expect(
          await isSameFileOnDisk({ existingPath, otherPath: join(testDir, "missing.toml") }),
        ).toBe(false);
      });

      it("should not tell when the existing file is gone", async () => {
        expect(
          await isSameFileOnDisk({
            existingPath: join(testDir, "missing.toml"),
            otherPath: join(testDir, "other.toml"),
          }),
        ).toBeUndefined();
      });
    });
  });

  describe("directory listing", () => {
    describe("listDirectoryEntryNames", () => {
      beforeEach(async () => {
        await writeFileContent(join(testDir, "file1.txt"), "content1");
        await writeFileContent(join(testDir, "file2.md"), "content2");
        await ensureDir(join(testDir, "subdir"));
      });

      it("should list files and directories", async () => {
        const files = await listDirectoryEntryNames(testDir);

        expect(files).toContain("file1.txt");
        expect(files).toContain("file2.md");
        expect(files).toContain("subdir");
        expect(files).toHaveLength(3);
      });

      it("should return empty array for non-existent directory", async () => {
        const files = await listDirectoryEntryNames(join(testDir, "nonexistent"));
        expect(files).toEqual([]);
      });
    });

    describe("listSubdirectoryNames and listFileNames", () => {
      it("should keep a name containing a backslash", async () => {
        // Read as a separator, the backslash would turn the name into
        // `back/slash`, whose basename names nothing on disk.
        await ensureDir(join(testDir, "back\\slash"));
        await ensureDir(join(testDir, "plain"));
        await writeFileContent(join(testDir, "back\\slash.md"), "content");

        expect(await listSubdirectoryNames(testDir)).toEqual(["back\\slash", "plain"]);
        expect(await listFileNames(testDir)).toEqual(["back\\slash.md"]);
      });

      it("should follow a symbolic link to a directory by default", async () => {
        const shared = join(testDir, "outside", "shared");
        await ensureDir(shared);
        const root = join(testDir, "root");
        await ensureDir(root);
        await symlink(shared, join(root, "linked"));

        expect(await listSubdirectoryNames(root)).toEqual(["linked"]);
      });

      it("should leave a symbolic link out when told not to follow", async () => {
        const shared = join(testDir, "outside", "shared");
        await ensureDir(shared);
        const root = join(testDir, "root");
        await ensureDir(root);
        await symlink(shared, join(root, "linked"));
        await ensureDir(join(root, "real"));

        expect(await listSubdirectoryNames(root, { followSymbolicLinks: false })).toEqual(["real"]);
      });

      it("should leave out a link that leads nowhere", async () => {
        const root = join(testDir, "root");
        await ensureDir(root);
        await symlink(join(testDir, "gone"), join(root, "dangling"));

        expect(await listSubdirectoryNames(root)).toEqual([]);
        expect(await listFileNames(root)).toEqual([]);
      });

      it("should follow a symbolic link to a file by default and not when told not to", async () => {
        const root = join(testDir, "root");
        await writeFileContent(join(testDir, "outside", "shared.md"), "content");
        await writeFileContent(join(root, "real.md"), "content");
        await symlink(join(testDir, "outside", "shared.md"), join(root, "linked.md"));

        expect(await listFileNames(root)).toEqual(["linked.md", "real.md"]);
        expect(await listFileNames(root, { followSymbolicLinks: false })).toEqual(["real.md"]);
      });

      it.skipIf(process.platform === "win32")(
        "should report every name a file is reachable under by default",
        async () => {
          const root = join(testDir, "root");
          await writeFileContent(join(root, "shared", "base.md"), "content");
          await symlink(join(root, "shared", "base.md"), join(root, "alias.md"));

          expect(await listFilePathsRecursively(root)).toEqual([
            "alias.md",
            join("shared", "base.md"),
          ]);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should keep one name per file when asked to deduplicate by identity",
        async () => {
          // The same choice the glob makes: the name that walked through no link
          // represents the file, so both agree on the name it has.
          const root = join(testDir, "root");
          await writeFileContent(join(root, "shared", "base.md"), "content");
          await symlink(join(root, "shared", "base.md"), join(root, "alias.md"));

          expect(await listFilePathsRecursively(root, { deduplicateByFileIdentity: true })).toEqual(
            [join("shared", "base.md")],
          );
        },
      );

      it.skipIf(process.platform === "win32")(
        "should keep the same name the glob keeps when the alias is the nested one",
        async () => {
          // The mirror of the case above: the real file is at the top of the walk
          // and the alias is nested. The name has to be the real one either way,
          // or the set of names disagrees with the set the loader's glob builds.
          const root = join(testDir, "root");
          await writeFileContent(join(root, "coding.md"), "content");
          await ensureDir(join(root, "aaa"));
          await symlink(join(root, "coding.md"), join(root, "aaa", "coding.md"));

          expect(await listFilePathsRecursively(root, { deduplicateByFileIdentity: true })).toEqual(
            ["coding.md"],
          );
        },
      );

      it.skipIf(process.platform === "win32")(
        "should keep a directory whose name holds a backslash apart from the path it reads like",
        async () => {
          // A backslash is an ordinary character in a posix name, so `a\\b` and
          // `a/b` are two different directories. Rewriting the separator while
          // taking a file's identity folds them together, and whichever of the
          // two the walk reaches second is then dropped as a repeat of the first.
          const root = join(testDir, "root");
          await writeFileContent(join(root, "a", "b", "real.md"), "real");
          await writeFileContent(join(root, "a\\b", "literal.md"), "literal");

          expect(await listFilePathsRecursively(root)).toEqual(["a/b/real.md", "a\\b/literal.md"]);
          expect(await listFilePathsRecursively(root, { deduplicateByFileIdentity: true })).toEqual(
            ["a/b/real.md", "a\\b/literal.md"],
          );
        },
      );

      it("should leave hidden entries out unless asked for them", async () => {
        // The glob these replaced ran with `dot: false`. Callers sweep what they
        // are given, so a `.git` beside the entries must not appear by default.
        const root = join(testDir, "root");
        await ensureDir(join(root, ".git"));
        await ensureDir(join(root, "plain"));
        await writeFileContent(join(root, ".hidden.md"), "content");
        await writeFileContent(join(root, "plain.md"), "content");

        expect(await listSubdirectoryNames(root)).toEqual(["plain"]);
        expect(await listFileNames(root)).toEqual(["plain.md"]);
        expect(await listSubdirectoryNames(root, { includeHidden: true })).toEqual([
          ".git",
          "plain",
        ]);
        expect(await listFileNames(root, { includeHidden: true })).toEqual([
          ".hidden.md",
          "plain.md",
        ]);
      });

      it("should report a directory once when a link beside it stands for it", async () => {
        // `findFilesByGlobs` collapses the paths that resolve to one entry, and a
        // caller that lost that would read the same skill twice. The real name
        // wins over the link, so the entry keeps the name it is stored under.
        const root = join(testDir, "root");
        await ensureDir(join(root, "zzz"));
        await symlink(join(root, "zzz"), join(root, "aaa"));

        expect(await listSubdirectoryNames(root)).toEqual(["zzz"]);
      });

      it("should report the real name even when the directory is not reached directly", async () => {
        // Deciding which name is the real one by comparing the path against
        // what `realpath` returns only holds when the caller passes an already
        // resolved absolute path. A relative path — the shape `outputRoot: "."`
        // produces — and a path leading through a link of its own must pick the
        // same name, or `import` reads the entry under its alias and the sweep
        // then treats the real one as an orphan.
        const root = join(testDir, "root");
        await ensureDir(join(root, "zzz"));
        await symlink(join(root, "zzz"), join(root, "aaa"));
        await symlink(root, join(testDir, "via-link"));

        expect(await listSubdirectoryNames(relative(process.cwd(), root))).toEqual(["zzz"]);
        expect(await listSubdirectoryNames(join(testDir, "via-link"))).toEqual(["zzz"]);
      });

      it("should report a file once when a link beside it stands for it", async () => {
        const root = join(testDir, "root");
        await writeFileContent(join(root, "zzz.md"), "content");
        await symlink(join(root, "zzz.md"), join(root, "aaa.md"));

        expect(await listFileNames(root)).toEqual(["zzz.md"]);
      });

      it("should keep a name the caller asked for over the one it stands for", async () => {
        // The filter runs before the entries are folded onto one name, so a
        // `.md` link is not collapsed onto the file of another name it points
        // at — and then dropped by a caller filtering the result for `.md`.
        const root = join(testDir, "root");
        await writeFileContent(join(root, "notes.txt"), "content");
        await symlink(join(root, "notes.txt"), join(root, "notes.md"));

        expect(await listFileNames(root, { nameFilter: (name) => name.endsWith(".md") })).toEqual([
          "notes.md",
        ]);
      });

      it("should keep a link whose target is not among the entries", async () => {
        const root = join(testDir, "root");
        await ensureDir(join(root, "real"));
        await ensureDir(join(testDir, "outside", "shared"));
        await symlink(join(testDir, "outside", "shared"), join(root, "linked"));

        expect(await listSubdirectoryNames(root)).toEqual(["linked", "real"]);
      });

      it("should reject a directory it cannot read", async () => {
        await expect(listSubdirectoryNames(join(testDir, "missing"))).rejects.toThrow();
      });
    });

    describe("listFilePathsRecursively", () => {
      it("should return every file below the root, relative to it and sorted", async () => {
        const root = join(testDir, "root");
        await writeFileContent(join(root, "top.md"), "content");
        await writeFileContent(join(root, "nested", "deep.md"), "content");
        await writeFileContent(join(root, "nested", "deeper", "deepest.md"), "content");

        expect(await listFilePathsRecursively(root)).toEqual([
          join("nested", "deep.md"),
          join("nested", "deeper", "deepest.md"),
          "top.md",
        ]);
      });

      it.skipIf(process.platform === "win32")(
        "should spell a name the way the filesystem does",
        async () => {
          // Read as a separator, the backslash would turn the name into
          // `back/slash.md`, a path that belongs to no file.
          const root = join(testDir, "root");
          await writeFileContent(join(root, "back\\slash.md"), "content");

          expect(await listFilePathsRecursively(root)).toEqual(["back\\slash.md"]);
        },
      );

      it("should leave hidden entries out unless asked for them", async () => {
        const root = join(testDir, "root");
        await writeFileContent(join(root, "plain.md"), "content");
        await writeFileContent(join(root, ".hidden.md"), "content");
        await writeFileContent(join(root, ".curated", "fetched.md"), "content");

        expect(await listFilePathsRecursively(root)).toEqual(["plain.md"]);
        expect(await listFilePathsRecursively(root, { includeHidden: true })).toEqual([
          join(".curated", "fetched.md"),
          ".hidden.md",
          "plain.md",
        ]);
      });

      it("should narrow the files without narrowing the walk", async () => {
        const root = join(testDir, "root");
        await writeFileContent(join(root, "notes.txt"), "content");
        await writeFileContent(join(root, "sub", "rule.md"), "content");

        expect(
          await listFilePathsRecursively(root, {
            nameFilter: (name) => name.endsWith(".md"),
          }),
        ).toEqual([join("sub", "rule.md")]);
      });

      it("should read a root that is not there as an empty one", async () => {
        expect(await listFilePathsRecursively(join(testDir, "missing"))).toEqual([]);
      });

      it.skipIf(process.platform === "win32")(
        "should stop at a link that points back at an ancestor",
        async () => {
          const root = join(testDir, "root");
          await writeFileContent(join(root, "sub", "note.md"), "content");
          await symlink(root, join(root, "sub", "loop"));

          expect(await listFilePathsRecursively(root)).toEqual([join("sub", "note.md")]);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should report a directory two names reach under the one nearest the root",
        async () => {
          // The walk goes level by level, so the directory's own name is
          // reached before the link aliasing it from further down, and the file
          // keeps the path it really has rather than one through the link.
          const root = join(testDir, "root");
          await writeFileContent(join(root, "target", "y.md"), "content");
          await ensureDir(join(root, "a"));
          await symlink(join(root, "target"), join(root, "a", "link"));

          expect(await listFilePathsRecursively(root)).toEqual([join("target", "y.md")]);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should report a directory under a link that reaches it before its own name does",
        async () => {
          // The other side of walking level by level, and the difference from
          // `findFilesByGlobs`, which resolves its results and keeps the real
          // path: a link one level up is reached first and stands in for the
          // directory it points at, which is two levels down.
          const root = join(testDir, "root");
          await writeFileContent(join(root, "a", "target", "y.md"), "content");
          await symlink(join(root, "a", "target"), join(root, "link"));

          expect(await listFilePathsRecursively(root)).toEqual([join("link", "y.md")]);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should walk a mesh of aliasing links once per directory",
        async () => {
          // Two names for every level, each linking on to the next: a walk that
          // took each route separately would visit 2^N paths to reach N real
          // directories, so an ordinary shared rules directory linked in from a
          // few places would be enough to hang `fetch`.
          const root = join(testDir, "root");
          const levelCount = 12;
          for (let level = 0; level < levelCount; level++) {
            for (const name of ["p", "q"]) {
              const levelDir = join(root, `l${level}`, name);
              await ensureDir(levelDir);
              await symlink(join(root, `l${level + 1}`), join(levelDir, "next"));
            }
          }
          await writeFileContent(join(root, `l${levelCount}`, "leaf.md"), "content");

          expect(await listFilePathsRecursively(root)).toEqual([join(`l${levelCount}`, "leaf.md")]);
        },
      );
    });

    describe("resolvedPathEscapesRoot", () => {
      it("should not report a directory that really sits under the root", async () => {
        const root = join(testDir, "root");
        const target = join(root, "nested", "deep");
        await ensureDir(target);

        expect(await resolvedPathEscapesRoot({ rootPath: root, targetPath: target })).toBe(false);
      });

      it("should report a path spelled outside the root", async () => {
        const root = join(testDir, "root");
        const target = join(testDir, "outside");
        await ensureDir(root);
        await ensureDir(target);

        expect(await resolvedPathEscapesRoot({ rootPath: root, targetPath: target })).toBe(true);
      });

      it.skipIf(process.platform === "win32")(
        "should report a name under the root that links out of it",
        async () => {
          // The name is spelled inside the root, so reading the path alone says
          // it is contained; only resolving the link shows where it leads.
          const root = join(testDir, "root");
          const outside = join(testDir, "outside");
          await ensureDir(root);
          await ensureDir(outside);
          const target = join(root, "link");
          await symlink(outside, target);

          expect(await resolvedPathEscapesRoot({ rootPath: root, targetPath: target })).toBe(true);
        },
      );

      it("should report a target that cannot be resolved rather than pass it", async () => {
        const root = join(testDir, "root");
        await ensureDir(root);

        expect(
          await resolvedPathEscapesRoot({ rootPath: root, targetPath: join(testDir, "missing") }),
        ).toBe(true);
      });
    });

    describe("writablePathEscapesRoot", () => {
      it("should pass a target below directories that do not exist yet", async () => {
        const root = join(testDir, "root");
        await ensureDir(root);

        expect(
          await writablePathEscapesRoot({
            rootPath: root,
            targetPath: join(root, "new", "deeper", "file.md"),
          }),
        ).toBe(false);
      });

      it("should pass a target whose root does not exist yet", async () => {
        const root = join(testDir, "root");

        expect(
          await writablePathEscapesRoot({ rootPath: root, targetPath: join(root, "file.md") }),
        ).toBe(false);
      });

      it.skipIf(process.platform === "win32")(
        "should report a target below a directory that links out of the root",
        async () => {
          const root = join(testDir, "root");
          const outside = join(testDir, "outside");
          await ensureDir(root);
          await ensureDir(outside);
          await symlink(outside, join(root, "link"));

          expect(
            await writablePathEscapesRoot({
              rootPath: root,
              targetPath: join(root, "link", "rules", "file.md"),
            }),
          ).toBe(true);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should report a target that is itself a link out of the root",
        async () => {
          const root = join(testDir, "root");
          await ensureDir(root);
          const outsideFile = join(testDir, "outside.md");
          await writeFileContent(outsideFile, "theirs");
          await symlink(outsideFile, join(root, "file.md"));

          expect(
            await writablePathEscapesRoot({ rootPath: root, targetPath: join(root, "file.md") }),
          ).toBe(true);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should pass a target below a directory that links elsewhere inside the root",
        async () => {
          // A dotfiles checkout linked from inside the home directory: the link
          // stays inside the root, so writing through it stays inside too.
          const root = join(testDir, "root");
          const real = join(root, "dotfiles", "tool");
          await ensureDir(real);
          await symlink(real, join(root, "tool"));

          expect(
            await writablePathEscapesRoot({
              rootPath: root,
              targetPath: join(root, "tool", "file.md"),
            }),
          ).toBe(false);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should report a dangling link whose target would be created outside the root",
        async () => {
          // `realpath` cannot resolve the link, so the target it would create
          // has to be judged from the link's spelled target instead.
          const root = join(testDir, "root");
          await ensureDir(root);
          await symlink(join(testDir, "not-yet.md"), join(root, "file.md"));

          expect(
            await writablePathEscapesRoot({ rootPath: root, targetPath: join(root, "file.md") }),
          ).toBe(true);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should report a target below a dangling directory link out of the root",
        async () => {
          const root = join(testDir, "root");
          await ensureDir(root);
          await symlink(join(testDir, "not-yet"), join(root, "link"));

          expect(
            await writablePathEscapesRoot({
              rootPath: root,
              targetPath: join(root, "link", "file.md"),
            }),
          ).toBe(true);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should follow a dangling link's relative target from the link's own directory",
        async () => {
          const root = join(testDir, "root");
          await ensureDir(join(root, "nested"));
          await symlink(join("..", "..", "not-yet.md"), join(root, "nested", "file.md"));

          expect(
            await writablePathEscapesRoot({
              rootPath: root,
              targetPath: join(root, "nested", "file.md"),
            }),
          ).toBe(true);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should pass a dangling link whose target would be created inside the root",
        async () => {
          // The dotfiles shape again, before the first write creates the file.
          const root = join(testDir, "root");
          await ensureDir(join(root, "dotfiles"));
          await symlink(join(root, "dotfiles", "file.md"), join(root, "file.md"));

          expect(
            await writablePathEscapesRoot({ rootPath: root, targetPath: join(root, "file.md") }),
          ).toBe(false);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should report a link cycle rather than loop forever",
        async () => {
          const root = join(testDir, "root");
          await ensureDir(root);
          await symlink(join(root, "b.md"), join(root, "a.md"));
          await symlink(join(root, "a.md"), join(root, "b.md"));

          expect(
            await writablePathEscapesRoot({ rootPath: root, targetPath: join(root, "a.md") }),
          ).toBe(true);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should resolve a dangling link's target segment by segment rather than lexically",
        async () => {
          // `sub` leads out of the root, so the `..` in the link's target climbs
          // out of the outside directory, not out of the root where `sub` is
          // spelled. Folding `sub/..` away lexically would pass the write.
          const root = join(testDir, "root");
          const outside = join(testDir, "outside");
          await ensureDir(root);
          await ensureDir(join(outside, "victim"));
          await symlink(outside, join(root, "sub"));
          // Spelled by hand: `join` would fold the `..` away before the link is made.
          await symlink("sub/../victim/file.md", join(root, "file.md"));

          expect(
            await writablePathEscapesRoot({ rootPath: root, targetPath: join(root, "file.md") }),
          ).toBe(true);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should resolve a dangling link's absolute target segment by segment rather than lexically",
        async () => {
          const root = join(testDir, "root");
          const outside = join(testDir, "outside");
          await ensureDir(root);
          await ensureDir(join(outside, "victim"));
          await symlink(outside, join(root, "sub"));
          // Spelled by hand: `join` would fold the `..` away before the link is made.
          await symlink(`${root}/sub/../victim/file.md`, join(root, "file.md"));

          expect(
            await writablePathEscapesRoot({ rootPath: root, targetPath: join(root, "file.md") }),
          ).toBe(true);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should pass a dangling link whose target climbs back into the root through a link",
        async () => {
          const root = join(testDir, "root");
          await ensureDir(join(root, "dotfiles", "tool"));
          await symlink(join(root, "dotfiles", "tool"), join(root, "tool"));
          await symlink("tool/../file.md", join(root, "file.md"));

          expect(
            await writablePathEscapesRoot({ rootPath: root, targetPath: join(root, "file.md") }),
          ).toBe(false);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should follow a dangling link whose target goes through another dangling link",
        async () => {
          const root = join(testDir, "root");
          await ensureDir(root);
          await symlink(join(testDir, "not-yet"), join(root, "hop"));
          await symlink(join("hop", "file.md"), join(root, "file.md"));

          expect(
            await writablePathEscapesRoot({ rootPath: root, targetPath: join(root, "file.md") }),
          ).toBe(true);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should report a target below a link cycle rather than throw",
        async () => {
          const root = join(testDir, "root");
          await ensureDir(root);
          await symlink(join(root, "b"), join(root, "a"));
          await symlink(join(root, "a"), join(root, "b"));

          expect(
            await writablePathEscapesRoot({
              rootPath: root,
              targetPath: join(root, "a", "file.md"),
            }),
          ).toBe(true);
        },
      );

      it("should pass a target spelled below a file rather than throw", async () => {
        // The write itself fails with ENOTDIR; the guard only has to answer
        // where it would land.
        const root = join(testDir, "root");
        await ensureDir(root);
        await writeFileContent(join(root, "file.md"), "content");

        expect(
          await writablePathEscapesRoot({
            rootPath: root,
            targetPath: join(root, "file.md", "below.md"),
          }),
        ).toBe(false);
      });

      it.skipIf(process.platform === "win32")(
        "should pass a target whose root is itself reached through a link",
        async () => {
          const real = join(testDir, "real-home");
          await ensureDir(real);
          const root = join(testDir, "home");
          await symlink(real, root);

          expect(
            await writablePathEscapesRoot({
              rootPath: root,
              targetPath: join(root, "new", "file.md"),
            }),
          ).toBe(false);
        },
      );
    });

    describe("firstLinkBelowRoot", () => {
      it("should give null for a path with no link below the root", async () => {
        const root = join(testDir, "root");
        await ensureDir(join(root, "dir"));

        expect(
          await firstLinkBelowRoot({ rootPath: root, targetPath: join(root, "dir", "new.md") }),
        ).toBeNull();
      });

      it.skipIf(process.platform === "win32")(
        "should give the first linked segment below the root",
        async () => {
          const root = join(testDir, "root");
          await ensureDir(join(root, "real", "inner"));
          await symlink(join(root, "real"), join(root, "linked"));
          await symlink("inner", join(root, "real", "inner-link"));

          expect(
            await firstLinkBelowRoot({
              rootPath: root,
              targetPath: join(root, "linked", "inner-link", "file.md"),
            }),
          ).toBe(join(root, "linked"));
        },
      );

      it.skipIf(process.platform === "win32")(
        "should ignore a root that is itself a link",
        async () => {
          const root = join(testDir, "root");
          await ensureDir(root);
          const rootLink = join(testDir, "root-link");
          await symlink(root, rootLink);

          expect(
            await firstLinkBelowRoot({ rootPath: rootLink, targetPath: join(rootLink, "a.md") }),
          ).toBeNull();
        },
      );

      it.skipIf(process.platform === "win32")("should report a dangling file link", async () => {
        const root = join(testDir, "root");
        await ensureDir(root);
        await symlink("missing.md", join(root, "AGENTS.md"));

        expect(
          await firstLinkBelowRoot({ rootPath: root, targetPath: join(root, "AGENTS.md") }),
        ).toBe(join(root, "AGENTS.md"));
      });

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "should propagate an error other than a missing entry",
        async () => {
          const root = join(testDir, "root");
          await ensureDir(join(root, "locked"));
          await chmod(join(root, "locked"), 0o000);
          try {
            await expect(
              firstLinkBelowRoot({
                rootPath: root,
                targetPath: join(root, "locked", "inner", "file.md"),
              }),
            ).rejects.toMatchObject({ code: "EACCES" });
          } finally {
            await chmod(join(root, "locked"), 0o755);
          }
        },
      );

      it("should give null for a target outside the root", async () => {
        const root = join(testDir, "root");

        expect(
          await firstLinkBelowRoot({ rootPath: root, targetPath: join(testDir, "other.md") }),
        ).toBeNull();
      });
    });

    describe("relativeWriteLanding", () => {
      it("should give the path from the root's landing to the target's landing", async () => {
        const root = join(testDir, "root");

        expect(
          await relativeWriteLanding({ rootPath: root, targetPath: join(root, "new", "file.md") }),
        ).toBe(join("new", "file.md"));
      });

      it.skipIf(process.platform === "win32")(
        "should give an empty path for a target linked onto the root itself",
        async () => {
          const root = join(testDir, "root");
          await ensureDir(join(root, "skills"));
          await symlink("..", join(root, "skills", "foo"));

          expect(
            await relativeWriteLanding({ rootPath: root, targetPath: join(root, "skills", "foo") }),
          ).toBe("");
        },
      );

      it.skipIf(process.platform === "win32")("should give null for a link cycle", async () => {
        const root = join(testDir, "root");
        await ensureDir(root);
        await symlink(join(root, "b"), join(root, "a"));
        await symlink(join(root, "a"), join(root, "b"));

        expect(
          await relativeWriteLanding({ rootPath: root, targetPath: join(root, "a", "file.md") }),
        ).toBeNull();
      });
    });

    describe("withWriteLandingCache", () => {
      it.skipIf(process.platform === "win32")(
        "should follow a link planted where the scope only saw a missing entry",
        async () => {
          const root = join(testDir, "root");
          const outside = join(testDir, "outside");
          await ensureDir(root);
          await ensureDir(outside);

          await withWriteLandingCache(async () => {
            const targetPath = join(root, "new", "file.md");
            expect(await writablePathEscapesRoot({ rootPath: root, targetPath })).toBe(false);

            await symlink(outside, join(root, "new"));

            expect(await writablePathEscapesRoot({ rootPath: root, targetPath })).toBe(true);
          });
        },
      );

      it.skipIf(process.platform === "win32")(
        "should follow a link on every walk, not only the first",
        async () => {
          const root = join(testDir, "root");
          const outside = join(testDir, "outside");
          await ensureDir(root);
          await ensureDir(outside);
          await symlink(outside, join(root, "link"));

          await withWriteLandingCache(async () => {
            const targetPath = join(root, "link", "file.md");
            expect(await writablePathEscapesRoot({ rootPath: root, targetPath })).toBe(true);
            expect(await writablePathEscapesRoot({ rootPath: root, targetPath })).toBe(true);
          });
        },
      );

      it.skipIf(process.platform === "win32")(
        "should look every segment up again outside a scope",
        async () => {
          const root = join(testDir, "root");
          const outside = join(testDir, "outside");
          await ensureDir(join(root, "dir"));
          await ensureDir(outside);
          const targetPath = join(root, "dir", "file.md");
          expect(await writablePathEscapesRoot({ rootPath: root, targetPath })).toBe(false);

          await removeDirectory(join(root, "dir"));
          await symlink(outside, join(root, "dir"));

          expect(await writablePathEscapesRoot({ rootPath: root, targetPath })).toBe(true);
        },
      );

      it.skipIf(process.platform === "win32")(
        "should follow a link that replaced a missing entry in a known directory",
        async () => {
          const root = join(testDir, "root");
          const outside = join(testDir, "outside");
          await ensureDir(root);
          await ensureDir(outside);
          await writeFileContent(join(root, "known.md"), "known");

          await withWriteLandingCache(async () => {
            expect(await writeLandingPath(join(root, "known.md"))).toBe(join(root, "known.md"));
            await symlink(join(outside, "file.md"), join(root, "file.md"));

            // The walk starts at `root`, which is known, and still looks up `file.md`.
            expect(await writeLandingPath(join(root, "file.md"))).toBe(join(outside, "file.md"));
            expect(await writeLandingPath(join(root, "..", "outside"))).toBe(outside);
          });
        },
      );

      it.skipIf(process.platform === "win32")(
        "should let assertWritablePathInsideRoot refuse a link that replaced a known directory",
        async () => {
          const root = join(testDir, "root");
          const outside = join(testDir, "outside");
          const skillDir = join(root, "skill");
          await ensureDir(skillDir);
          await ensureDir(outside);

          await withWriteLandingCache(async () => {
            await writeLandingPath(skillDir);
            await assertWritablePathInsideRoot({ rootPath: root, targetPath: skillDir });

            await removeDirectory(skillDir);
            await symlink(outside, skillDir);

            await expect(
              assertWritablePathInsideRoot({ rootPath: root, targetPath: skillDir }),
            ).rejects.toThrow("symbolic link");
          });
        },
      );

      it.skipIf(process.platform === "win32")(
        "should let assertWritablePathInsideRoot see that a known parent became a link",
        async () => {
          const root = join(testDir, "root");
          const outside = join(testDir, "outside");
          const skillDir = join(root, "skills", "foo");
          await ensureDir(skillDir);
          await ensureDir(join(outside, "foo"));

          await withWriteLandingCache(async () => {
            await relativeWriteLanding({ rootPath: root, targetPath: skillDir });

            await removeDirectory(join(root, "skills"));
            await symlink(outside, join(root, "skills"));

            await expect(
              assertWritablePathInsideRoot({ rootPath: root, targetPath: skillDir }),
            ).rejects.toThrow("must resolve inside the root");
          });
        },
      );

      it("should let assertWritablePathInsideRoot refuse a known path outside the root", async () => {
        const root = join(testDir, "root");
        const outside = join(testDir, "outside");
        await ensureDir(root);
        await ensureDir(outside);

        await withWriteLandingCache(async () => {
          await relativeWriteLanding({ rootPath: root, targetPath: outside });

          await expect(
            assertWritablePathInsideRoot({ rootPath: root, targetPath: outside }),
          ).rejects.toThrow("must resolve inside the root");
        });
      });

      it("should not take a sibling that shares the root's name as a prefix for a child", async () => {
        const root = join(testDir, "root");
        await ensureDir(root);
        await ensureDir(join(testDir, "root-2"));

        expect(
          await relativeWriteLanding({ rootPath: root, targetPath: join(testDir, "root-2", "a") }),
        ).toBe(join("..", "root-2", "a"));
        expect(await relativeWriteLanding({ rootPath: root, targetPath: root })).toBe("");
      });

      it("should give the same landing as an unscoped walk", async () => {
        const root = join(testDir, "root");
        await ensureDir(join(root, "skills", "foo"));
        const targetPath = join(root, "skills", "foo", "SKILL.md");

        const unscoped = await relativeWriteLanding({ rootPath: root, targetPath });
        const scoped = await withWriteLandingCache(async () => [
          await relativeWriteLanding({ rootPath: root, targetPath }),
          await relativeWriteLanding({ rootPath: root, targetPath }),
        ]);

        expect(scoped).toEqual([unscoped, unscoped]);
      });
    });

    describe("resolvedRelativePath", () => {
      it("should give the path from the root to a directory really under it", async () => {
        const root = join(testDir, "root");
        const target = join(root, "nested", "deep");
        await ensureDir(target);

        expect(await resolvedRelativePath({ rootPath: root, targetPath: target })).toBe(
          "nested/deep",
        );
      });

      it("should give an empty path for the root itself", async () => {
        const root = join(testDir, "root");
        await ensureDir(root);

        expect(await resolvedRelativePath({ rootPath: root, targetPath: root })).toBe("");
      });

      it.skipIf(process.platform === "win32")(
        "should give the path the link leads to rather than the one it is spelled at",
        async () => {
          // The name is spelled two levels down inside the root; what it denotes
          // sits one level down, under an entirely different name.
          const root = join(testDir, "root");
          const real = join(root, "real");
          await ensureDir(real);
          await ensureDir(join(root, "parent"));
          await symlink(real, join(root, "parent", "link"));

          expect(
            await resolvedRelativePath({
              rootPath: root,
              targetPath: join(root, "parent", "link"),
            }),
          ).toBe("real");
        },
      );

      it.skipIf(process.platform === "win32")(
        "should climb out of the root when the link leads out of it",
        async () => {
          const root = join(testDir, "root");
          const outside = join(testDir, "outside");
          await ensureDir(root);
          await ensureDir(outside);
          await symlink(outside, join(root, "link"));

          expect(
            await resolvedRelativePath({ rootPath: root, targetPath: join(root, "link") }),
          ).toBe("../outside");
        },
      );

      it("should fall back to the literal path when the target cannot be resolved", async () => {
        // Unresolvable has to read as an escape rather than as containment, so the
        // literal path is kept instead of the question going unanswered.
        const root = await realpath(testDir);

        expect(
          posixRelativePathEscapesRoot(
            await resolvedRelativePath({
              rootPath: join(root, "root"),
              targetPath: join(root, "missing"),
            }),
          ),
        ).toBe(true);
      });
    });

    describe("findFilesByGlobs", () => {
      beforeEach(async () => {
        // Create test files
        await writeFileContent(join(testDir, "file1.md"), "content1");
        await writeFileContent(join(testDir, "file2.txt"), "content2");
        await writeFileContent(join(testDir, "nested", "file3.md"), "content3");
        // Create test directories
        await ensureDir(join(testDir, "emptyDir"));
        await ensureDir(join(testDir, "nested", "subdir"));
      });

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "should reject an unreadable directory when suppressErrors is off",
        async () => {
          const locked = join(testDir, "locked");
          await ensureDir(locked);
          await chmod(locked, 0o000);
          try {
            await expect(
              findFilesByGlobs("**/*.md", { cwd: locked, type: "file" }),
            ).rejects.toMatchObject({ code: "EACCES" });
          } finally {
            await chmod(locked, 0o755);
          }
        },
      );

      describe("skipDirectory", () => {
        beforeEach(async () => {
          await writeFileContent(join(testDir, "tree", "top.md"), "top");
          await writeFileContent(join(testDir, "tree", "kept", "a.md"), "a");
          await writeFileContent(join(testDir, "tree", "kept", "deep", "b.md"), "b");
          await writeFileContent(join(testDir, "tree", "skipped", "c.md"), "c");
          await writeFileContent(join(testDir, "tree", "skipped", "deep", "d.md"), "d");
          await writeFileContent(join(testDir, "tree", "kept", "skipped", "e.md"), "e");
        });

        const relativeTo = (root: string, paths: string[]): string[] =>
          paths.map((path) => toPosixPath(relative(root, path))).toSorted();

        it.each([{ followSymbolicLinks: true }, { followSymbolicLinks: false }])(
          "should report nothing below a directory it is told to skip (followSymbolicLinks: $followSymbolicLinks)",
          async ({ followSymbolicLinks }) => {
            const root = join(testDir, "tree");
            const asked: string[] = [];

            const results = await findFilesByGlobs("**/*.md", {
              cwd: root,
              type: "file",
              followSymbolicLinks,
              skipDirectory: (dirPath) => {
                asked.push(dirPath);
                return dirPath.endsWith("skipped");
              },
            });

            expect(relativeTo(root, results)).toEqual(["kept/a.md", "kept/deep/b.md", "top.md"]);
            // Absolute paths, the starting directory included, and nothing below
            // a skipped directory: it was never read, so never offered.
            expect(relativeTo(root, asked)).toEqual([
              "",
              "kept",
              "kept/deep",
              "kept/skipped",
              "skipped",
            ]);
            expect(asked.every((dirPath) => dirPath === resolve(dirPath))).toBe(true);
          },
        );

        it("should give the same results as dropping the matches below such a directory afterwards", async () => {
          const root = join(testDir, "tree");
          const isSkipped = (dirPath: string): boolean => dirPath.endsWith("skipped");

          const pruned = await findFilesByGlobs("**/*.md", {
            cwd: root,
            type: "file",
            skipDirectory: isSkipped,
          });
          const filtered = (await findFilesByGlobs("**/*.md", { cwd: root, type: "file" })).filter(
            (filePath) => !relative(root, filePath).split(sep).slice(0, -1).includes("skipped"),
          );

          expect(pruned).toEqual(filtered);
        });

        it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
          "should not read a skipped directory at all",
          async () => {
            // Without `suppressErrors` an unreadable directory fails the walk, so
            // a walk that completes never tried to read this one.
            const root = join(testDir, "tree");
            const locked = join(root, "skipped", "locked");
            await ensureDir(locked);
            await chmod(locked, 0o000);
            try {
              await expect(
                findFilesByGlobs("**/*.md", { cwd: root, type: "file" }),
              ).rejects.toMatchObject({ code: "EACCES" });

              const results = await findFilesByGlobs("**/*.md", {
                cwd: root,
                type: "file",
                skipDirectory: (dirPath) => dirPath === join(root, "skipped"),
              });
              expect(relativeTo(root, results)).toEqual([
                "kept/a.md",
                "kept/deep/b.md",
                "kept/skipped/e.md",
                "top.md",
              ]);
            } finally {
              await chmod(locked, 0o755);
            }
          },
        );

        it("should not ask about a directory `ignore` already leaves out", async () => {
          const root = join(testDir, "tree");
          await writeFileContent(join(root, "node_modules", "pkg", "g.md"), "g");
          const asked: string[] = [];

          await findFilesByGlobs("**/*.md", {
            cwd: root,
            type: "file",
            ignore: ["**/node_modules/**"],
            skipDirectory: (dirPath) => {
              asked.push(dirPath);
              return false;
            },
          });

          expect(relativeTo(root, asked)).toEqual([
            "",
            "kept",
            "kept/deep",
            "kept/skipped",
            "skipped",
            "skipped/deep",
          ]);
        });

        it("should only ask about the directories a pattern with a literal prefix reads", async () => {
          // The walk starts at `kept`, so `tree` itself is never offered: a rule
          // that must hold for every result cannot rest on this hook alone.
          const root = join(testDir, "tree");
          const asked: string[] = [];

          const results = await findFilesByGlobs("kept/**/*.md", {
            cwd: root,
            type: "file",
            skipDirectory: (dirPath) => {
              asked.push(dirPath);
              return false;
            },
          });

          expect(relativeTo(root, results)).toEqual([
            "kept/a.md",
            "kept/deep/b.md",
            "kept/skipped/e.md",
          ]);
          expect(relativeTo(root, asked)).toEqual(["kept", "kept/deep", "kept/skipped"]);
        });

        it.skipIf(process.platform === "win32")(
          "should keep the link cycle check when it skips directories",
          async () => {
            const root = join(testDir, "tree");
            await symlink(root, join(root, "kept", "loop"));

            const results = await findFilesByGlobs("**/*.md", {
              cwd: root,
              type: "file",
              skipDirectory: (dirPath) => dirPath.endsWith("skipped"),
            });

            expect(relativeTo(root, results)).toEqual(["kept/a.md", "kept/deep/b.md", "top.md"]);
          },
        );
      });

      describe("type filtering", () => {
        it("should find only files when type is 'file'", async () => {
          const results = await findFilesByGlobs("**/*", { cwd: testDir, type: "file" });

          expect(results.length).toBeGreaterThan(0);
          expect(results).toContain(join(testDir, "file1.md"));
          expect(results).toContain(join(testDir, "file2.txt"));
          expect(results).toContain(join(testDir, "nested", "file3.md"));
          // Should not contain directories
          expect(results).not.toContain(join(testDir, "emptyDir"));
          expect(results).not.toContain(join(testDir, "nested"));
          expect(results).not.toContain(join(testDir, "nested", "subdir"));
        });

        it("should find only directories when type is 'dir'", async () => {
          const results = await findFilesByGlobs("**/*", { cwd: testDir, type: "dir" });

          expect(results.length).toBeGreaterThan(0);
          expect(results).toContain(join(testDir, "emptyDir"));
          expect(results).toContain(join(testDir, "nested"));
          expect(results).toContain(join(testDir, "nested", "subdir"));
          // Should not contain files
          expect(results).not.toContain(join(testDir, "file1.md"));
          expect(results).not.toContain(join(testDir, "file2.txt"));
          expect(results).not.toContain(join(testDir, "nested", "file3.md"));
        });

        it("should find both files and directories when type is 'all'", async () => {
          const results = await findFilesByGlobs("**/*", { cwd: testDir, type: "all" });

          // Should contain files
          expect(results).toContain(join(testDir, "file1.md"));
          expect(results).toContain(join(testDir, "file2.txt"));
          expect(results).toContain(join(testDir, "nested", "file3.md"));
          // Should also contain directories
          expect(results).toContain(join(testDir, "emptyDir"));
          expect(results).toContain(join(testDir, "nested"));
          expect(results).toContain(join(testDir, "nested", "subdir"));
        });

        it("should default to 'all' when type is not specified", async () => {
          const results = await findFilesByGlobs("**/*", { cwd: testDir });

          // Should contain both files and directories
          expect(results).toContain(join(testDir, "file1.md"));
          expect(results).toContain(join(testDir, "emptyDir"));
        });
      });

      describe("glob patterns", () => {
        it("should accept a single glob pattern string", async () => {
          const results = await findFilesByGlobs("*.md", { cwd: testDir, type: "file" });

          expect(results).toHaveLength(1);
          expect(results).toContain(join(testDir, "file1.md"));
        });

        it("should accept an array of glob patterns", async () => {
          const results = await findFilesByGlobs(["*.md", "*.txt"], {
            cwd: testDir,
            type: "file",
          });

          expect(results).toHaveLength(2);
          expect(results).toContain(join(testDir, "file1.md"));
          expect(results).toContain(join(testDir, "file2.txt"));
        });

        it("should find files in nested directories with ** pattern", async () => {
          const results = await findFilesByGlobs("**/*.md", { cwd: testDir, type: "file" });

          expect(results).toHaveLength(2);
          expect(results).toContain(join(testDir, "file1.md"));
          expect(results).toContain(join(testDir, "nested", "file3.md"));
        });

        it("should evaluate relative patterns from a literal directory path", async () => {
          const literalRoot = join(testDir, "project(glob)");
          const filePath = join(literalRoot, "file.md");
          await writeFileContent(filePath, "content");

          await expect(
            findFilesByGlobs("*.md", { cwd: literalRoot, type: "file" }),
          ).resolves.toEqual([toPosixPath(filePath)]);
        });

        it.skipIf(process.platform === "win32")(
          "should not include files from a sibling matching a literal directory path",
          async () => {
            const literalRoot = join(testDir, "project*x");
            const siblingRoot = join(testDir, "projectOTHERx");
            const literalFilePath = join(literalRoot, "literal.md");
            await writeFileContent(literalFilePath, "literal content");
            await writeFileContent(join(siblingRoot, "sibling.md"), "sibling content");

            await expect(
              findFilesByGlobs("**/*.md", { cwd: literalRoot, type: "file" }),
            ).resolves.toEqual([toPosixPath(literalFilePath)]);
          },
        );
      });

      describe("Windows path normalization", () => {
        it("should normalize Windows-style backslashes to forward slashes for single pattern", async () => {
          const results = await findFilesByGlobs("nested\\*.md", { cwd: testDir, type: "file" });

          expect(results).toHaveLength(1);
          expect(results).toContain(join(testDir, "nested", "file3.md"));
        });

        it("should normalize Windows-style backslashes in array of patterns", async () => {
          const results = await findFilesByGlobs(["nested\\*.md", "**\\*.txt"], {
            cwd: testDir,
            type: "file",
          });

          expect(results).toHaveLength(2);
          expect(results).toContain(join(testDir, "nested", "file3.md"));
          expect(results).toContain(join(testDir, "file2.txt"));
        });
      });

      describe("result ordering", () => {
        it("should return sorted results for consistent ordering", async () => {
          const results = await findFilesByGlobs("**/*.md", { cwd: testDir, type: "file" });

          // Results should be sorted alphabetically
          const sortedResults = [...results].toSorted();
          expect(results).toEqual(sortedResults);
        });
      });

      describe("edge cases", () => {
        it("should return empty array when no matches found", async () => {
          const results = await findFilesByGlobs("*.nonexistent", { cwd: testDir, type: "file" });

          expect(results).toEqual([]);
        });

        it("should return absolute paths", async () => {
          const results = await findFilesByGlobs("*.md", { cwd: testDir, type: "file" });

          expect(results.length).toBeGreaterThan(0);
          for (const result of results) {
            expect(result.startsWith("/") || /^[A-Za-z]:/.test(result)).toBe(true);
          }
        });

        it("should skip dot-prefixed entries by default", async () => {
          const dotDir = join(testDir, "dot-default");
          await writeFileContent(join(dotDir, "visible.md"), "visible");
          await writeFileContent(join(dotDir, ".hidden.md"), "hidden");
          await writeFileContent(join(dotDir, ".hidden-dir", "inside.md"), "inside");

          const results = await findFilesByGlobs("**/*.md", { cwd: dotDir, type: "file" });

          expect(results).toEqual([join(dotDir, "visible.md")]);
        });

        it("should include dot-prefixed files and directories when dot is enabled", async () => {
          const dotDir = join(testDir, "dot-enabled");
          await writeFileContent(join(dotDir, "visible.md"), "visible");
          await writeFileContent(join(dotDir, ".hidden.md"), "hidden");
          await writeFileContent(join(dotDir, ".hidden-dir", "inside.md"), "inside");

          const results = await findFilesByGlobs("**/*.md", {
            cwd: dotDir,
            type: "file",
            dot: true,
          });

          expect(results.toSorted()).toEqual(
            [
              join(dotDir, "visible.md"),
              join(dotDir, ".hidden.md"),
              join(dotDir, ".hidden-dir", "inside.md"),
            ].toSorted(),
          );
        });

        it("should still apply ignore patterns to dot-prefixed entries", async () => {
          const dotDir = join(testDir, "dot-ignored");
          await writeFileContent(join(dotDir, "visible.md"), "visible");
          await writeFileContent(join(dotDir, ".git", "HEAD"), "ref: refs/heads/main");

          const results = await findFilesByGlobs("**/*", {
            cwd: dotDir,
            type: "file",
            dot: true,
            ignore: ["**/.git/**"],
          });

          expect(results).toEqual([join(dotDir, "visible.md")]);
        });

        // fs.symlink with the default/file type needs admin or Developer Mode on Windows.
        it.skipIf(process.platform === "win32")(
          "should represent a real file by its named alias rather than a hidden one",
          async () => {
            const sharedDir = join(testDir, "alias-shared");
            await writeFileContent(join(sharedDir, "note.md"), "note");
            const aliasDir = join(testDir, "alias-root");
            await ensureDir(aliasDir);
            await symlink(sharedDir, join(aliasDir, ".hidden-link"));
            await symlink(sharedDir, join(aliasDir, "docs"));

            const results = await findFilesByGlobs("**/*", {
              cwd: aliasDir,
              type: "file",
              dot: true,
            });

            // Both links reach the same file, so only one path is returned; it
            // has to be the named one, which is what a caller asked about.
            expect(results).toEqual([join(aliasDir, "docs", "note.md")]);
          },
        );
      });

      // fs.symlink with the default/file type needs admin or Developer Mode on Windows, so
      // these tests are skipped there (CI unit tests run on ubuntu). See issue #1808 #5.
      describe.skipIf(process.platform === "win32")("symlink support", () => {
        it("should include a symlinked file in results", async () => {
          const realFile = join(testDir, "outside.md");
          const linkedFile = join(testDir, "linked.md");
          await writeFileContent(realFile, "content");
          await symlink(realFile, linkedFile);

          // The link is the only path matching the glob, so nothing else can
          // represent the file it reaches.
          const results = await findFilesByGlobs("linked*.md", { cwd: testDir, type: "file" });

          expect(results).toContain(linkedFile);
        });

        it("should include a symlinked directory and files inside it in results", async () => {
          const realDir = join(testDir, "real-skill");
          await ensureDir(realDir);
          await writeFileContent(join(realDir, "SKILL.md"), "skill content");

          const skillsDir = join(testDir, "skills");
          await ensureDir(skillsDir);
          const linkedDir = join(skillsDir, "linked-skill");
          await symlink(realDir, linkedDir);

          const dirResults = await findFilesByGlobs("*", { cwd: skillsDir, type: "dir" });
          expect(dirResults).toContain(linkedDir);

          const fileResults = await findFilesByGlobs("**/*.md", { cwd: skillsDir, type: "file" });
          expect(fileResults).toContain(join(linkedDir, "SKILL.md"));
        });

        it("should not produce duplicated entries when a directory symlink cycle exists", async () => {
          // skills/a contains a real file and a link back to skills/, forming a cycle. The
          // loop check stops the walk at the link, so each real file is found once.
          const skillsDir = join(testDir, "skills");
          const skillA = join(skillsDir, "a");
          await ensureDir(skillA);
          await writeFileContent(join(skillA, "SKILL.md"), "skill content");
          await symlink(skillsDir, join(skillA, "loop"));

          const fileResults = await findFilesByGlobs("**/*.md", { cwd: skillsDir, type: "file" });

          // Exactly one entry survives per real file despite the cycle.
          const uniqueRealPaths = new Set(await Promise.all(fileResults.map((p) => realpath(p))));
          expect(uniqueRealPaths.size).toBe(fileResults.length);
          expect(fileResults.length).toBeLessThan(5);
        });

        it("should terminate on two links back to the walked directory", async () => {
          // Two self-links double the walk at every level, so without a loop check the
          // walk grows exponentially until ELOOP and never finishes in practice.
          const loopDir = join(testDir, "two-self-links");
          await writeFileContent(join(loopDir, "a.md"), "a");
          await writeFileContent(join(loopDir, "sub", "b.md"), "b");
          await symlink(".", join(loopDir, "l1"));
          await symlink(".", join(loopDir, "l2"));

          const results = await findFilesByGlobs("**/*.md", { cwd: loopDir, type: "file" });

          expect(results).toEqual([join(loopDir, "a.md"), join(loopDir, "sub", "b.md")]);
        });

        it("should terminate on two directories linking to each other", async () => {
          const mutualDir = join(testDir, "mutual-loop");
          await writeFileContent(join(mutualDir, "a", "a.md"), "a");
          await writeFileContent(join(mutualDir, "c", "c.md"), "c");
          await symlink(join("..", "c"), join(mutualDir, "a", "b"));
          await symlink(join("..", "a"), join(mutualDir, "c", "d"));

          const results = await findFilesByGlobs("**/*.md", { cwd: mutualDir, type: "file" });

          expect(results).toEqual([join(mutualDir, "a", "a.md"), join(mutualDir, "c", "c.md")]);
        });

        it("should not let one pattern's walk cut another pattern's walk short", async () => {
          // `*.txt` reads the root; `sub/*.md` starts its own walk at `sub -> .`, which
          // must not count the root read by the other pattern as its ancestor.
          const loopDir = join(testDir, "loop-across-patterns");
          await writeFileContent(join(loopDir, "a.md"), "a");
          await writeFileContent(join(loopDir, "x.txt"), "x");
          await symlink(".", join(loopDir, "sub"));

          const results = await findFilesByGlobs(["*.txt", "sub/*.md"], {
            cwd: loopDir,
            type: "file",
          });

          expect(results).toEqual([join(loopDir, "sub", "a.md"), join(loopDir, "x.txt")]);
        });

        it.each(["!a.*", "/tmp/*.md", "C:/tmp/*.md", "C:\\tmp\\*.md", "\\\\server\\share\\*.md"])(
          "should refuse the pattern %j",
          async (pattern) => {
            // An exclusion belongs in `ignore`, an absolute directory in `cwd`.
            await expect(findFilesByGlobs(["*.md", pattern], { cwd: testDir })).rejects.toThrow(
              "Unsupported file search pattern",
            );
            await expect(
              findFilesByGlobs("*.md", { cwd: testDir, ignore: [pattern] }),
            ).rejects.toThrow("Unsupported file search pattern");
          },
        );

        it("should still walk a link to a directory above the walk root", async () => {
          // `up -> ..` leaves the walk, so its files are reachable through it; only the
          // descent back into the walk root through `up/<root>` repeats a directory.
          const parentDir = join(testDir, "link-to-parent");
          const rootDir = join(parentDir, "root");
          await writeFileContent(join(parentDir, "outside.md"), "outside");
          await writeFileContent(join(rootDir, "inside.md"), "inside");
          await symlink("..", join(rootDir, "up"));

          const results = await findFilesByGlobs("**/*.md", { cwd: rootDir, type: "file" });

          expect(results).toEqual([join(rootDir, "inside.md"), join(rootDir, "up", "outside.md")]);
        });

        it("should represent a file by its real path rather than by a directory alias", async () => {
          // The alias sorts before the real directory, so a representative
          // chosen by sort order alone would hide `zzz` entirely and leave the
          // generated tree without the path the SKILL.md refers to.
          const aliasDir = join(testDir, "real-over-alias");
          const realSubDir = join(aliasDir, "zzz");
          await writeFileContent(join(realSubDir, "x.md"), "content");
          await symlink(realSubDir, join(aliasDir, "aaa"));

          const results = await findFilesByGlobs("**/*", {
            cwd: aliasDir,
            type: "file",
            dot: true,
          });

          expect(results).toEqual([join(realSubDir, "x.md")]);
        });

        it("should represent a file by its real path when the glob leads through a link", async () => {
          // Testing a candidate against the identity `realpath` returns only
          // settles it for an already resolved path. Reached through a link of
          // its own — the shape a linked checkout or a `/tmp` that is itself a
          // link produces — no candidate equals the identity, and the alias
          // would win the tie-break and hide `zzz` again.
          const aliasDir = join(testDir, "real-over-alias-via-link");
          const realSubDir = join(aliasDir, "zzz");
          await writeFileContent(join(realSubDir, "x.md"), "content");
          await symlink(realSubDir, join(aliasDir, "aaa"));
          const viaLink = join(testDir, "via-link");
          await symlink(aliasDir, viaLink);

          const results = await findFilesByGlobs("**/*", { cwd: viaLink, type: "file", dot: true });

          expect(results).toEqual([join(viaLink, "zzz", "x.md")]);
        });

        it("should represent a file by its flat real path rather than through a cycle", async () => {
          // The link name sorts before the file name, so the deepest path the
          // cycle produces would otherwise win and be written out as a real
          // directory chain on generate.
          const cycleDir = join(testDir, "real-over-cycle");
          const nestedDir = join(cycleDir, "sub");
          await writeFileContent(join(nestedDir, "note.md"), "note");
          await symlink(cycleDir, join(nestedDir, "aaa"));

          const results = await findFilesByGlobs("**/*", {
            cwd: cycleDir,
            type: "file",
            dot: true,
          });

          expect(results).toEqual([join(nestedDir, "note.md")]);
        });

        it("should return one path when a link and the file it points at sit side by side", async () => {
          const sideBySideDir = join(testDir, "side-by-side");
          const realFile = join(sideBySideDir, "real.md");
          const linkedFile = join(sideBySideDir, "linked.md");
          await writeFileContent(realFile, "content");
          await symlink(realFile, linkedFile);

          const results = await findFilesByGlobs("*.md", { cwd: sideBySideDir, type: "file" });

          // One file is one result, however many names reach it: a discovery glob
          // asks what exists, and reading the same bytes once per link is what a
          // tree of links to one file would otherwise cost. A skill directory,
          // which does carry every name it ships, walks its own tree instead.
          expect(results).toEqual([realFile]);
        });

        it("should represent an aliased path in a subdirectory by the file it points at", async () => {
          const skillDir = join(testDir, "alias-skill");
          const realFile = join(skillDir, "reference.md");
          const docsDir = join(skillDir, "docs");
          await writeFileContent(realFile, "reference");
          await ensureDir(docsDir);
          await symlink(realFile, join(docsDir, "reference.md"));

          const results = await findFilesByGlobs("**/*.md", { cwd: skillDir, type: "file" });

          // The alias resolves to the file above it, so the real path represents
          // it. (A skill that ships both names keeps both: its supporting files
          // come from its own walk, not from here.)
          expect(results).toEqual([realFile]);
        });

        it("should represent a plainly named link by the hidden file it points at", async () => {
          const realFile = join(testDir, ".env.example");
          const aliasFile = join(testDir, "zz-alias.example");
          await writeFileContent(realFile, "TOKEN=");
          await symlink(realFile, aliasFile);

          const results = await findFilesByGlobs("*.example", {
            cwd: testDir,
            type: "file",
            dot: true,
          });

          // Both names reach one file, and the real one represents it.
          expect(results).toEqual([realFile]);
        });
      });
    });
  });

  describe("file removal", () => {
    describe("removeFile", () => {
      it("should remove existing file", async () => {
        const filePath = join(testDir, "toremove.txt");
        await writeFileContent(filePath, "content");

        expect(await fileExists(filePath)).toBe(true);

        await removeFile(filePath);

        expect(await fileExists(filePath)).toBe(false);
      });

      it("should not fail for non-existent file", async () => {
        const filePath = join(testDir, "nonexistent.txt");
        await expect(removeFile(filePath)).resolves.toBeUndefined();
      });

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "should stay best-effort for a file it cannot unlink",
        async () => {
          const dirPath = join(testDir, "readonly");
          const filePath = join(dirPath, "file.txt");
          await writeFileContent(filePath, "content");
          await chmod(dirPath, 0o555);
          try {
            await expect(removeFile(filePath)).resolves.toBeUndefined();
            expect(await fileExists(filePath)).toBe(true);
          } finally {
            await chmod(dirPath, 0o755);
          }
        },
      );
    });

    describe("tryRemoveFile", () => {
      it("should remove a file and report nothing", async () => {
        const filePath = join(testDir, "toremove.txt");
        await writeFileContent(filePath, "content");

        expect(await tryRemoveFile(filePath)).toBeUndefined();
        expect(await fileExists(filePath)).toBe(false);
      });

      it("should report nothing for a file that is already gone", async () => {
        expect(await tryRemoveFile(join(testDir, "nonexistent.txt"))).toBeUndefined();
      });

      it("should report nothing for a path below a file, which cannot hold one", async () => {
        // `rm` answers ENOTDIR here; the file asked about is not there all the same.
        const parentFile = join(testDir, "a-file");
        await writeFileContent(parentFile, "content");

        expect(await tryRemoveFile(join(parentFile, "child.md"))).toBeUndefined();
        await expect(removeFileOrThrow(join(parentFile, "child.md"))).resolves.toBeUndefined();
        expect(await readFileContent(parentFile)).toBe("content");
      });

      it("should hand back the error for an existing file named with a trailing separator", async () => {
        // `rm` answers ENOTDIR here too, but the file is still there.
        const filePath = join(testDir, "kept.md");
        await writeFileContent(filePath, "content");

        for (const spelled of [
          `${filePath}/`,
          ...(process.platform === "win32" ? [`${filePath}\\`] : []),
        ]) {
          expect(await tryRemoveFile(spelled), spelled).toBeInstanceOf(Error);
          await expect(removeFileOrThrow(spelled)).rejects.toBeInstanceOf(Error);
        }
        expect(await readFileContent(filePath)).toBe("content");
      });

      it("should hand back an error for a directory and leave it", async () => {
        const dirPath = join(testDir, "a-directory");
        await writeFileContent(join(dirPath, "file.txt"), "content");

        expect(await tryRemoveFile(dirPath)).toBeInstanceOf(Error);
        expect(await directoryExists(dirPath)).toBe(true);
      });

      it.skipIf(process.platform === "win32")(
        "should remove a dangling link rather than read it as already gone",
        async () => {
          const linkPath = join(testDir, "dangling.md");
          await symlink(join(testDir, "missing-target.md"), linkPath);

          expect(await tryRemoveFile(linkPath)).toBeUndefined();
          await expect(lstat(linkPath)).rejects.toMatchObject({ code: "ENOENT" });
        },
      );

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "should hand back the error for a file in a directory it may not write",
        async () => {
          const dirPath = join(testDir, "readonly");
          const filePath = join(dirPath, "file.txt");
          await writeFileContent(filePath, "content");
          await chmod(dirPath, 0o555);
          try {
            expect(await tryRemoveFile(filePath)).toMatchObject({ code: "EACCES" });
            await expect(removeFileOrThrow(filePath)).rejects.toMatchObject({ code: "EACCES" });
            expect(await fileExists(filePath)).toBe(true);
          } finally {
            await chmod(dirPath, 0o755);
          }
        },
      );
    });

    describe("removeDirectory", () => {
      it("should remove directory and its contents", async () => {
        const dirPath = join(testDir, "toremove");
        await ensureDir(dirPath);
        await writeFileContent(join(dirPath, "file.txt"), "content");

        expect(await directoryExists(dirPath)).toBe(true);

        await removeDirectory(dirPath);

        expect(await directoryExists(dirPath)).toBe(false);
      });

      it("should prevent removal of dangerous paths", async () => {
        const dangerousPaths = [".", "/", "~", "src", "node_modules", ""];

        for (const path of dangerousPaths) {
          await expect(removeDirectory(path)).resolves.toBeUndefined();
        }
      });

      it("should not fail for non-existent directory", async () => {
        const dirPath = join(testDir, "nonexistent");
        await expect(removeDirectory(dirPath)).resolves.toBeUndefined();
      });

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "should stay best-effort for a directory it cannot empty",
        async () => {
          const dirPath = join(testDir, "locked");
          await writeFileContent(join(dirPath, "file.txt"), "content");
          await chmod(dirPath, 0o000);
          try {
            await expect(removeDirectory(dirPath)).resolves.toBeUndefined();
            expect(await directoryExists(dirPath)).toBe(true);
          } finally {
            await chmod(dirPath, 0o755);
          }
        },
      );
    });

    describe("tryRemoveDirectory", () => {
      it("should remove a directory and its contents and report nothing", async () => {
        const dirPath = join(testDir, "toremove");
        await writeFileContent(join(dirPath, "nested", "file.txt"), "content");

        expect(await tryRemoveDirectory(dirPath)).toBeUndefined();
        expect(await directoryExists(dirPath)).toBe(false);
      });

      it("should report nothing for a directory that is already gone", async () => {
        expect(await tryRemoveDirectory(join(testDir, "nonexistent"))).toBeUndefined();
      });

      it("should hand back an error for the dangerous paths it refuses", async () => {
        // The path is still there, so "nothing left to remove" would be wrong.
        for (const path of [".", "/", "~", "src", "node_modules", ""]) {
          const error = await tryRemoveDirectory(path);
          expect(error).toBeInstanceOf(Error);
          expect(error?.message).toBe(`Refusing to remove the directory ${JSON.stringify(path)}`);
        }
      });

      it.skipIf(process.platform === "win32")(
        "should remove a dangling link rather than read it as already gone",
        async () => {
          const linkPath = join(testDir, "dangling");
          await symlink(join(testDir, "missing-target"), linkPath);

          expect(await tryRemoveDirectory(linkPath)).toBeUndefined();
          await expect(lstat(linkPath)).rejects.toMatchObject({ code: "ENOENT" });
        },
      );

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "should hand back the error for a directory below one it may not search",
        async () => {
          // A following `stat` fails here too, which an existence check would
          // have read as "already gone".
          const parent = join(testDir, "sealed");
          const dirPath = join(parent, "child");
          await writeFileContent(join(dirPath, "file.txt"), "content");
          await chmod(parent, 0o000);
          try {
            const error = await tryRemoveDirectory(dirPath);

            expect(error).toBeInstanceOf(Error);
            expect(error).toMatchObject({ code: "EACCES" });
          } finally {
            await chmod(parent, 0o755);
          }
          expect(await directoryExists(dirPath)).toBe(true);
        },
      );

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "should hand back the error for a mode-000 directory it cannot empty",
        async () => {
          const dirPath = join(testDir, "locked");
          await writeFileContent(join(dirPath, "file.txt"), "content");
          await chmod(dirPath, 0o000);
          try {
            const error = await tryRemoveDirectory(dirPath);

            expect(error).toBeInstanceOf(Error);
            expect(error).toMatchObject({ code: "EACCES" });
            expect(await directoryExists(dirPath)).toBe(true);
          } finally {
            await chmod(dirPath, 0o755);
          }
        },
      );
    });
  });

  describe("getHomeDirectory", () => {
    it("should throw error in test environment", () => {
      // getHomeDirectory() must be mocked in test environment
      expect(() => getHomeDirectory()).toThrow(
        "getHomeDirectory() must be mocked in test environment",
      );
    });
  });

  describe("validateOutputRoot", () => {
    describe("should allow safe paths", () => {
      it("should allow simple directory names", () => {
        expect(() => validateOutputRoot("src")).not.toThrow();
        expect(() => validateOutputRoot("config")).not.toThrow();
      });

      it("should allow nested relative paths", () => {
        expect(() => validateOutputRoot("path/to/dir")).not.toThrow();
        expect(() => validateOutputRoot("deeply/nested/path/here")).not.toThrow();
      });

      it("should allow paths with dots in names", () => {
        expect(() => validateOutputRoot(RULESYNC_RELATIVE_DIR_PATH)).not.toThrow();
        expect(() => validateOutputRoot("my.project")).not.toThrow();
      });

      it("should allow absolute paths within current directory", () => {
        // Absolute paths are now allowed as outputRoots are resolved to absolute paths
        const safePath = resolve(testDir, "safe/path");
        expect(() => validateOutputRoot(safePath)).not.toThrow();
      });
    });

    describe("should reject path traversal", () => {
      it("should reject parent directory reference", () => {
        expect(() => validateOutputRoot("..")).toThrow("Path traversal detected");
      });

      it("should reject multiple parent directory references", () => {
        expect(() => validateOutputRoot("../..")).toThrow("Path traversal detected");
        expect(() => validateOutputRoot("../../../../../../etc")).toThrow(
          "Path traversal detected",
        );
      });

      it("should reject path traversal in middle of path", () => {
        expect(() => validateOutputRoot("foo/../bar")).toThrow("Path traversal detected");
        expect(() => validateOutputRoot("path/../../sensitive")).toThrow("Path traversal detected");
      });

      it("should reject path traversal at end", () => {
        expect(() => validateOutputRoot("foo/bar/..")).toThrow("Path traversal detected");
      });
    });

    describe("should reject empty strings", () => {
      it("should reject empty string", () => {
        expect(() => validateOutputRoot("")).toThrow("cannot be an empty string");
      });

      it("should reject whitespace-only strings", () => {
        expect(() => validateOutputRoot("   ")).toThrow("cannot be an empty string");
        expect(() => validateOutputRoot("\t")).toThrow("cannot be an empty string");
        expect(() => validateOutputRoot("\n")).toThrow("cannot be an empty string");
      });
    });

    describe("should accept current-directory shortcuts", () => {
      // These are functionally equivalent to omitting the option. Resolver
      // paths normalize them via `resolve()` before validation, but direct
      // programmatic callers can pass them too — accept them to avoid a
      // surprise breaking change.
      it("should accept `.`", () => {
        expect(() => validateOutputRoot(".")).not.toThrow();
      });

      it("should accept `./`", () => {
        expect(() => validateOutputRoot("./")).not.toThrow();
      });

      it("should accept `.\\`", () => {
        expect(() => validateOutputRoot(".\\")).not.toThrow();
      });
    });

    describe("edge cases", () => {
      it("should handle normalized paths correctly", () => {
        // After normalization, these should be caught
        expect(() => validateOutputRoot("./foo/../../../etc")).toThrow("Path traversal detected");
      });

      it("should allow dot directories that are not parent references", () => {
        expect(() => validateOutputRoot(".config")).not.toThrow();
        expect(() => validateOutputRoot(".local/share")).not.toThrow();
      });
    });

    describe("absolute paths", () => {
      it("should allow normalized absolute paths that do not contain '..' segments", () => {
        expect(() => validateOutputRoot("/usr/local/share")).not.toThrow();
        expect(() => validateOutputRoot("/Users/someone/project")).not.toThrow();
      });

      it("should allow absolute paths outside the current working directory", () => {
        // The traversal check intentionally does not apply to absolute paths
        // (callers may point at anything). This guards against over-eager
        // rejection of legitimate central-rules directories.
        expect(() => validateOutputRoot("/tmp")).not.toThrow();
      });

      it("should reject the filesystem root", () => {
        // The filesystem root is almost certainly a misconfiguration, not a
        // real source directory.
        expect(() => validateOutputRoot("/")).toThrow("must not be the filesystem root");
      });

      it("should reject unnormalized absolute paths containing '..' segments", () => {
        // The defense-in-depth segment check catches `..` first.
        expect(() => validateOutputRoot("/foo/../bar")).toThrow("Path traversal detected");
        expect(() => validateOutputRoot("/foo/../../etc")).toThrow("Path traversal detected");
        expect(() => validateOutputRoot("/..")).toThrow("Path traversal detected");
      });

      it("should reject unnormalized absolute paths with redundant segments", () => {
        // Paths without `..` but still unnormalized (e.g. `//`, `/./`) are
        // rejected by the normalized-equality check.
        expect(() => validateOutputRoot("/foo//bar")).toThrow("must be a normalized absolute path");
        expect(() => validateOutputRoot("/foo/./bar")).toThrow(
          "must be a normalized absolute path",
        );
      });

      it("should accept POSIX absolute paths whose components contain literal backslashes", () => {
        // On POSIX `\` is a regular filename character, not a separator. The
        // segment check intentionally only treats `/` as a separator on POSIX
        // so that legitimate filenames like `/srv/foo\bar` are not falsely
        // rejected. (See platform-aware split in `validateOutputRoot`.) On
        // Windows, the same input would be split on both `/` and `\` and
        // rejected because `..` becomes a segment.
        if (process.platform === "win32") {
          expect(() => validateOutputRoot("/foo\\..\\bar")).toThrow("Path traversal detected");
        } else {
          // On POSIX, the input is `resolve()`-equal to itself (no traversal
          // is collapsed because `\..\` is not a path component), so the
          // normalized-equality check passes too.
          expect(() => validateOutputRoot("/foo\\..\\bar")).not.toThrow();
        }
      });
    });
  });

  describe("toKebabCaseFilename", () => {
    describe("basic conversions", () => {
      it("should convert PascalCase to kebab-case", () => {
        expect(toKebabCaseFilename("CodingGuidelines.md")).toBe("coding-guidelines.md");
        expect(toKebabCaseFilename("MyFile.md")).toBe("my-file.md");
        expect(toKebabCaseFilename("APIReference.md")).toBe("api-reference.md");
      });

      it("should convert camelCase to kebab-case", () => {
        expect(toKebabCaseFilename("codingGuidelines.md")).toBe("coding-guidelines.md");
        expect(toKebabCaseFilename("myFile.md")).toBe("my-file.md");
        expect(toKebabCaseFilename("apiReference.md")).toBe("api-reference.md");
      });

      it("should convert snake_case to kebab-case", () => {
        expect(toKebabCaseFilename("coding_guidelines.md")).toBe("coding-guidelines.md");
        expect(toKebabCaseFilename("my_file.md")).toBe("my-file.md");
        expect(toKebabCaseFilename("api_reference.md")).toBe("api-reference.md");
      });

      it("should convert SCREAMING_SNAKE_CASE to kebab-case", () => {
        expect(toKebabCaseFilename("CODING_GUIDELINES.md")).toBe("coding-guidelines.md");
        expect(toKebabCaseFilename("MY_FILE.md")).toBe("my-file.md");
        expect(toKebabCaseFilename("API_REFERENCE.md")).toBe("api-reference.md");
      });
    });

    describe("mixed formats", () => {
      it("should handle mixed case and underscores", () => {
        // kebabCase adds hyphens before numbers
        expect(toKebabCaseFilename("API_Guide_v2.md")).toBe("api-guide-v-2.md");
        expect(toKebabCaseFilename("My_CodingStyle.md")).toBe("my-coding-style.md");
      });

      it("should handle spaces", () => {
        expect(toKebabCaseFilename("Coding Guidelines.md")).toBe("coding-guidelines.md");
        expect(toKebabCaseFilename("My File Name.md")).toBe("my-file-name.md");
      });

      it("should handle multiple consecutive separators", () => {
        expect(toKebabCaseFilename("my___file.md")).toBe("my-file.md");
        expect(toKebabCaseFilename("my---file.md")).toBe("my-file.md");
        expect(toKebabCaseFilename("my   file.md")).toBe("my-file.md");
      });
    });

    describe("edge cases", () => {
      it("should preserve already kebab-case filenames", () => {
        expect(toKebabCaseFilename("coding-guidelines.md")).toBe("coding-guidelines.md");
        expect(toKebabCaseFilename("my-file.md")).toBe("my-file.md");
      });

      it("should preserve file extensions", () => {
        expect(toKebabCaseFilename("MyFile.txt")).toBe("my-file.txt");
        // Everything before the last dot is the name
        expect(toKebabCaseFilename("MyFile.test.ts")).toBe("my-file-test.ts");
        expect(toKebabCaseFilename("MyFile")).toBe("my-file");
      });

      it("should handle filenames with numbers", () => {
        // kebabCase adds hyphens before numbers
        expect(toKebabCaseFilename("version2.md")).toBe("version-2.md");
        expect(toKebabCaseFilename("File123.md")).toBe("file-123.md");
        expect(toKebabCaseFilename("v2APIGuide.md")).toBe("v-2-api-guide.md");
      });

      it("should remove leading and trailing hyphens", () => {
        expect(toKebabCaseFilename("-MyFile-.md")).toBe("my-file.md");
        expect(toKebabCaseFilename("_MyFile_.md")).toBe("my-file.md");
      });

      it("should handle single word filenames", () => {
        expect(toKebabCaseFilename("README.md")).toBe("readme.md");
        expect(toKebabCaseFilename("file.md")).toBe("file.md");
      });

      it("should handle empty or minimal names", () => {
        // ".md" has no name before extension, so extension becomes the name
        expect(toKebabCaseFilename(".md")).toBe("md");
        expect(toKebabCaseFilename("a.md")).toBe("a.md");
      });
    });

    describe("real-world examples", () => {
      it("should convert typical rule filenames", () => {
        expect(toKebabCaseFilename("CodingGuidelines.md")).toBe("coding-guidelines.md");
        expect(toKebabCaseFilename("TestingStrategy.md")).toBe("testing-strategy.md");
        expect(toKebabCaseFilename("API_Documentation.md")).toBe("api-documentation.md");
        expect(toKebabCaseFilename("ProjectOverview.md")).toBe("project-overview.md");
      });
    });
  });

  describe("checkPathTraversal", () => {
    it("should allow simple relative paths", () => {
      expect(() =>
        checkPathTraversal({ relativePath: "foo.md", intendedRootDir: testDir }),
      ).not.toThrow();
      expect(() =>
        checkPathTraversal({ relativePath: join("sub", "foo.md"), intendedRootDir: testDir }),
      ).not.toThrow();
    });

    it("should allow deeply nested paths", () => {
      expect(() =>
        checkPathTraversal({
          relativePath: join("a", "b", "c", "d", "e", "f.md"),
          intendedRootDir: testDir,
        }),
      ).not.toThrow();
    });

    it("should reject paths with .. segments", () => {
      expect(() =>
        checkPathTraversal({ relativePath: join("..", "escape.md"), intendedRootDir: testDir }),
      ).toThrow("Path traversal detected");
      expect(() =>
        checkPathTraversal({
          relativePath: join("sub", "..", "..", "escape.md"),
          intendedRootDir: testDir,
        }),
      ).toThrow("Path traversal detected");
    });

    it("should reject paths with .. even if they resolve inside root", () => {
      expect(() =>
        checkPathTraversal({
          relativePath: "sub/../file.md",
          intendedRootDir: testDir,
        }),
      ).toThrow("Path traversal detected");
    });
  });

  describe("fileExistsStrict", () => {
    it("should return true for an existing file", async () => {
      const filepath = join(testDir, "present.md");
      await writeFileContent(filepath, "content");

      expect(await fileExistsStrict(filepath)).toBe(true);
    });

    it("should return false for a path that is genuinely absent", async () => {
      expect(await fileExistsStrict(join(testDir, "absent.md"))).toBe(false);
    });

    it("should throw when the path cannot be inspected at all", async () => {
      // A directory used as a parent component makes `stat` fail with ENOTDIR
      // rather than ENOENT, which is the "we cannot tell" case this guards.
      const filepath = join(testDir, "file.md");
      await writeFileContent(filepath, "content");

      await expect(fileExistsStrict(join(filepath, "child.md"))).rejects.toThrow();
    });

    it.skipIf(process.platform === "win32")(
      "should throw for a symlink whose target does not exist",
      async () => {
        const linkPath = join(testDir, "link.md");
        await symlink(join(testDir, "gone.md"), linkPath);

        await expect(fileExistsStrict(linkPath)).rejects.toThrow(
          "is a symbolic link whose target does not exist",
        );
      },
    );
  });

  describe("isPresentButUnresolvable", () => {
    it("should return false for a path that is genuinely absent", async () => {
      expect(await isPresentButUnresolvable(join(testDir, "absent"))).toBe(false);
    });

    it("should return false for a path that resolves", async () => {
      const dirPath = join(testDir, "present");
      await ensureDir(dirPath);

      expect(await isPresentButUnresolvable(dirPath)).toBe(false);
    });

    it.skipIf(process.platform === "win32")(
      "should return true for a symlink whose target does not exist",
      async () => {
        const linkPath = join(testDir, "shared");
        await symlink(join(testDir, "gone"), linkPath);

        expect(await isPresentButUnresolvable(linkPath)).toBe(true);
      },
    );
  });

  describe("isPathAbsent", () => {
    it("should return true when nothing is at the path or its parent is a file", async () => {
      const filePath = join(testDir, "present.md");
      await writeFileContent(filePath, "content");

      expect(await isPathAbsent(join(testDir, "absent"))).toBe(true);
      expect(await isPathAbsent(join(filePath, "child"))).toBe(true);
      expect(await isPathAbsent(filePath)).toBe(false);
    });

    it.skipIf(process.platform === "win32")(
      "should return false for a broken symlink",
      async () => {
        const linkPath = join(testDir, "broken");
        await symlink(join(testDir, "gone"), linkPath);

        expect(await isPathAbsent(linkPath)).toBe(false);
      },
    );
  });

  describe("isFileSystemError", () => {
    it("should recognize an errno-carrying error", () => {
      expect(isFileSystemError(Object.assign(new Error("denied"), { code: "EACCES" }))).toBe(true);
    });

    it("should recognize an errno buried in the cause chain", () => {
      const cause = Object.assign(new Error("loop"), { code: "ELOOP" });

      expect(isFileSystemError(new Error("could not load", { cause }))).toBe(true);
    });

    it("should not treat a parse failure as a filesystem failure", () => {
      // The whole point of the split: an unparseable file is skipped, an
      // unreadable one fails the run.
      expect(isFileSystemError(new Error("Invalid frontmatter in a.md"))).toBe(false);
    });

    it("should not treat a non-errno code as a filesystem failure", () => {
      expect(isFileSystemError(Object.assign(new Error("nope"), { code: "invalid_value" }))).toBe(
        false,
      );
    });
  });

  describe("directoryExistsStrict", () => {
    it("should return true for an existing directory", async () => {
      const dirPath = join(testDir, "present");
      await ensureDir(dirPath);

      expect(await directoryExistsStrict(dirPath)).toBe(true);
    });

    it("should return false for a path that is genuinely absent", async () => {
      expect(await directoryExistsStrict(join(testDir, "absent"))).toBe(false);
    });

    it("should throw for an existing path that is not a directory", async () => {
      const filepath = join(testDir, "file.md");
      await writeFileContent(filepath, "content");

      // Answering `false` here would put a misconfigured source path back in
      // the same bucket as an empty source tree, which is what the strict
      // variant exists to separate.
      await expect(directoryExistsStrict(filepath)).rejects.toThrow(
        "exists but is not a directory",
      );
    });

    it.skipIf(process.platform === "win32")(
      "should throw for a directory symlink whose target does not exist",
      async () => {
        const linkPath = join(testDir, "shared");
        await symlink(join(testDir, "gone"), linkPath);

        await expect(directoryExistsStrict(linkPath)).rejects.toThrow(
          "is a symbolic link whose target does not exist",
        );
      },
    );
  });
});

describe("landingEntersVcsMetadata", () => {
  const root = resolve("/project");

  it.each([".git", ".GIT", ".hg", ".svn", ".jj", ".git.", ".git ", ".git::$DATA", "GIT~1"])(
    "reports a landing in %s that the spelling does not name",
    (dir) => {
      expect(
        landingEntersVcsMetadata({
          rootPath: root,
          targetPath: join(root, "CLAUDE.md"),
          relativeLanding: join(dir, "config"),
        }),
      ).toBe(true);
    },
  );

  it("allows a path spelled into .git", () => {
    expect(
      landingEntersVcsMetadata({
        rootPath: root,
        targetPath: join(root, ".git", "info", "exclude"),
        relativeLanding: join(".git", "info", "exclude"),
      }),
    ).toBe(false);
  });

  it("allows a landing elsewhere in the root", () => {
    expect(
      landingEntersVcsMetadata({
        rootPath: root,
        targetPath: join(root, "CLAUDE.md"),
        relativeLanding: join("docs", ".gitkeep"),
      }),
    ).toBe(false);
  });
});

describe("assertLandingOutsideVcsMetadata", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  it.skipIf(process.platform === "win32")("refuses a dangling link into .git/hooks", async () => {
    await ensureDir(join(testDir, ".git", "hooks"));
    await symlink(join(".git", "hooks", "pre-commit"), join(testDir, "AGENTS.md"));

    await expect(
      assertLandingOutsideVcsMetadata({
        rootPath: testDir,
        targetPath: join(testDir, "AGENTS.md"),
      }),
    ).rejects.toThrow(PathOutsideRootError);
  });

  it.skipIf(process.platform === "win32")("refuses a link cycle", async () => {
    await symlink("b", join(testDir, "a"));
    await symlink("a", join(testDir, "b"));

    await expect(
      assertLandingOutsideVcsMetadata({ rootPath: testDir, targetPath: join(testDir, "a", "x") }),
    ).rejects.toThrow("link cycle");
  });

  it.skipIf(process.platform === "win32")("allows a link that stays outside .git", async () => {
    await ensureDir(join(testDir, "shared"));
    await symlink("shared", join(testDir, "linked"));

    await expect(
      assertLandingOutsideVcsMetadata({
        rootPath: testDir,
        targetPath: join(testDir, "linked", "SKILL.md"),
      }),
    ).resolves.toBeUndefined();
  });
});

describe("writeFileContentAtomic", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  beforeEach(async () => ({ testDir, cleanup } = await setupTestDirectory()));
  afterEach(async () => await cleanup());
  const skipOnWindows = it.skipIf(process.platform === "win32");

  it("should create parent dirs, replace atomically, leave no temp files, and clean up on rename or beforeRename failure", async () => {
    const targetPath = join(testDir, "nested", "settings.json");
    await writeFileContentAtomic(targetPath, '{"a":1}\n');
    await writeFileContentAtomic(targetPath, '{"a":2}\n');
    expect(await readFileContent(targetPath)).toBe('{"a":2}\n');
    expect(await listDirectoryEntryNames(join(testDir, "nested"))).toEqual(["settings.json"]);

    await expect(
      writeFileContentAtomic(targetPath, '{"a":99}\n', {
        beforeRename: () => {
          throw new Error("lock lost before rename");
        },
      }),
    ).rejects.toThrow("lock lost before rename");
    expect(await readFileContent(targetPath)).toBe('{"a":2}\n');
    expect(await listDirectoryEntryNames(join(testDir, "nested"))).toEqual(["settings.json"]);

    const dirTarget = join(testDir, "existing-dir");
    await ensureDir(dirTarget);
    await expect(writeFileContentAtomic(dirTarget, '{"a":1}\n')).rejects.toThrow();
    expect(await listDirectoryEntryNames(testDir)).toEqual(["existing-dir", "nested"]);
  });

  skipOnWindows("should preserve POSIX permissions and existing or dangling symlinks", async () => {
    const targetPath = join(testDir, "settings.json");
    await writeFileContent(targetPath, '{"a":1}\n');
    await chmod(targetPath, 0o600);
    await writeFileContentAtomic(targetPath, '{"a":2}\n');
    expect((await stat(targetPath)).mode & 0o777).toBe(0o600);

    const linkPath = join(testDir, "linked-settings.json");
    await symlink(targetPath, linkPath);
    await writeFileContentAtomic(linkPath, '{"a":3}\n');
    expect(await readFileContent(targetPath)).toBe('{"a":3}\n');
    expect(await realpath(linkPath)).toBe(await realpath(targetPath));

    const danglingTarget = join(testDir, "dotfiles", "dangling-settings.json");
    const danglingLink = join(testDir, "dangling-link.json");
    await symlink(danglingTarget, danglingLink);
    await writeFileContentAtomic(danglingLink, '{"a":4}\n');
    expect(await readFileContent(danglingTarget)).toBe('{"a":4}\n');
    expect(await realpath(danglingLink)).toBe(await realpath(danglingTarget));
    expect(await listDirectoryEntryNames(join(testDir, "dotfiles"))).toEqual([
      "dangling-settings.json",
    ]);
  });

  // The only change of owner an unprivileged user may make is to another group
  // of their own.
  const otherGroup = process.getgroups?.().find((gid) => gid !== process.getgid?.() && gid !== 0);
  it.skipIf(otherGroup === undefined)("should keep the owner of the file it replaces", async () => {
    const targetPath = join(testDir, "settings.json");
    await writeFileContent(targetPath, '{"a":1}\n');
    await chown(targetPath, process.getuid!(), otherGroup!);
    const logger = createMockLogger();
    await writeFileContentAtomic(targetPath, '{"a":2}\n', { logger });
    expect(await readFileContent(targetPath)).toBe('{"a":2}\n');
    expect((await stat(targetPath)).gid).toBe(otherGroup);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  skipOnWindows("should create a file with the given mode and keep an existing one's", async () => {
    const targetPath = join(testDir, "settings.json");
    await writeFileContentAtomic(targetPath, "{}\n", { newFileMode: 0o600 });
    expect((await stat(targetPath)).mode & 0o777).toBe(0o600);
    await chmod(targetPath, 0o644);
    await writeFileContentAtomic(targetPath, "{}\n", { newFileMode: 0o600 });
    expect((await stat(targetPath)).mode & 0o777).toBe(0o644);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "should write although the directory cannot be listed for old temp files",
    async () => {
      const dir = join(testDir, "write-only");
      await ensureDir(dir);
      await chmod(dir, 0o300);
      try {
        await writeFileContentAtomic(join(dir, "a.json"), "{}\n", { removeStaleTempFiles: true });
      } finally {
        await chmod(dir, 0o755);
      }
      expect(await listDirectoryEntryNames(dir)).toEqual(["a.json"]);
    },
  );

  it("should remove temp files of its own naming for the same file only when asked to", async () => {
    const targetPath = join(testDir, "settings.json");
    const stale = ".settings.json.rulesync-1-0123456789ab.tmp";
    const other = ".settings.json.rulesync-1-backup.tmp";
    await writeFileContent(join(testDir, stale), "{}");
    await writeFileContent(join(testDir, other), "{}");
    await writeFileContentAtomic(targetPath, "{}\n");
    expect(await listDirectoryEntryNames(testDir)).toEqual([stale, other, "settings.json"]);
    await writeFileContentAtomic(targetPath, "{}\n", { removeStaleTempFiles: true });
    expect(await listDirectoryEntryNames(testDir)).toEqual([other, "settings.json"]);
  });

  it("refuses to write when the directory inode swaps to an adjacent 64-bit value", async () => {
    const dir = join(testDir, "nested");
    const targetPath = join(dir, "settings.json");
    await writeFileContentAtomic(targetPath, '{"a":1}\n');

    let dirStatCalls = 0;
    statOverride.current = (path, stats, options) => {
      if (path !== dir) return stats;
      const ino = dirStatCalls++ === 0 ? 2n ** 60n : 2n ** 60n + 1n;
      return Object.create(stats, {
        dev: { value: options?.bigint ? 1n : 1 },
        ino: { value: options?.bigint ? ino : Number(ino) },
      });
    };
    try {
      await expect(writeFileContentAtomic(targetPath, '{"a":2}\n')).rejects.toThrow(
        "its directory was just replaced",
      );
    } finally {
      statOverride.current = undefined;
    }
    expect(await readFileContent(targetPath)).toBe('{"a":1}\n');
    expect(await listDirectoryEntryNames(dir)).toEqual(["settings.json"]);
  });
});

describe("isSameInode", () => {
  it("distinguishes adjacent 64-bit inodes without double rounding", () => {
    const base = 2n ** 60n;
    expect(Number(base)).toBe(Number(base + 1n));
    expect(isSameInode({ dev: 1n, ino: base }, { dev: 1n, ino: base })).toBe(true);
    expect(isSameInode({ dev: 1n, ino: base }, { dev: 1n, ino: base + 1n })).toBe(false);
    expect(isSameInode({ dev: 1n, ino: base }, { dev: 2n, ino: base })).toBe(false);
  });
});

describe("createFileContent", () => {
  it("should create a file and its directory, and never replace one", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const filePath = join(testDir, "nested", "settings.json");
      await createFileContent({ filePath, content: "first", mode: 0o600 });
      await expect(
        createFileContent({ filePath, content: "second", mode: 0o600 }),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(await readFileContent(filePath)).toBe("first");
      if (process.platform !== "win32") expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    } finally {
      await cleanup();
    }
  });
});
