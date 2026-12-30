import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import {
  listCommandSources,
  loadCommandSource,
  withCommandSourceCache,
} from "./command-source-cache.js";

describe("command source cache", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  const writeCommand = (relativeFilePath: string, body: string): Promise<void> =>
    writeFileContent(
      join(testDir, "commands", relativeFilePath),
      `---\ndescription: test\ntargets: ["*"]\n---\n${body}\n`,
    );
  const source = () => ({
    outputRoot: testDir,
    relativeDirPath: "commands",
    relativeFilePath: "a.md",
  });

  it("should list nested commands by their POSIX path", async () => {
    await writeCommand("a.md", "a");
    await writeCommand("nested/b.md", "b");

    expect(await listCommandSources(join(testDir, "commands"))).toEqual(["a.md", "nested/b.md"]);
    expect(await listCommandSources(join(testDir, "missing"))).toEqual([]);
  });

  it.each(["commands", "commands/.curated"])("rejects a dangling link at %s", async (path) => {
    const commandsDir = join(testDir, path);
    await ensureDir(join(commandsDir, ".."));
    await symlink(join(testDir, "missing"), commandsDir, "junction");

    await expect(listCommandSources(commandsDir)).rejects.toThrow(
      "is a symbolic link whose target does not exist",
    );
  });

  it("should read each source once within a scope", async () => {
    await writeCommand("a.md", "first");

    await withCommandSourceCache(async () => {
      const command = await loadCommandSource(source());
      await listCommandSources(join(testDir, "commands"));
      await writeCommand("a.md", "second");
      await writeCommand("b.md", "b");

      expect(await loadCommandSource(source())).toBe(command);
      expect(await listCommandSources(join(testDir, "commands"))).toEqual(["a.md"]);
    });
  });

  it("should read the sources again in the next scope and outside one", async () => {
    await writeCommand("a.md", "first");
    await withCommandSourceCache(() => loadCommandSource(source()));
    await writeCommand("a.md", "second");

    const next = await withCommandSourceCache(() => loadCommandSource(source()));
    expect(next.getBody()).toContain("second");
    await writeCommand("a.md", "third");
    expect((await loadCommandSource(source())).getBody()).toContain("third");
  });

  it("should fail the same way again for a command it could not read", async () => {
    await withCommandSourceCache(async () => {
      await expect(loadCommandSource(source())).rejects.toThrow();
      await expect(loadCommandSource(source())).rejects.toThrow();
    });
  });
});
