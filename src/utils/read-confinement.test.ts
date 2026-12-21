import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setupTestDirectory } from "../test-utils/test-directories.js";
import {
  directoryExists,
  fileExists,
  findFilesByGlobs,
  listDirectoryEntryNames,
  listFileNames,
  listSubdirectoryNames,
  readFileBufferOrNull,
  readFileContent,
  readFileContentOrNull,
  writeFileContent,
} from "./file.js";
import { isReadRefused, withReadConfinement } from "./read-confinement.js";

describe.skipIf(process.platform === "win32")("withReadConfinement", () => {
  let testDir: string;
  let rootDir: string;
  let outsideDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    rootDir = join(testDir, "root");
    outsideDir = join(testDir, "outside");
    await writeFileContent(join(outsideDir, "secret.md"), "OUTSIDE\n");
    await writeFileContent(join(rootDir, "plain.md"), "PLAIN\n");
    await symlink(join(outsideDir, "secret.md"), join(rootDir, "out.md"));
    await symlink("plain.md", join(rootDir, "in.md"));
    await symlink(outsideDir, join(rootDir, "out-dir"), "dir");
  });

  afterEach(async () => {
    await cleanup();
  });

  const confined = async <T>(
    operation: () => Promise<T>,
    exemptPaths: string[] = [],
  ): Promise<{
    result: T;
    refusedPaths: ReadonlySet<string>;
    onRefused: ReturnType<typeof vi.fn>;
  }> => {
    const onRefused = vi.fn();
    const { result, refusedPaths } = await withReadConfinement({
      rootPath: rootDir,
      exemptPaths,
      onRefused,
      operation,
    });
    return { result, refusedPaths, onRefused };
  };

  it("refuses nothing outside a scope", async () => {
    expect(await isReadRefused(join(rootDir, "out.md"))).toBe(false);
    expect(await readFileContent(join(rootDir, "out.md"))).toBe("OUTSIDE\n");
  });

  it("refuses a link out of the root, once, before reading it", async () => {
    const { result, refusedPaths, onRefused } = await confined(async () => ({
      content: await readFileContentOrNull(join(rootDir, "out.md")),
      buffer: await readFileBufferOrNull(join(rootDir, "out.md")),
      exists: await fileExists(join(rootDir, "out.md")),
      read: await readFileContent(join(rootDir, "out.md")).catch((error: unknown) => error),
    }));

    expect(result.content).toBeNull();
    expect(result.buffer).toBeNull();
    expect(result.exists).toBe(false);
    expect(result.read).toMatchObject({ code: "ENOENT" });
    expect([...refusedPaths]).toEqual([join(rootDir, "out.md")]);
    expect(onRefused).toHaveBeenCalledOnce();
    expect(onRefused).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: join(rootDir, "out.md"), rootPath: rootDir }),
    );
  });

  it("reads a link that stays inside the root, a missing file and a path spelled outside the root", async () => {
    const { result, refusedPaths } = await confined(async () => ({
      inRoot: await readFileContent(join(rootDir, "in.md")),
      missing: await readFileContentOrNull(join(rootDir, "missing.md")),
      outside: await readFileContent(join(outsideDir, "secret.md")),
    }));

    expect(result).toEqual({ inRoot: "PLAIN\n", missing: null, outside: "OUTSIDE\n" });
    expect(refusedPaths.size).toBe(0);
  });

  it("leaves an exempt tree alone", async () => {
    const { result, refusedPaths } = await confined(
      async () => await readFileContent(join(rootDir, "out-dir", "secret.md")),
      [join(rootDir, "out-dir")],
    );

    expect(result).toBe("OUTSIDE\n");
    expect(refusedPaths.size).toBe(0);
  });

  it("leaves what resolves outside the root out of directory listings and globs", async () => {
    const { result } = await confined(async () => ({
      fileNames: await listFileNames(rootDir),
      subdirectoryNames: await listSubdirectoryNames(rootDir),
      entryNames: await listDirectoryEntryNames(rootDir),
      globbed: await findFilesByGlobs(join(rootDir, "**", "*.md")),
      linkedDirExists: await directoryExists(join(rootDir, "out-dir")),
      linkedDirEntries: await listDirectoryEntryNames(join(rootDir, "out-dir")),
    }));

    expect(result.fileNames).toEqual(["plain.md"]);
    expect(result.subdirectoryNames).toEqual([]);
    expect(result.entryNames.toSorted()).toEqual(["in.md", "plain.md"]);
    expect(result.globbed).toEqual([join(rootDir, "plain.md")]);
    expect(result.linkedDirExists).toBe(false);
    expect(result.linkedDirEntries).toEqual([]);
  });
});
