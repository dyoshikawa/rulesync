import { execFileSync, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { open, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setupTestDirectory } from "../test-utils/test-directories.js";
import {
  directoryExists,
  ensureDir,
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
import { isReadRefused, isReadRefusedSync, withReadConfinement } from "./read-confinement.js";

const { nativeRealpathFailures, inodeOverrides } = vi.hoisted(() => ({
  nativeRealpathFailures: new Set<string>(),
  /** Inode numbers `statSync` reports instead of the real ones, by path. */
  inodeOverrides: new Map<string, bigint>(),
}));

/** The error the native `realpath` gives on some Windows volumes. */
function nativeRealpathError(path: string): Error {
  return Object.assign(new Error(`EISDIR: illegal operation on a directory, realpath '${path}'`), {
    code: "EISDIR",
  });
}

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    // The native `realpath`, failing for the paths a test names.
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      if (nativeRealpathFailures.has(String(args[0]))) {
        throw nativeRealpathError(String(args[0]));
      }
      return await actual.realpath(...args);
    },
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const statSync = ((...args: Parameters<typeof actual.statSync>) => {
    const stats = actual.statSync(...args);
    const ino = inodeOverrides.get(String(args[0]));
    return ino === undefined || stats === undefined
      ? stats
      : Object.assign(Object.create(Object.getPrototypeOf(stats) as object) as object, stats, {
          ino,
        });
  }) as typeof actual.statSync;
  return { ...actual, statSync };
});

const nativeRealpathSync = realpathSync.native;

/** Run `operation` as though on `platform`, for the code that branches on it. */
async function onPlatform<T>(platform: NodeJS.Platform, operation: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...descriptor, value: platform });
  try {
    return await operation();
  } finally {
    if (descriptor !== undefined) {
      Object.defineProperty(process, "platform", descriptor);
    }
  }
}

