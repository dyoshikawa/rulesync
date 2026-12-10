import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  getKiroCliHome,
  getKiroRelativeDirPath,
  getKiroRulesyncOutputRoot,
  resolveKiroHome,
} from "./kiro.js";

describe("resolveKiroHome", () => {
  describe("POSIX paths", () => {
    const resolvePosix = (value: string | undefined) =>
      resolveKiroHome({ value, homeDirectory: "/home/me", platform: "linux" });

    it("accepts an absolute path and normalizes it", () => {
      expect(resolvePosix("/work/kiro")).toBe("/work/kiro");
      expect(resolvePosix("  /work/kiro/  ")).toBe("/work/kiro");
      expect(resolvePosix("/work/./other/../kiro")).toBe("/work/kiro");
      expect(resolvePosix("/home/me/.kiro-work")).toBe("/home/me/.kiro-work");
      expect(resolvePosix("/home/me/profiles/work")).toBe("/home/me/profiles/work");
    });

    it("falls back to the default for unset and blank values", () => {
      expect(resolvePosix(undefined)).toBeUndefined();
      expect(resolvePosix("")).toBeUndefined();
      expect(resolvePosix("   ")).toBeUndefined();
    });

    it("falls back for a relative path, including an unexpanded ~", () => {
      expect(resolvePosix("kiro")).toBeUndefined();
      expect(resolvePosix("./kiro")).toBeUndefined();
      expect(resolvePosix("~/kiro")).toBeUndefined();
      expect(resolvePosix("~")).toBeUndefined();
    });

    it("falls back for the filesystem root, the home directory and its ancestors", () => {
      expect(resolvePosix("/")).toBeUndefined();
      expect(resolvePosix("//")).toBeUndefined();
      expect(resolvePosix("/home/me")).toBeUndefined();
      expect(resolvePosix("/home/me/")).toBeUndefined();
      expect(resolvePosix("/home/me/sub/..")).toBeUndefined();
      expect(resolvePosix("/home")).toBeUndefined();
    });

    it("does not mistake a sibling sharing the home prefix for an ancestor", () => {
      expect(resolvePosix("/home/me2")).toBe("/home/me2");
      expect(resolvePosix("/home/..kiro")).toBe("/home/..kiro");
    });
  });

  describe("Windows paths", () => {
    const resolveWin32 = (value: string | undefined) =>
      resolveKiroHome({ value, homeDirectory: "C:\\Users\\me", platform: "win32" });

    it("accepts an absolute drive or UNC path and normalizes it", () => {
      expect(resolveWin32("D:\\kiro\\work")).toBe("D:\\kiro\\work");
      expect(resolveWin32("D:/kiro/work/")).toBe("D:\\kiro\\work");
      expect(resolveWin32("C:\\Users\\me\\.kiro-work")).toBe("C:\\Users\\me\\.kiro-work");
      expect(resolveWin32("\\\\server\\share\\kiro")).toBe("\\\\server\\share\\kiro");
    });

    it("falls back for a relative or drive-relative path", () => {
      expect(resolveWin32("kiro")).toBeUndefined();
      expect(resolveWin32("C:kiro")).toBeUndefined();
      expect(resolveWin32("~\\kiro")).toBeUndefined();
    });

    it("falls back for a drive root, a UNC share root, the home directory and its ancestors", () => {
      expect(resolveWin32("C:\\")).toBeUndefined();
      expect(resolveWin32("D:/")).toBeUndefined();
      expect(resolveWin32("\\\\server\\share\\")).toBeUndefined();
      expect(resolveWin32("C:\\Users\\me")).toBeUndefined();
      expect(resolveWin32("C:\\Users")).toBeUndefined();
    });

    it("compares the home directory case-insensitively", () => {
      expect(resolveWin32("c:\\users\\ME")).toBeUndefined();
      expect(resolveWin32("c:\\USERS")).toBeUndefined();
    });
  });
});

describe("Kiro CLI global directory", () => {
  const originalKiroHome = process.env.KIRO_HOME;
  const originalHomeDir = process.env.HOME_DIR;
  const homeDir = resolve("/rulesync-home");
  const kiroHome = resolve("/custom-kiro");

  beforeEach(() => {
    process.env.HOME_DIR = homeDir;
  });

  afterEach(() => {
    if (originalKiroHome === undefined) delete process.env.KIRO_HOME;
    else process.env.KIRO_HOME = originalKiroHome;
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
  });

  it("reads KIRO_HOME, ignoring values Kiro itself ignores", () => {
    delete process.env.KIRO_HOME;
    expect(getKiroCliHome()).toBeUndefined();

    process.env.KIRO_HOME = kiroHome;
    expect(getKiroCliHome()).toBe(kiroHome);

    for (const ignored of ["relative/kiro", "~/kiro", homeDir, resolve("/"), " "]) {
      process.env.KIRO_HOME = ignored;
      expect(getKiroCliHome()).toBeUndefined();
    }
  });

  it("treats KIRO_HOME naming ~/.kiro itself as the default", () => {
    process.env.KIRO_HOME = join(homeDir, ".kiro");
    expect(getKiroCliHome()).toBeUndefined();
  });

  it("strips the .kiro prefix only for kiro-cli in global scope with KIRO_HOME", () => {
    delete process.env.KIRO_HOME;
    const settings = join(".kiro", "settings");
    expect(
      getKiroRelativeDirPath({ toolTarget: "kiro-cli", global: true, relativeDirPath: settings }),
    ).toBe(settings);

    process.env.KIRO_HOME = kiroHome;
    expect(
      getKiroRelativeDirPath({ toolTarget: "kiro-cli", global: true, relativeDirPath: settings }),
    ).toBe("settings");
    expect(
      getKiroRelativeDirPath({ toolTarget: "kiro-cli", global: true, relativeDirPath: ".kiro" }),
    ).toBe(".");
    expect(
      getKiroRelativeDirPath({ toolTarget: "kiro-cli", global: false, relativeDirPath: settings }),
    ).toBe(settings);
    expect(
      getKiroRelativeDirPath({ toolTarget: "kiro-ide", global: true, relativeDirPath: settings }),
    ).toBe(settings);
    expect(
      getKiroRelativeDirPath({ toolTarget: "kiro", global: true, relativeDirPath: settings }),
    ).toBe(settings);
  });

  it("refuses a global path outside .kiro when KIRO_HOME is set", () => {
    process.env.KIRO_HOME = kiroHome;
    expect(() =>
      getKiroRelativeDirPath({
        toolTarget: "kiro-cli",
        global: true,
        relativeDirPath: join(".kiro", "..", "outside"),
      }),
    ).toThrow("Kiro global path must be within .kiro");
    expect(() =>
      getKiroRelativeDirPath({ toolTarget: "kiro-cli", global: true, relativeDirPath: "other" }),
    ).toThrow("Kiro global path must be within .kiro");
  });

  it("keeps imported rulesync sources under the rulesync home", () => {
    delete process.env.KIRO_HOME;
    expect(getKiroRulesyncOutputRoot({ nativeOutputRoot: homeDir })).toBe(homeDir);

    process.env.KIRO_HOME = kiroHome;
    expect(getKiroRulesyncOutputRoot({ nativeOutputRoot: kiroHome })).toBe(homeDir);
    expect(getKiroRulesyncOutputRoot({ nativeOutputRoot: homeDir })).toBe(homeDir);
    const project = resolve("/project");
    expect(getKiroRulesyncOutputRoot({ nativeOutputRoot: project })).toBe(project);
  });
});
