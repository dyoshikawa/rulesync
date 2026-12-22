import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { setupTestDirectory } from "../test-utils/test-directories.js";
import { readRegularFileSync } from "./regular-file.js";

describe("readRegularFileSync", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  it("should read a file and refuse a missing one or a directory", async () => {
    await writeFile(join(testDir, "file"), "text");
    await mkdir(join(testDir, "dir"));
    expect(readRegularFileSync(join(testDir, "file"))).toBe("text");
    expect(() => readRegularFileSync(join(testDir, "missing"))).toThrow("ENOENT");
    expect(() => readRegularFileSync(join(testDir, "dir"))).toThrow();
  });

  it.skipIf(process.platform === "win32")("should refuse a FIFO without waiting for it", () => {
    execFileSync("mkfifo", [join(testDir, "fifo")]);
    expect(() => readRegularFileSync(join(testDir, "fifo"))).toThrow("not a regular file");
  });
});