/** Make the native `realpathSync` fail, as on some Windows volumes, for `paths`. */
function failNativeRealpathSync(paths: readonly string[]): void {
  const failing = new Set(paths);
  vi.spyOn(realpathSync, "native").mockImplementation(((path: string, options?: unknown) => {
    if (failing.has(String(path))) {
      throw nativeRealpathError(String(path));
    }
    return nativeRealpathSync(path, options as Parameters<typeof nativeRealpathSync>[1]);
  }) as typeof nativeRealpathSync);
}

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
    nativeRealpathFailures.clear();
    inodeOverrides.clear();
    vi.restoreAllMocks();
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
      globbed: await findFilesByGlobs("**/*.md", { cwd: rootDir }),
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
  it.skipIf(process.platform !== "linux")(
    "refuses a path that exists but cannot be resolved to a real path",
    async () => {
      // `/proc/self/fd/<n>` for a deleted file: `stat` and a read reach it,
      // `realpath` cannot name it. A link to `/dev/stdin` on a pipe is the same.
      const deletedPath = join(outsideDir, "deleted.md");
      const handle = await open(deletedPath, "w+");
      try {
        await handle.write("DELETED\n");
        await unlink(deletedPath);
        await symlink(`/proc/self/fd/${handle.fd}`, join(rootDir, "fd.md"));

        const { result, onRefused } = await confined(
          async () => await readFileContentOrNull(join(rootDir, "fd.md")),
        );

        expect(result).toBeNull();
        expect(onRefused).toHaveBeenCalledExactlyOnceWith({
          filePath: join(rootDir, "fd.md"),
          realPath: undefined,
          rootPath: rootDir,
        });
      } finally {
        await handle.close();
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "refuses a link to a process's standard input on a pipe",
    async () => {
      // `/dev/stdin` on a pipe is `/proc/<pid>/fd/0 -> pipe:[N]` (a socket
      // here): `stat` and a read reach it, and a read would wait on the pipe.
      const reader = spawn("sleep", ["30"], { stdio: ["pipe", "ignore", "ignore"] });
      try {
        await new Promise((resolveSpawn, rejectSpawn) => {
          reader.once("spawn", resolveSpawn);
          reader.once("error", rejectSpawn);
        });
        await symlink(`/proc/${reader.pid}/fd/0`, join(rootDir, "stdin.md"));

        const { result, onRefused } = await confined(
          async () => await readFileContentOrNull(join(rootDir, "stdin.md")),
        );

        expect(result).toBeNull();
        expect(onRefused).toHaveBeenCalledExactlyOnceWith({
          filePath: join(rootDir, "stdin.md"),
          realPath: undefined,
          rootPath: rootDir,
        });
      } finally {
        reader.kill();
      }
    },
  );

  it("refuses, off Windows, a path the native real path fails on for another reason", async () => {
    nativeRealpathFailures.add(join(rootDir, "in.md"));

    const { result, onRefused } = await confined(
      async () => await readFileContentOrNull(join(rootDir, "in.md")),
    );

    expect(result).toBeNull();
    expect(onRefused).toHaveBeenCalledExactlyOnceWith({
      filePath: join(rootDir, "in.md"),
      realPath: undefined,
      rootPath: rootDir,
    });
  });

  it("compares, off Windows, a root the native real path fails on by its spelling", async () => {
    // Reached through a link, so every file in it resolves outside the spelling.
    const rootLink = join(testDir, "root-link");
    await symlink(rootDir, rootLink, "dir");
    failNativeRealpathSync([rootLink]);
    const onRefused = vi.fn();

    const { result } = await withReadConfinement({
      rootPath: rootLink,
      onRefused,
      operation: async () => await readFileContentOrNull(join(rootLink, "plain.md")),
    });

    expect(result).toBeNull();
    expect(onRefused).toHaveBeenCalledOnce();
  });

  describe("on Windows, where the native real path fails on some volumes", () => {
    it("judges by a walk with lstat and readlink", async () => {
      nativeRealpathFailures.add(join(rootDir, "in.md"));
      nativeRealpathFailures.add(join(rootDir, "out.md"));

      const { result, onRefused } = await onPlatform("win32", async () =>
        confined(async () => ({
          inside: await readFileContentOrNull(join(rootDir, "in.md")),
          outside: await readFileContentOrNull(join(rootDir, "out.md")),
        })),
      );

      expect(result).toEqual({ inside: "PLAIN\n", outside: null });
      expect(onRefused).toHaveBeenCalledExactlyOnceWith({
        filePath: join(rootDir, "out.md"),
        realPath: join(outsideDir, "secret.md"),
        rootPath: rootDir,
      });
    });

    it("resolves the root and the directories a glob walks the same way", async () => {
      const rootLink = join(testDir, "root-link");
      await symlink(rootDir, rootLink, "dir");
      await writeFileContent(join(rootDir, "sub", "deep.md"), "DEEP\n");
      failNativeRealpathSync([rootLink, join(rootLink, "sub")]);
      const onRefused = vi.fn();

      const { result } = await onPlatform(
        "win32",
        async () =>
          await withReadConfinement({
            rootPath: rootLink,
            onRefused,
            operation: async () => ({
              plain: await readFileContentOrNull(join(rootLink, "plain.md")),
              found: await findFilesByGlobs("**/*.md", { cwd: join(rootLink, "sub") }),
            }),
          }),
      );

      expect(result).toEqual({ plain: "PLAIN\n", found: [join(rootLink, "sub", "deep.md")] });
      expect(onRefused).not.toHaveBeenCalled();
    });

    it.each([
      ["names another file than the one opened", "plain.md", 1n],
      ["comes with no inode to compare", "in.md", 0n],
    ])("refuses a path when the walk's answer %s", async (_label, overridden, ino) => {
      nativeRealpathFailures.add(join(rootDir, "in.md"));
      inodeOverrides.set(join(rootDir, overridden), ino);

      const { result, onRefused } = await onPlatform("win32", async () =>
        confined(async () => await readFileContentOrNull(join(rootDir, "in.md"))),
      );

      expect(result).toBeNull();
      expect(onRefused).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ filePath: join(rootDir, "in.md"), realPath: undefined }),
      );
    });

    it("ends the walk on a loop of links, and on a loop only a spelled `..` would make", async () => {
      await symlink("loop-b", join(rootDir, "loop-a"));
      await symlink("loop-a", join(rootDir, "loop-b"));
      // Resolving `link/..` by its spelling (as Node's own `realpath` did
      // before Node 26) turns `cyc -> L1/../c` and `c -> cyc` into a loop,
      // though the OS opens `sub/c` through `cyc`.
      await writeFileContent(join(rootDir, "sub", "inner", "kept.md"), "KEPT\n");
      await writeFileContent(join(rootDir, "sub", "c"), "C\n");
      await symlink(join("sub", "inner"), join(rootDir, "L1"));
      // Spelled out: `join` would fold the `..` away.
      await symlink("L1/../c", join(rootDir, "cyc"));
      await symlink("cyc", join(rootDir, "c"));
      nativeRealpathFailures.add(join(rootDir, "loop-a"));
      nativeRealpathFailures.add(join(rootDir, "cyc"));
      failNativeRealpathSync([join(rootDir, "loop-a"), join(rootDir, "cyc")]);

      const { result, onRefused } = await onPlatform("win32", async () =>
        confined(async () => ({
          loop: await isReadRefused(join(rootDir, "loop-a")),
          spelledLoop: await isReadRefused(join(rootDir, "cyc")),
          loopSync: isReadRefusedSync(join(rootDir, "loop-a")),
          spelledLoopSync: isReadRefusedSync(join(rootDir, "cyc")),
        })),
      );

      // The loop leads to nothing `stat` can open, so it is not refused (a read
      // reports the loop itself), and `cyc` resolves to `sub/c` in the root.
      expect(result).toEqual({
        loop: false,
        spelledLoop: false,
        loopSync: false,
        spelledLoopSync: false,
      });
      expect(onRefused).not.toHaveBeenCalled();
    });
  });

  it.skipIf(process.platform !== "linux")(
    "refuses a link whose real path is too long for the native real path, whatever its spelling says",
    async () => {
      // A chain of real directories whose path from the root fits in PATH_MAX
      // but whose absolute path does not, so the native `realpath` fails with
      // ENAMETOOLONG on `CLAUDE.md -> L1/../secret.md`, while the OS still
      // opens the outside file through it. Resolving `L1/..` by its spelling
      // would name the in-root decoy instead.
      const pathMax = 4096;
      const chainLength = 4080 - ".x/".length - "/z".length;
      const components: string[] = [];
      let spelled = 0;
      while (spelled < chainLength) {
        const length = Math.min(250, chainLength - spelled - (components.length > 0 ? 1 : 0));
        components.push("d".repeat(length));
        spelled += length + (components.length > 1 ? 1 : 0);
      }
      const chain = join(".x", ...components);
      await ensureDir(join(outsideDir, "sub"));
      await writeFileContent(join(rootDir, "secret.md"), "DECOY\n");
      execFileSync("mkdir", ["-p", chain], { cwd: rootDir });
      try {
        execFileSync("ln", ["-s", join(outsideDir, "sub"), join(chain, "z")], { cwd: rootDir });
        await symlink(join(chain, "z"), join(rootDir, "L1"));
        // Spelled out: `join` would fold the `..` away.
        await symlink("L1/../secret.md", join(rootDir, "CLAUDE.md"));
        expect(join(rootDir, chain, "z").length).toBeGreaterThanOrEqual(pathMax);
        expect(() => realpathSync.native(join(rootDir, "CLAUDE.md"))).toThrow(/ENAMETOOLONG/);
        expect(await readFileContent(join(rootDir, "CLAUDE.md"))).toBe("OUTSIDE\n");

        const { result, onRefused } = await confined(
          async () => await readFileContentOrNull(join(rootDir, "CLAUDE.md")),
        );
        const onWindows = await onPlatform("win32", async () =>
          confined(async () => await readFileContentOrNull(join(rootDir, "CLAUDE.md"))),
        );

        expect(result).toBeNull();
        expect(onRefused).toHaveBeenCalledExactlyOnceWith({
          filePath: join(rootDir, "CLAUDE.md"),
          realPath: undefined,
          rootPath: rootDir,
        });
        expect(onWindows.result).toBeNull();
        expect(onWindows.onRefused).toHaveBeenCalledOnce();
      } finally {
        // Too deep for a removal by absolute path.
        execFileSync("rm", ["-rf", ".x"], { cwd: rootDir });
      }
    },
  );

  it("does not walk a directory linked out of the root, and reports it once", async () => {
    await writeFileContent(join(outsideDir, "a.md"), "A\n");
    await writeFileContent(join(outsideDir, "nested", "b.md"), "B\n");

    const { result, onRefused } = await confined(
      async () => await findFilesByGlobs("**/*.md", { cwd: rootDir }),
    );

    expect(result).toEqual([join(rootDir, "plain.md")]);
    expect(onRefused.mock.calls.map(([{ filePath }]) => filePath).toSorted()).toEqual([
      join(rootDir, "out-dir"),
      join(rootDir, "out.md"),
    ]);
  });

  it("does not walk a glob cwd linked out of the root", async () => {
    const { result, onRefused } = await confined(
      async () => await findFilesByGlobs("**/*.md", { cwd: join(rootDir, "out-dir") }),
    );

    expect(result).toEqual([]);
    expect(onRefused).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ filePath: join(rootDir, "out-dir") }),
    );
  });

  it("stays on for a root inside an exempt path", async () => {
    const innerRoot = join(rootDir, "inner");
    await writeFileContent(join(innerRoot, "plain.md"), "INNER\n");
    await symlink(join(outsideDir, "secret.md"), join(innerRoot, "out.md"));
    const onRefused = vi.fn();

    const { result } = await withReadConfinement({
      rootPath: innerRoot,
      exemptPaths: [rootDir],
      onRefused,
      operation: async () => await readFileContentOrNull(join(innerRoot, "out.md")),
    });

    expect(result).toBeNull();
    expect(onRefused).toHaveBeenCalledOnce();
  });

  it("ends with the operation, whether it resolves or rejects", async () => {
    await confined(async () => await readFileContentOrNull(join(rootDir, "out.md")));
    expect(await readFileContent(join(rootDir, "out.md"))).toBe("OUTSIDE\n");

    await expect(
      withReadConfinement({
        rootPath: rootDir,
        onRefused: vi.fn(),
        operation: async () => {
          throw new Error("load failed");
        },
      }),
    ).rejects.toThrow("load failed");
    expect(await isReadRefused(join(rootDir, "out.md"))).toBe(false);
    expect(await readFileContent(join(rootDir, "out.md"))).toBe("OUTSIDE\n");
  });

  it("does not reach work that started outside the scope and runs alongside it", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    // Started before the scope, so it runs in the caller's context even when
    // the scope is what lets it go on.
    const outsideRead = gate.then(async () => await readFileContent(join(rootDir, "out.md")));

    const { result, onRefused } = await confined(async () => {
      const insideRead = readFileContentOrNull(join(rootDir, "out.md"));
      release();
      return { outside: await outsideRead, inside: await insideRead };
    });

    expect(result).toEqual({ outside: "OUTSIDE\n", inside: null });
    expect(onRefused).toHaveBeenCalledOnce();
  });
});
