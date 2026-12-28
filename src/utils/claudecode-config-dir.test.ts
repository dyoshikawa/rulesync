import { mkdir, symlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { setupTestDirectory } from "../test-utils/test-directories.js";
import { withCanonicalToolPaths } from "./canonical-tool-paths.js";
import {
  assertClaudecodeConfigDirOutsideInputRoots,
  getClaudecodeConfigDir,
  getClaudecodeConfigDirWarning,
  getClaudecodeRelativeDirPath,
} from "./claudecode-config-dir.js";

describe("claudecode-config-dir", () => {
  const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const originalHomeDir = process.env.HOME_DIR;
  let homeDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir: homeDir, cleanup } = await setupTestDirectory({ home: true }));
    process.env.HOME_DIR = homeDir;
  });

  afterEach(async () => {
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
    await cleanup();
  });

  describe("getClaudecodeConfigDir", () => {
    it("returns undefined when CLAUDE_CONFIG_DIR is unset or blank", () => {
      delete process.env.CLAUDE_CONFIG_DIR;
      expect(getClaudecodeConfigDir()).toBeUndefined();
      process.env.CLAUDE_CONFIG_DIR = "   ";
      expect(getClaudecodeConfigDir()).toBeUndefined();
    });

    it("resolves the configured directory", () => {
      const configDir = join(homeDir, "Library", "ClaudeAgentConfig");
      process.env.CLAUDE_CONFIG_DIR = ` ${configDir} `;
      expect(getClaudecodeConfigDir()).toBe(configDir);
      process.env.CLAUDE_CONFIG_DIR = "relative/claude";
      expect(getClaudecodeConfigDir()).toBe(resolve("relative/claude"));
    });

    it("refuses the home directory, its ancestors and the filesystem root", () => {
      for (const value of [homeDir, `${homeDir}/`, dirname(homeDir), resolve("/")]) {
        process.env.CLAUDE_CONFIG_DIR = value;
        expect(() => getClaudecodeConfigDir()).toThrow(
          /CLAUDE_CONFIG_DIR .* is the home directory or one of its ancestors/,
        );
      }
    });

    it("refuses a symbolic link to the home directory", async () => {
      const { testDir: linkParent, cleanup: cleanupLinkParent } = await setupTestDirectory();
      try {
        const link = join(linkParent, "home-link");
        await symlink(homeDir, link, "junction");
        process.env.CLAUDE_CONFIG_DIR = link;
        expect(() => getClaudecodeConfigDir()).toThrow(/home directory/);
      } finally {
        await cleanupLinkParent();
      }
    });

    it("returns undefined while canonical paths are requested", () => {
      process.env.CLAUDE_CONFIG_DIR = join(homeDir, "claude-work");
      expect(withCanonicalToolPaths(() => getClaudecodeConfigDir())).toBeUndefined();
      expect(getClaudecodeConfigDir()).toBe(join(homeDir, "claude-work"));
    });
  });

  describe("getClaudecodeConfigDirWarning", () => {
    it("warns only about a value that starts with a literal ~", () => {
      delete process.env.CLAUDE_CONFIG_DIR;
      expect(getClaudecodeConfigDirWarning()).toBeUndefined();
      process.env.CLAUDE_CONFIG_DIR = join(homeDir, "claude-work");
      expect(getClaudecodeConfigDirWarning()).toBeUndefined();
      process.env.CLAUDE_CONFIG_DIR = "~/claude-work";
      expect(getClaudecodeConfigDirWarning()).toMatch(/literal "~"/);
    });
  });

  describe("getClaudecodeRelativeDirPath", () => {
    it("keeps the canonical path at project scope and without an override", () => {
      process.env.CLAUDE_CONFIG_DIR = join(homeDir, "claude-work");
      expect(
        getClaudecodeRelativeDirPath({ global: false, relativeDirPath: join(".claude", "skills") }),
      ).toBe(join(".claude", "skills"));

      delete process.env.CLAUDE_CONFIG_DIR;
      expect(
        getClaudecodeRelativeDirPath({ global: true, relativeDirPath: join(".claude", "skills") }),
      ).toBe(join(".claude", "skills"));
    });

    it("strips the .claude prefix in global scope when CLAUDE_CONFIG_DIR is set", () => {
      process.env.CLAUDE_CONFIG_DIR = join(homeDir, "claude-work");
      expect(
        getClaudecodeRelativeDirPath({ global: true, relativeDirPath: join(".claude", "skills") }),
      ).toBe("skills");
      expect(
        getClaudecodeRelativeDirPath({
          global: true,
          relativeDirPath: join(".claude", "output-styles"),
        }),
      ).toBe("output-styles");
      expect(getClaudecodeRelativeDirPath({ global: true, relativeDirPath: ".claude" })).toBe(".");
      expect(
        getClaudecodeRelativeDirPath({ global: true, relativeDirPath: join(".claude", ".") }),
      ).toBe(".");
    });

    it("keeps a path outside .claude, such as the root of .claude.json", () => {
      process.env.CLAUDE_CONFIG_DIR = join(homeDir, "claude-work");
      expect(getClaudecodeRelativeDirPath({ global: true, relativeDirPath: "." })).toBe(".");
      expect(getClaudecodeRelativeDirPath({ global: true, relativeDirPath: ".claude-work" })).toBe(
        ".claude-work",
      );
    });

    it("keeps the canonical path while canonical paths are requested", () => {
      process.env.CLAUDE_CONFIG_DIR = join(homeDir, "claude-work");
      expect(
        withCanonicalToolPaths(() =>
          getClaudecodeRelativeDirPath({
            global: true,
            relativeDirPath: join(".claude", "skills"),
          }),
        ),
      ).toBe(join(".claude", "skills"));
    });

    it("refuses a callback that returns a promise, after restoring the relocation", () => {
      process.env.CLAUDE_CONFIG_DIR = join(homeDir, "claude-work");
      expect(() => withCanonicalToolPaths(() => Promise.resolve(1))).toThrow(
        /synchronous callback only/,
      );
      expect(() =>
        withCanonicalToolPaths(async () => {
          await Promise.resolve();
        }),
      ).toThrow(/synchronous callback only/);
      expect(getClaudecodeConfigDir()).toBe(join(homeDir, "claude-work"));
    });
  });

  describe("assertClaudecodeConfigDirOutsideInputRoots", () => {
    it("allows an unset override and a directory beside the sources", () => {
      // Input roots are the source directories themselves.
      const sourceDir = join(homeDir, ".rulesync");
      delete process.env.CLAUDE_CONFIG_DIR;
      expect(() =>
        assertClaudecodeConfigDirOutsideInputRoots({ inputRoots: [sourceDir] }),
      ).not.toThrow();

      process.env.CLAUDE_CONFIG_DIR = join(homeDir, "claude-work");
      expect(() =>
        assertClaudecodeConfigDirOutsideInputRoots({ inputRoots: [sourceDir] }),
      ).not.toThrow();
    });

    it("refuses a directory that equals, contains or lies inside an input root", () => {
      const project = join(homeDir, "work", "project");
      const sourceDir = join(project, ".rulesync");
      for (const configDir of [sourceDir, join(sourceDir, "sub"), project, join(homeDir, "work")]) {
        process.env.CLAUDE_CONFIG_DIR = configDir;
        expect(() =>
          assertClaudecodeConfigDirOutsideInputRoots({
            inputRoots: [join(homeDir, "other", ".rulesync"), sourceDir],
          }),
        ).toThrow(/CLAUDE_CONFIG_DIR .* overlaps the rulesync input root/);
      }
    });

    it("refuses a symbolic link that leads into the sources", async () => {
      const sourceDir = join(homeDir, "work", "project", ".rulesync");
      await mkdir(sourceDir, { recursive: true });
      const link = join(homeDir, "claude-link");
      await symlink(sourceDir, link, "junction");

      process.env.CLAUDE_CONFIG_DIR = join(link, "sub");
      expect(() => assertClaudecodeConfigDirOutsideInputRoots({ inputRoots: [sourceDir] })).toThrow(
        /overlaps the rulesync input root/,
      );
    });
  });
});
