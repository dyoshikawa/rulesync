import { mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { setupTestDirectory } from "../test-utils/test-directories.js";
import { gitIgnoresCase } from "./git-ignore-case.js";

describe("gitIgnoresCase", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    // A Git directory without a config ends the search here, whatever holds the test directory.
    await mkdir(join(testDir, ".git"));
  });

  afterEach(async () => {
    await cleanup();
  });

  async function write(path: string, content: string): Promise<void> {
    await mkdir(dirname(join(testDir, path)), { recursive: true });
    await writeFile(join(testDir, path), content);
  }

  it("should be true without a config to read", async () => {
    expect(gitIgnoresCase(testDir)).toBe(true);
    expect(gitIgnoresCase(join(testDir, "missing"))).toBe(true);
    await write("sub/.git", "not a pointer");
    expect(gitIgnoresCase(join(testDir, "sub"))).toBe(true);
  });

  it.each([
    ["", false],
    ["[core]\n\tbare = false\n", false],
    ["[core]\n\tignorecase = true\n", true],
    ["\uFEFF[CORE]\r\n\tIgnoreCase = Yes # as on macOS\r\n", true],
    ["[core] ignorecase = on ; comment", true],
    ["[core]\n\tignorecase\n", true],
    ['[core]\n\tignorecase = "tr"ue\n', true],
    ["[core]\n\tignorecase =\n", false],
    ["[core]\n\tignorecase = true\\\n", false],
    ["[core]\n\tignorecase = \\true\n", false],
    ["[core]\n\tignorecase = true\n\tignorecase = 0\n", false],
    ['[core "x"]\n\tignorecase = true\n', false],
    ["[core.x]\n\tignorecase = true\n", false],
    ["[core\n\tignorecase = true\n", false],
    ["[other]\n\tignorecase = true\n", false],
    ["[core]\n\tignorecase = true\0\n", false],
    ["[core]\n\tignorecase =\ryes\r\r\n", true],
    ["[core]\n\tignorecase = true\n\tignorecase = fal\rse\n", true],
  ])("should read the config %j as %s", async (config, expected) => {
    await write(".git/config", config);
    await write("sub/file", "");
    expect(gitIgnoresCase(join(testDir, "sub"))).toBe(expected);
  });

  it("should follow the pointer file of a worktree to the main config", async () => {
    await write(".git/config", "[core]\n\tignorecase = true\n");
    await write(".git/worktrees/w/commondir", "../..\n");
    await write("w/.git", `gitdir: ${join(testDir, ".git", "worktrees", "w")}\n`);
    expect(gitIgnoresCase(join(testDir, "w"))).toBe(true);
    await write(".git/config", "[core]\n\tignorecase = false\n");
    expect(gitIgnoresCase(join(testDir, "w"))).toBe(false);
  });

  it("should read a pointer file up to its end, white space aside", async () => {
    await write("main/config", "[core]\n\tignorecase = false\n");
    for (const [pointer, expected] of [
      ["gitdir: ../main\n", false],
      ["GITDIR:  ../main \t\r\n", false],
      ["gitdir: ../main\nmore\n", true],
      [" gitdir: ../main\n", true],
      ["gitdir: ../main\0\n", true],
    ] as const) {
      await write("w/.git", pointer);
      expect({ pointer, ignoresCase: gitIgnoresCase(join(testDir, "w")) }).toEqual({
        pointer,
        ignoresCase: expected,
      });
    }
  });

  it("should read included files in place", async () => {
    const enabled = "[core]\n\tignorecase = true\n";
    await write(".git/extra/on", enabled);
    await write(".git/extra/chain", "[include]\n\tpath = on\n");
    await write(".git/config", "[include]\n\tpath = extra/chain\n");
    expect(gitIgnoresCase(testDir)).toBe(true);
    await write(".git/config", "[include]\n\tpath = extra/on\n[core]\n\tignorecase = false\n");
    expect(gitIgnoresCase(testDir)).toBe(false);
  });

  it("should end when a config includes itself", async () => {
    await write(".git/config", "[include]\n\tpath = config\n".repeat(50));
    expect(gitIgnoresCase(testDir)).toBe(false);
  });

  it("should not follow includes nested more than ten deep", async () => {
    const writeChain = async (length: number): Promise<void> => {
      await write(".git/config", "[include]\n\tpath = c1\n");
      for (let index = 1; index < length; index += 1) {
        await write(`.git/c${index}`, `[include]\n\tpath = c${index + 1}\n`);
      }
      await write(`.git/c${length}`, "[core]\n\tignorecase = true\n");
    };
    await writeChain(10);
    expect(gitIgnoresCase(testDir)).toBe(true);
    await writeChain(11);
    expect(gitIgnoresCase(testDir)).toBe(false);
  });

  it("should assume yes when a config includes more files than are followed", async () => {
    const include = (count: number): string =>
      Array.from({ length: count }, (_, index) => `[include]\n\tpath = on-${index}\n`).join("");
    const disabled = "[core]\n\tignorecase = false\n";
    await write(".git/config", `${disabled}${include(100)}`);
    expect(gitIgnoresCase(testDir)).toBe(false);
    await write(".git/config", `${disabled}${include(101)}`);
    expect(gitIgnoresCase(testDir)).toBe(true);
  });

  it("should read a conditional include only for a matching repository", async () => {
    await write(".git/on", "[core]\n\tignorecase = true\n");
    const readsWith = async (condition: string): Promise<boolean> => {
      await write(".git/config", `[includeIf "${condition}"]\n\tpath = on\n`);
      return gitIgnoresCase(testDir);
    };
    const posixTestDir = testDir.replaceAll("\\", "/");
    expect(await readsWith(`gitdir:${posixTestDir}/`)).toBe(true);
    expect(await readsWith(`gitdir:${posixTestDir}/.git`)).toBe(true);
    expect(await readsWith("gitdir:.git")).toBe(true);
    expect(await readsWith("gitdir:\\.g\\*")).toBe(true);
    expect(await readsWith("gitdir:.GIT")).toBe(false);
    expect(await readsWith("gitdir/i:.GIT")).toBe(true);
    expect(await readsWith("gitdir:/somewhere/else/")).toBe(false);
    expect(await readsWith("onbranch:main")).toBe(false);
  });

  it("should not read the directory of a config as a pattern", async () => {
    await write("[a] {b}/.git/on", "[core]\n\tignorecase = true\n");
    await write("[a] {b}/.git/config", '[includeIf "gitdir:./"]\n\tpath = on\n');
    // The condition names what is below the Git directory, not the directory itself.
    expect(gitIgnoresCase(join(testDir, "[a] {b}"))).toBe(false);
    await write("[a] {b}/config", '[includeIf "gitdir:./.git"]\n\tpath = .git/on\n');
    await write("[a] {b}/.git/config", "[include]\n\tpath = ../config\n");
    expect(gitIgnoresCase(join(testDir, "[a] {b}"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("should resolve a link to a directory", async () => {
    await write(".git/config", "[core]\n\tignorecase = false\n");
    await mkdir(join(testDir, "outside", ".git"), { recursive: true });
    await symlink(testDir, join(testDir, "outside", "link"));
    expect(gitIgnoresCase(join(testDir, "outside", "link"))).toBe(false);
  });
});
