import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { DSH_SKILLS_DIR_PATH } from "../constants/dsh-paths.js";
import { getDshCordisPatchWritePaths, getDshHome, getDshRelativeDirPath } from "./dsh.js";
import { resolveToolOutputRoot } from "./tool-output-root.js";

describe("DeepSeek Harness home paths", () => {
  beforeEach(() => {
    vi.stubEnv("HOME_DIR", resolve("/home/user"));
    vi.stubEnv("DSH_HOME", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("treats a blank DSH_HOME as unset, as dsh does", () => {
    expect(getDshHome()).toBeUndefined();
    vi.stubEnv("DSH_HOME", "   ");
    expect(getDshHome()).toBeUndefined();
    expect(getDshRelativeDirPath({ global: true })).toBe(".dsh");
  });

  it("expands ~ and resolves a relative DSH_HOME, as dsh does", () => {
    vi.stubEnv("DSH_HOME", "~");
    expect(getDshHome()).toBe(resolve("/home/user"));
    vi.stubEnv("DSH_HOME", "~/harness");
    expect(getDshHome()).toBe(resolve("/home/user/harness"));
    vi.stubEnv("DSH_HOME", "~other/harness");
    expect(getDshHome()).toBe(resolve("~other/harness"));
    vi.stubEnv("DSH_HOME", "/custom-dsh");
    expect(getDshHome()).toBe(resolve("/custom-dsh"));
  });

  it("drops the .dsh prefix only for a DSH_HOME in global scope", () => {
    vi.stubEnv("DSH_HOME", "/custom-dsh");
    expect(getDshRelativeDirPath({ global: true })).toBe(".");
    expect(getDshRelativeDirPath({ global: true, relativeDirPath: DSH_SKILLS_DIR_PATH })).toBe(
      "skills",
    );
    expect(getDshRelativeDirPath({ global: false, relativeDirPath: DSH_SKILLS_DIR_PATH })).toBe(
      join(".dsh", "skills"),
    );
  });

  it("declares both patch file spellings regardless of DSH_HOME", () => {
    const declared = getDshCordisPatchWritePaths();
    vi.stubEnv("DSH_HOME", "/custom-dsh");
    expect(getDshCordisPatchWritePaths()).toEqual(declared);
    expect(declared.map((path) => path.relativeDirPath)).toEqual([".dsh", "."]);
  });

  it("substitutes DSH_HOME for the global output root of the dsh target", () => {
    vi.stubEnv("DSH_HOME", "/custom-dsh");
    const root = (global: boolean) =>
      resolveToolOutputRoot({ outputRoot: "/root", toolTarget: "dsh", feature: "rules", global });
    expect(root(true)).toBe(resolve("/custom-dsh"));
    expect(root(false)).toBe("/root");

    vi.stubEnv("DSH_HOME", "/");
    expect(() => root(true)).toThrow(/DSH_HOME is not a usable output root/);
  });
});
