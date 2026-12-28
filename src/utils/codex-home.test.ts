import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { withCanonicalToolPaths } from "./canonical-tool-paths.js";
import {
  assertCodexHomeIsDirectory,
  assertCodexHomeOutsideInputRoots,
  checkCodexHomeForRun,
  getCodexcliRelativeDirPath,
  getCodexHome,
  getCodexUserConfigFile,
  isCodexUserConfigFile,
} from "./codex-home.js";

describe("codex-home", () => {
  let homeDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir: homeDir, cleanup } = await setupTestDirectory({ home: true }));
    vi.stubEnv("HOME_DIR", homeDir);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await cleanup();
  });

  describe("getCodexHome", () => {
    it("returns undefined when CODEX_HOME is unset or empty", () => {
      vi.stubEnv("CODEX_HOME", undefined);
      expect(getCodexHome()).toBeUndefined();
      vi.stubEnv("CODEX_HOME", "");
      expect(getCodexHome()).toBeUndefined();
    });

    it("takes any other value verbatim, as Codex does", () => {
      for (const value of [join(homeDir, "codex"), "relative/codex", "~/codex", " "]) {
        vi.stubEnv("CODEX_HOME", value);
        expect(getCodexHome()).toBe(resolve(value));
      }
    });

    it("refuses the home directory, its ancestors, the root and a link to them", async () => {
      const { testDir: linkParent, cleanup: cleanupLinkParent } = await setupTestDirectory();
      try {
        const link = join(linkParent, "home-link");
        await symlink(homeDir, link, "junction");
        for (const value of [homeDir, resolve(homeDir, ".."), resolve("/"), link]) {
          vi.stubEnv("CODEX_HOME", value);
          expect(() => getCodexHome()).toThrow(/Invalid CODEX_HOME .*home directory/);
        }
      } finally {
        await cleanupLinkParent();
      }
    });

    it("treats a value that names ~/.codex, also through a link, as the default", async () => {
      vi.stubEnv("CODEX_HOME", join(homeDir, ".codex"));
      expect(getCodexHome()).toBeUndefined();

      const dotfiles = join(homeDir, "dotfiles", "codex");
      await mkdir(dotfiles, { recursive: true });
      await symlink(dotfiles, join(homeDir, ".codex"), "junction");
      vi.stubEnv("CODEX_HOME", dotfiles);
      expect(getCodexHome()).toBeUndefined();
    });

    it("uses a directory outside home that ~/.codex links to when it is named itself", async () => {
      const { testDir: outside, cleanup: cleanupOutside } = await setupTestDirectory();
      try {
        await symlink(outside, join(homeDir, ".codex"), "junction");
        vi.stubEnv("CODEX_HOME", outside);
        expect(getCodexHome()).toBe(outside);
        // Named through the link, it is the default location.
        vi.stubEnv("CODEX_HOME", join(homeDir, ".codex"));
        expect(getCodexHome()).toBeUndefined();
      } finally {
        await cleanupOutside();
      }
    });

    it("does not mistake a directory inside ~/.codex for the default", () => {
      vi.stubEnv("CODEX_HOME", join(homeDir, ".codex", "work"));
      expect(getCodexHome()).toBe(join(homeDir, ".codex", "work"));
    });

    it("returns undefined while canonical paths are requested", () => {
      vi.stubEnv("CODEX_HOME", join(homeDir, "codex"));
      expect(withCanonicalToolPaths(() => getCodexHome())).toBeUndefined();
      expect(getCodexHome()).toBe(join(homeDir, "codex"));
    });
  });

  describe("getCodexcliRelativeDirPath", () => {
    it("strips the .codex prefix only in global scope with an override", () => {
      const agents = join(".codex", "agents");
      vi.stubEnv("CODEX_HOME", "");
      expect(getCodexcliRelativeDirPath({ global: true, relativeDirPath: agents })).toBe(agents);

      vi.stubEnv("CODEX_HOME", join(homeDir, "codex"));
      expect(getCodexcliRelativeDirPath({ global: false, relativeDirPath: agents })).toBe(agents);
      expect(getCodexcliRelativeDirPath({ global: true, relativeDirPath: agents })).toBe("agents");
      expect(getCodexcliRelativeDirPath({ global: true, relativeDirPath: ".codex" })).toBe(".");
    });

    it("does not judge the variable in project scope", () => {
      vi.stubEnv("CODEX_HOME", homeDir);
      expect(getCodexcliRelativeDirPath({ global: false, relativeDirPath: ".codex" })).toBe(
        ".codex",
      );
    });
  });

  describe("getCodexUserConfigFile", () => {
    it("names the user-level config.toml Codex reads", () => {
      vi.stubEnv("CODEX_HOME", "");
      expect(getCodexUserConfigFile()).toEqual({
        path: join(homeDir, ".codex", "config.toml"),
        displayPath: "~/.codex/config.toml",
      });
      const path = join(homeDir, "codex", "config.toml");
      vi.stubEnv("CODEX_HOME", join(homeDir, "codex"));
      expect(getCodexUserConfigFile()).toEqual({ path, displayPath: path });
    });
  });

  describe("isCodexUserConfigFile", () => {
    it("recognizes the user-level file however it is reached", async () => {
      await mkdir(join(homeDir, "codex"));
      await symlink(join(homeDir, "codex"), join(homeDir, "link"), "junction");
      vi.stubEnv("CODEX_HOME", join(homeDir, "codex"));
      expect(isCodexUserConfigFile(join(homeDir, "codex", "config.toml"))).toBe(true);
      expect(isCodexUserConfigFile(join(homeDir, "link", "config.toml"))).toBe(true);
      expect(isCodexUserConfigFile(join(homeDir, ".codex", "config.toml"))).toBe(false);
    });
  });

  describe("checkCodexHomeForRun", () => {
    const run = (overrides: Partial<Parameters<typeof checkCodexHomeForRun>[0]> = {}) => {
      const logger = createMockLogger();
      checkCodexHomeForRun({
        global: true,
        toolTargets: ["codexcli"],
        getFeatures: () => ["rules"],
        logger,
        ...overrides,
      });
      return logger;
    };

    it("names the relocated directory once and stays quiet for the default", async () => {
      vi.stubEnv("CODEX_HOME", "");
      expect(run().info).not.toHaveBeenCalled();

      await mkdir(join(homeDir, "codex"));
      vi.stubEnv("CODEX_HOME", join(homeDir, "codex"));
      const logger = run();
      expect(logger.info).toHaveBeenCalledTimes(1);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("CODEX_HOME is set"));
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("refuses a missing directory only for a run that uses it", () => {
      vi.stubEnv("CODEX_HOME", join(homeDir, "missing"));
      expect(() => run()).toThrow(/does not exist/);
      expect(() => run({ global: false })).not.toThrow();
      expect(() => run({ toolTargets: ["claudecode"] })).not.toThrow();
      expect(() => run({ getFeatures: () => ["skills", "commands"] })).not.toThrow();
    });

    it("warns about a relative value", async () => {
      vi.spyOn(process, "cwd").mockReturnValue(homeDir);
      await mkdir(join(homeDir, "codex"));
      vi.stubEnv("CODEX_HOME", "codex");
      expect(run().warn).toHaveBeenCalledWith(expect.stringContaining("is a relative path"));
    });
  });

  describe("assertCodexHomeOutsideInputRoots", () => {
    it("allows an unset override and a directory beside the sources", () => {
      const inputRoots = [join(homeDir, ".rulesync")];
      for (const value of ["", join(homeDir, "codex")]) {
        vi.stubEnv("CODEX_HOME", value);
        expect(() => assertCodexHomeOutsideInputRoots({ inputRoots })).not.toThrow();
      }
    });

    it("refuses an overlap with an input root, also through a link", async () => {
      const project = join(homeDir, "work", "project");
      const sourceDir = join(project, ".rulesync");
      await mkdir(sourceDir, { recursive: true });
      const link = join(homeDir, "codex-link");
      await symlink(sourceDir, link, "junction");
      for (const value of [sourceDir, join(sourceDir, "sub"), project, join(link, "sub")]) {
        vi.stubEnv("CODEX_HOME", value);
        expect(() => assertCodexHomeOutsideInputRoots({ inputRoots: [sourceDir] })).toThrow(
          /CODEX_HOME .* overlaps the rulesync input root/,
        );
      }
    });
  });

  describe("assertCodexHomeIsDirectory", () => {
    it("accepts the default and an existing directory", async () => {
      await mkdir(join(homeDir, "codex"));
      for (const value of ["", join(homeDir, ".codex"), join(homeDir, "codex")]) {
        vi.stubEnv("CODEX_HOME", value);
        expect(() => assertCodexHomeIsDirectory()).not.toThrow();
      }
    });

    it("refuses a missing path and a file, as Codex does", async () => {
      vi.stubEnv("CODEX_HOME", join(homeDir, "missing"));
      expect(() => assertCodexHomeIsDirectory()).toThrow(/does not exist/);
      await writeFile(join(homeDir, "file"), "");
      vi.stubEnv("CODEX_HOME", join(homeDir, "file"));
      expect(() => assertCodexHomeIsDirectory()).toThrow(/is not a directory/);
      vi.stubEnv("CODEX_HOME", "~/missing-codex");
      expect(() => assertCodexHomeIsDirectory()).toThrow(/literal "~"/);
    });
  });
});
