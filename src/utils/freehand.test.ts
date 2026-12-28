import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  getFreehandConfigSharedFileKey,
  getFreehandHome,
  getFreehandRelativeDirPath,
  getFreehandRulesyncOutputRoot,
  getFreehandSharedConfigWritePaths,
} from "./freehand.js";
import { resolveToolOutputRoot } from "./tool-output-root.js";

describe("Freehand home paths", () => {
  const originalFreehandHome = process.env.FREEHAND_HOME;
  const originalHomeDir = process.env.HOME_DIR;

  afterEach(() => {
    if (originalFreehandHome === undefined) delete process.env.FREEHAND_HOME;
    else process.env.FREEHAND_HOME = originalFreehandHome;
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
  });

  it("treats FREEHAND_HOME as the home itself in global scope only", () => {
    delete process.env.FREEHAND_HOME;
    expect(getFreehandHome()).toBeUndefined();
    expect(getFreehandRelativeDirPath({ global: true, relativeDirPath: "skills" })).toBe(
      join(".freehand", "skills"),
    );

    process.env.FREEHAND_HOME = "  /custom-freehand  ";
    expect(getFreehandHome()).toBe(resolve("/custom-freehand"));
    expect(getFreehandRelativeDirPath({ global: true, relativeDirPath: "skills" })).toBe("skills");
    expect(getFreehandRelativeDirPath({ global: true })).toBe(".");
    expect(getFreehandRelativeDirPath({ global: false, relativeDirPath: "commands" })).toBe(
      join(".freehand", "commands"),
    );
  });

  it("ignores a blank FREEHAND_HOME, as Freehand does", () => {
    process.env.FREEHAND_HOME = "   ";
    expect(getFreehandHome()).toBeUndefined();
  });

  it("declares both config.json spellings regardless of FREEHAND_HOME", () => {
    const declared = getFreehandSharedConfigWritePaths().map((path) => path.relativeDirPath);
    process.env.FREEHAND_HOME = "/custom-freehand";

    expect(declared).toEqual([".freehand", "."]);
    expect(getFreehandSharedConfigWritePaths().map((path) => path.relativeDirPath)).toEqual(
      declared,
    );
  });

  it("keys the shared config by the file the current scope actually writes", () => {
    delete process.env.FREEHAND_HOME;
    expect(getFreehandConfigSharedFileKey({ global: true })).toBe(".freehand/config.json");

    process.env.FREEHAND_HOME = "/custom-freehand";
    expect(getFreehandConfigSharedFileKey({ global: true })).toBe("config.json");
  });

  it("keeps the rulesync source root under the rulesync home when the override is set", () => {
    process.env.HOME_DIR = "/rulesync-home";
    process.env.FREEHAND_HOME = "/custom-freehand";
    expect(
      getFreehandRulesyncOutputRoot({ nativeOutputRoot: "/custom-freehand", global: true }),
    ).toBe("/rulesync-home");
    expect(getFreehandRulesyncOutputRoot({ nativeOutputRoot: "/project", global: false })).toBe(
      "/project",
    );
  });

  it("substitutes FREEHAND_HOME for the global output root of the freehand target", () => {
    process.env.FREEHAND_HOME = "/custom-freehand";
    expect(
      resolveToolOutputRoot({
        outputRoot: "/home/user",
        toolTarget: "freehand",
        feature: "rules",
        global: true,
      }),
    ).toBe(resolve("/custom-freehand"));
    expect(
      resolveToolOutputRoot({
        outputRoot: "/project",
        toolTarget: "freehand",
        feature: "rules",
        global: false,
      }),
    ).toBe("/project");
    expect(
      resolveToolOutputRoot({
        outputRoot: "/home/user",
        toolTarget: "fx",
        feature: "rules",
        global: true,
      }),
    ).toBe("/home/user");
  });
});
