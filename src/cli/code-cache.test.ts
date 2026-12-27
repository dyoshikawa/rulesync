import { chmodSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import module from "node:module";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setupTestDirectory } from "../test-utils/test-directories.js";
import { ensureDir, fileExists, removeDirectory, writeFileContent } from "../utils/file.js";
import { loadProgramWithCodeCache } from "./code-cache.js";

describe("loadProgramWithCodeCache", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  let entryPath: string;
  let cacheDir: string;
  let exitListeners: (() => void)[];

  /** A stand-in for the built program: an entry and a chunk that both export. */
  const writeProgram = async (answer: string): Promise<void> => {
    await writeFileContent(
      join(testDir, "dist", "cli", "program.cjs"),
      `const chunk = require("../chunk.cjs"); const path = require("node:path");
exports.answer = () => path.posix.join(chunk.answer(), "end"); exports.file = __filename;`,
    );
    await writeFileContent(
      join(testDir, "dist", "chunk.cjs"),
      `exports.answer = () => ${JSON.stringify(answer)};`,
    );
  };
  const load = (path: string | undefined = entryPath) =>
    loadProgramWithCodeCache({ entryPath: path }) as unknown as
      | { answer: () => string; file: string }
      | undefined;
  const exit = (): void => {
    for (const listener of exitListeners.splice(0)) listener();
  };
  const cacheFiles = (): string[] => readdirSync(cacheDir).toSorted();

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    entryPath = join(testDir, "dist", "cli", "index.js");
    cacheDir = join(
      testDir,
      "node_modules",
      ".cache",
      "rulesync",
      `${process.version}-${process.platform}-${process.arch}`,
    );
    exitListeners = [];
    vi.stubEnv("CI", "");
    vi.stubEnv("NODE_DISABLE_COMPILE_CACHE", "");
    vi.spyOn(module, "enableCompileCache").mockReturnValue({
      status: module.constants.compileCacheStatus.ENABLED,
    });
    vi.spyOn(process, "once").mockImplementation(((event: string, listener: () => void) => {
      if (event === "exit") exitListeners.push(listener);
      return process;
    }) as typeof process.once);
    await writeProgram("first");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await cleanup();
  });

  it("should load the program and leave its compiled code in the package", () => {
    const program = load();
    expect(program?.answer()).toBe("first/end");
    expect(program?.file).toBe(join(testDir, "dist", "cli", "program.cjs"));

    exit();
    expect(cacheFiles()).toEqual(["chunk.cjs.bin", "program.cjs.bin"]);
    expect(module.enableCompileCache).toHaveBeenCalledWith(cacheDir);
  });

  it("should not write the compiled code again when it was used", () => {
    load()?.answer();
    exit();
    const cachePath = join(cacheDir, "chunk.cjs.bin");
    const written = readFileSync(cachePath);

    expect(load()?.answer()).toBe("first/end");
    exit();
    expect(readFileSync(cachePath).equals(written)).toBe(true);
  });

  it("should add what a later run compiled, but look for it only now and then", async () => {
    const body = Array.from({ length: 200 }, (_, i) => `total += Math.sqrt(${i} + total);`);
    await writeFileContent(
      join(testDir, "dist", "chunk.cjs"),
      `exports.answer = () => { let total = 1; ${body.join("\n")} return String(total > 1); };`,
    );
    const cachePath = join(cacheDir, "chunk.cjs.bin");
    load();
    exit();
    const { size } = statSync(cachePath);

    load()?.answer();
    exit();
    expect(statSync(cachePath).size).toBe(size);

    const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(cacheDir, longAgo, longAgo);
    load()?.answer();
    exit();
    expect(statSync(cachePath).size).toBeGreaterThan(size * 1.05);
    expect(statSync(cacheDir).mtimeMs).toBeGreaterThan(longAgo.getTime() + 60 * 60 * 1000);
  });

  it("should not run the compiled code of a source of the same length", async () => {
    load()?.answer();
    exit();
    await writeProgram("other");

    expect(load()?.answer()).toBe("other/end");
    exit();
    expect(load()?.answer()).toBe("other/end");
  });

  it.each([
    ["empty", () => Buffer.alloc(0)],
    ["cut short", (content: Buffer) => content.subarray(0, content.length - 20)],
    [
      "damaged",
      (content: Buffer) => {
        const damaged = Buffer.from(content);
        damaged[damaged.length - 5]! ^= 0xff;
        return damaged;
      },
    ],
  ])("should replace a cache file that is %s", (_, damage) => {
    load()?.answer();
    exit();
    const cachePath = join(cacheDir, "chunk.cjs.bin");
    const damaged = damage(readFileSync(cachePath));
    writeFileSync(cachePath, damaged);

    expect(load()?.answer()).toBe("first/end");
    exit();
    expect(readFileSync(cachePath).equals(damaged)).toBe(false);
  });

  it("should write nothing in CI", async () => {
    vi.stubEnv("CI", "true");

    expect(load()).toBeUndefined();
    expect(await fileExists(cacheDir)).toBe(false);

    vi.stubEnv("CI", "");
    load();
    vi.mocked(module.enableCompileCache).mockClear();
    exitListeners = [];
    vi.stubEnv("CI", "true");

    expect(load()?.answer()).toBe("first/end");
    expect(exitListeners).toEqual([]);
    expect(module.enableCompileCache).not.toHaveBeenCalled();
  });

  it("should leave the program to the caller when the cache is turned off", () => {
    vi.stubEnv("NODE_DISABLE_COMPILE_CACHE", "1");

    expect(load()).toBeUndefined();
    expect(exitListeners).toEqual([]);
  });

  it("should go on when the compiled code cannot be written", async () => {
    await ensureDir(join(testDir, "node_modules"));
    await writeFileContent(join(testDir, "node_modules", ".cache"), "a file");

    expect(load()).toBeUndefined();
  });

  it("should go on when the cache has gone by the end of the run", async () => {
    expect(load()?.answer()).toBe("first/end");
    await removeDirectory(cacheDir);

    expect(exit).not.toThrow();
  });

  it.skipIf(process.platform === "win32")(
    "should let only the owner write the cache, and use no other",
    () => {
      load()?.answer();
      exit();
      expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
      expect(statSync(join(cacheDir, "chunk.cjs.bin")).mode & 0o777).toBe(0o600);

      chmodSync(cacheDir, 0o770);
      expect(load()).toBeUndefined();
    },
  );

  it("should leave the program to the caller for the sources or without a path", () => {
    expect(load(join(testDir, "src", "cli", "index.ts"))).toBeUndefined();
    expect(loadProgramWithCodeCache({ entryPath: undefined })).toBeUndefined();
    expect(load(join(testDir, "missing", "dist", "cli", "index.js"))).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "should leave no files in a package of another user",
    () => {
      const uid = process.getuid?.() ?? 0;
      vi.spyOn(process, "getuid").mockReturnValue(uid + 1);

      expect(load()).toBeUndefined();
      expect(exitListeners).toEqual([]);
    },
  );
});
