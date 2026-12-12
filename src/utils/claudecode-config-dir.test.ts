import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  assertClaudecodeConfigDirOutsideInputRoots,
  getClaudecodeConfigDir,
  getClaudecodeRelativeDirPath,
  getClaudecodeRulesyncOutputRoot,
} from "./claudecode-config-dir.js";

describe("claudecode-config-dir", () => {
  const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const originalHomeDir = process.env.HOME_DIR;

  beforeEach(() => {
    process.env.HOME_DIR = "/rulesync-home";
  });

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
  });

  describe("getClaudecodeConfigDir", () => {
    it("returns undefined when CLAUDE_CONFIG_DIR is unset or blank", () => {
      delete process.env.CLAUDE_CONFIG_DIR;
      expect(getClaudecodeConfigDir()).toBeUndefined();
      process.env.CLAUDE_CONFIG_DIR = "   ";
      expect(getClaudecodeConfigDir()).toBeUndefined();
    });

    it("resolves the configured directory", () => {
      process.env.CLAUDE_CONFIG_DIR = " /xcode/ClaudeAgentConfig ";
      expect(getClaudecodeConfigDir()).toBe(resolve("/xcode/ClaudeAgentConfig"));
      process.env.CLAUDE_CONFIG_DIR = "relative/claude";
      expect(getClaudecodeConfigDir()).toBe(resolve("relative/claude"));
    });
  });

  describe("getClaudecodeRelativeDirPath", () => {
    it("keeps the canonical path at project scope and without an override", () => {
      process.env.CLAUDE_CONFIG_DIR = "/xcode/ClaudeAgentConfig";
      expect(
        getClaudecodeRelativeDirPath({ global: false, relativeDirPath: join(".claude", "skills") }),
      ).toBe(join(".claude", "skills"));

      delete process.env.CLAUDE_CONFIG_DIR;
      expect(
        getClaudecodeRelativeDirPath({ global: true, relativeDirPath: join(".claude", "skills") }),
      ).toBe(join(".claude", "skills"));
    });

    it("strips the .claude prefix in global scope when CLAUDE_CONFIG_DIR is set", () => {
      process.env.CLAUDE_CONFIG_DIR = "/xcode/ClaudeAgentConfig";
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
      process.env.CLAUDE_CONFIG_DIR = "/xcode/ClaudeAgentConfig";
      expect(getClaudecodeRelativeDirPath({ global: true, relativeDirPath: "." })).toBe(".");
      expect(getClaudecodeRelativeDirPath({ global: true, relativeDirPath: ".claude-work" })).toBe(
        ".claude-work",
      );
    });
  });

  describe("getClaudecodeRulesyncOutputRoot", () => {
    it("sends imported sources back to the home directory under an override", () => {
      process.env.CLAUDE_CONFIG_DIR = "/xcode/ClaudeAgentConfig";
      expect(
        getClaudecodeRulesyncOutputRoot({
          nativeOutputRoot: "/xcode/ClaudeAgentConfig",
          global: true,
        }),
      ).toBe("/rulesync-home");
      expect(getClaudecodeRulesyncOutputRoot({ nativeOutputRoot: "/project", global: false })).toBe(
        "/project",
      );
    });
  });

  describe("assertClaudecodeConfigDirOutsideInputRoots", () => {
    it("allows an unset override and a directory beside the sources", () => {
      delete process.env.CLAUDE_CONFIG_DIR;
      expect(() =>
        assertClaudecodeConfigDirOutsideInputRoots({ inputRoots: ["/rulesync-home"] }),
      ).not.toThrow();

      process.env.CLAUDE_CONFIG_DIR = "/rulesync-home/claude-work";
      expect(() =>
        assertClaudecodeConfigDirOutsideInputRoots({ inputRoots: ["/rulesync-home"] }),
      ).not.toThrow();
    });

    it("refuses a directory inside .rulesync/ or one that contains an input root", () => {
      for (const configDir of [
        "/rulesync-home/.rulesync",
        "/rulesync-home/.rulesync/claude",
        "/rulesync-home",
        "/",
      ]) {
        process.env.CLAUDE_CONFIG_DIR = configDir;
        expect(() =>
          assertClaudecodeConfigDirOutsideInputRoots({ inputRoots: ["/rulesync-home"] }),
        ).toThrow(/CLAUDE_CONFIG_DIR .* overlaps the rulesync input root/);
      }
    });
  });
});
