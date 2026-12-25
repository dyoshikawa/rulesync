import { chmod, symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setupTestDirectory } from "../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../utils/file.js";
import {
  recordPreviewChange,
  recordPreviewWrite,
  withPreviewWriteOverlay,
} from "../utils/preview-write-overlay.js";
import { buildPreviewDiffs, type FileDiff } from "./preview-diff.js";

describe("buildPreviewDiffs", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(join(testDir, "project"));
    await ensureDir(join(testDir, "project"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup();
  });

  const inProject = (...names: string[]): string => join(testDir, "project", ...names);
  const diffsOf = (record: () => void, shownRoots: string[] | "all" = []): Promise<FileDiff[]> =>
    withPreviewWriteOverlay(async () => {
      record();
      return await buildPreviewDiffs({ shownRoots });
    });

  it("should compare the disk with the last write of a file, and skip a net no-op", async () => {
    await writeFileContent(inProject("a.md"), "one\n");
    await writeFileContent(inProject("b.md"), "same\n");

    const diffs = await diffsOf(() => {
      recordPreviewWrite({ filePath: inProject("a.md"), content: "two\n" });
      recordPreviewWrite({ filePath: inProject("a.md"), content: "three\n" });
      recordPreviewWrite({ filePath: inProject("b.md"), content: "other\n" });
      recordPreviewWrite({ filePath: inProject("b.md"), content: "same\n" });
    });

    expect(diffs).toEqual([
      { path: "a.md", diff: "--- a/a.md\n+++ b/a.md\n@@ -1 +1 @@\n-one\n+three" },
    ]);
  });

  it("should show content outside the working directory only when asked to", async () => {
    const filePath = join(testDir, "outside.md");
    await writeFileContent(filePath, "secret\n");
    const record = (): void => recordPreviewWrite({ filePath, content: "new\n" });

    for (const shownRoots of [[], [inProject()], [join(testDir, "other")]]) {
      const [hidden] = await diffsOf(record, shownRoots);
      expect(hidden?.diff).toBe(`Diff of ${filePath} not shown: outside the working directory`);
    }
    for (const shownRoots of ["all" as const, [testDir]]) {
      const [shown] = await diffsOf(record, shownRoots);
      expect(shown?.diff).toContain("-secret\n+new");
    }
  });

  describe.skipIf(process.platform === "win32")("with links and file modes", () => {
    it("should not show a file reached through a link", async () => {
      await writeFileContent(inProject(".env"), "TOKEN=hunter2\n");
      await writeFileContent(join(testDir, "outside", "CLAUDE.md"), "hunter2\n");
      await symlink(inProject(".env"), inProject("CLAUDE.md"));
      await symlink(join(testDir, "outside"), inProject("out"));

      const diffs = await diffsOf(() => {
        recordPreviewWrite({ filePath: inProject("CLAUDE.md"), content: "new\n" });
        recordPreviewWrite({ filePath: inProject("out", "CLAUDE.md"), content: "new\n" });
      });

      expect(diffs.map(({ diff }) => diff)).toEqual([
        "Diff of CLAUDE.md not shown: through the symbolic link CLAUDE.md",
        "Diff of out/CLAUDE.md not shown: through the symbolic link out",
      ]);
    });

    it("should list the files and links of a removed directory", async () => {
      await writeFileContent(inProject("old", "SKILL.md"), "x\n");
      await writeFileContent(inProject("old", "sub", ".hidden"), "y\n");
      await symlink("/etc", inProject("old", "etc"));

      const diffs = await diffsOf(() =>
        recordPreviewChange({ filePath: inProject("old"), content: null }),
      );

      expect(diffs.map(({ path }) => path)).toEqual(["old/SKILL.md", "old/etc", "old/sub/.hidden"]);
      expect(diffs[1]?.diff).toContain("-/etc\n\\ No newline at end of file");
    });

    it.skipIf(process.getuid?.() === 0)("should go on past a file it cannot read", async () => {
      await writeFileContent(inProject("a.md"), "x\n");
      await writeFileContent(inProject("b.md"), "x\n");
      await chmod(inProject("a.md"), 0o000);

      const diffs = await diffsOf(() => {
        recordPreviewChange({ filePath: inProject("a.md"), content: null });
        recordPreviewChange({ filePath: inProject("b.md"), content: null });
      });

      expect(diffs[0]?.diff).toMatch(/^Diff of a\.md not shown: .*EACCES/);
      expect(diffs[1]?.diff).toContain("+++ /dev/null");
    });
  });
});
