import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resolveToolOutputRoot } from "./tool-output-root.js";

describe("resolveToolOutputRoot", () => {
  const originalHermesHome = process.env.HERMES_HOME;
  const originalKimiHome = process.env.KIMI_CODE_HOME;
  const originalDeepagentsHome = process.env.DEEPAGENTS_HOME;
  const originalHomeDir = process.env.HOME_DIR;
  const originalKiroHome = process.env.KIRO_HOME;
  const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;

  beforeEach(() => {
    // `getDeepagentsHome` compares the override against the home directory,
    // which the test environment refuses to resolve without `HOME_DIR`.
    process.env.HOME_DIR = "/rulesync-home";
  });

  afterEach(() => {
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
    if (originalHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = originalHermesHome;
    if (originalKimiHome === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = originalKimiHome;
    if (originalDeepagentsHome === undefined) delete process.env.DEEPAGENTS_HOME;
    else process.env.DEEPAGENTS_HOME = originalDeepagentsHome;
    if (originalKiroHome === undefined) delete process.env.KIRO_HOME;
    else process.env.KIRO_HOME = originalKiroHome;
    if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  });

  it("substitutes CLAUDE_CONFIG_DIR for the Claude Code targets in global scope only", () => {
    process.env.CLAUDE_CONFIG_DIR = "/xcode/ClaudeAgentConfig";

    for (const toolTarget of ["claudecode", "claudecode-legacy"] as const) {
      expect(
        resolveToolOutputRoot({ outputRoot: "/home", toolTarget, feature: "rules", global: true }),
      ).toBe(resolve("/xcode/ClaudeAgentConfig"));
      expect(
        resolveToolOutputRoot({
          outputRoot: "/project",
          toolTarget,
          feature: "rules",
          global: false,
        }),
      ).toBe("/project");
    }
    expect(
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "codexcli",
        feature: "rules",
        global: true,
      }),
    ).toBe("/home");
  });

  it("rejects a CLAUDE_CONFIG_DIR of the filesystem root, naming the variable", () => {
    process.env.CLAUDE_CONFIG_DIR = "/";

    expect(() =>
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "claudecode",
        feature: "rules",
        global: true,
      }),
    ).toThrow(/CLAUDE_CONFIG_DIR/);
  });

  it("substitutes CODEX_HOME for codexcli in global scope, except for skills and commands", () => {
    vi.stubEnv("CODEX_HOME", "/xcode/codex");
    try {
      for (const feature of ["rules", "mcp", "subagents", "hooks", "permissions"] as const) {
        expect(
          resolveToolOutputRoot({
            outputRoot: "/home",
            toolTarget: "codexcli",
            feature,
            global: true,
          }),
        ).toBe(resolve("/xcode/codex"));
      }
      for (const feature of ["skills", "commands"] as const) {
        expect(
          resolveToolOutputRoot({
            outputRoot: "/home",
            toolTarget: "codexcli",
            feature,
            global: true,
          }),
        ).toBe("/home");
      }
      expect(
        resolveToolOutputRoot({
          outputRoot: "/project",
          toolTarget: "codexcli",
          feature: "rules",
          global: false,
        }),
      ).toBe("/project");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("substitutes KIRO_HOME for kiro-cli in global scope only", () => {
    process.env.KIRO_HOME = "/kiro-profile";

    expect(
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "kiro-cli",
        feature: "rules",
        global: true,
      }),
    ).toBe(resolve("/kiro-profile"));
    expect(
      resolveToolOutputRoot({
        outputRoot: "/project",
        toolTarget: "kiro-cli",
        feature: "rules",
        global: false,
      }),
    ).toBe("/project");
    // Kiro documents KIRO_HOME for the CLI only.
    expect(
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "kiro-ide",
        feature: "rules",
        global: true,
      }),
    ).toBe("/home");
  });

  it("falls back to the caller's output root for a KIRO_HOME Kiro ignores", () => {
    // Kiro falls back to `~/.kiro` for these instead of refusing to start, so
    // rulesync writes the default location rather than failing.
    for (const ignored of ["relative/kiro", "~/kiro", "/", "/rulesync-home", ""]) {
      process.env.KIRO_HOME = ignored;
      expect(
        resolveToolOutputRoot({
          outputRoot: "/home",
          toolTarget: "kiro-cli",
          feature: "rules",
          global: true,
        }),
      ).toBe("/home");
    }
  });

  it("keeps the caller's output root in project scope and for tools without an override", () => {
    process.env.HERMES_HOME = "/hermes-profile";

    expect(
      resolveToolOutputRoot({
        outputRoot: "/project",
        toolTarget: "hermesagent",
        feature: "rules",
        global: false,
      }),
    ).toBe("/project");
    expect(
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "claudecode",
        feature: "rules",
        global: true,
      }),
    ).toBe("/home");
  });

  it("substitutes the tool home override in global scope", () => {
    process.env.HERMES_HOME = "/hermes-profile";
    process.env.KIMI_CODE_HOME = "/kimi-profile";
    process.env.DEEPAGENTS_HOME = "/deepagents-profile";

    expect(
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "hermesagent",
        feature: "rules",
        global: true,
      }),
    ).toBe(resolve("/hermes-profile"));
    expect(
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "kimi-code",
        feature: "rules",
        global: true,
      }),
    ).toBe(resolve("/kimi-profile"));
    expect(
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "deepagents",
        feature: "rules",
        global: true,
      }),
    ).toBe(resolve("/deepagents-profile"));
  });

  it("falls back to the caller's output root when the override is unset", () => {
    delete process.env.HERMES_HOME;
    delete process.env.KIMI_CODE_HOME;
    delete process.env.DEEPAGENTS_HOME;

    expect(
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "hermesagent",
        feature: "rules",
        global: true,
      }),
    ).toBe("/home");
    expect(
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "kimi-code",
        feature: "rules",
        global: true,
      }),
    ).toBe("/home");
    expect(
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "deepagents",
        feature: "rules",
        global: true,
      }),
    ).toBe("/home");
  });

  it("rejects a home override that is the filesystem root, naming the variable", () => {
    // The env-derived root used to bypass validateOutputRoot entirely, so `/`
    // became the output root verbatim.
    process.env.HERMES_HOME = "/";
    expect(() =>
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "hermesagent",
        feature: "rules",
        global: true,
      }),
    ).toThrow("HERMES_HOME is not a usable output root");

    process.env.KIMI_CODE_HOME = "/";
    expect(() =>
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "kimi-code",
        feature: "rules",
        global: true,
      }),
    ).toThrow("KIMI_CODE_HOME is not a usable output root");

    process.env.DEEPAGENTS_HOME = "/";
    expect(() =>
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "deepagents",
        feature: "rules",
        global: true,
      }),
    ).toThrow("DEEPAGENTS_HOME is not a usable output root");
  });

  it("surfaces a DEEPAGENTS_HOME spelling dcode itself rejects", () => {
    process.env.DEEPAGENTS_HOME = "relative/profile";
    expect(() =>
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "deepagents",
        feature: "rules",
        global: true,
      }),
    ).toThrow("Invalid DEEPAGENTS_HOME");

    process.env.HOME_DIR = "/home";
    process.env.DEEPAGENTS_HOME = "~/";
    expect(() =>
      resolveToolOutputRoot({
        outputRoot: "/home",
        toolTarget: "deepagents",
        feature: "rules",
        global: true,
      }),
    ).toThrow("the home directory itself cannot be a profile");
  });

  describe("oh-my-pi agent directory", () => {
    const keys = ["OMP_PROFILE", "PI_PROFILE", "PI_CODING_AGENT_DIR", "PI_CONFIG_DIR"] as const;
    const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

    beforeEach(() => {
      for (const key of keys) delete process.env[key];
    });

    afterEach(() => {
      for (const key of keys) {
        const value = original[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    it("substitutes the relocated agent directory in global scope only", () => {
      expect(
        resolveToolOutputRoot({
          outputRoot: "/home",
          toolTarget: "omp",
          feature: "rules",
          global: true,
        }),
      ).toBe("/home");

      process.env.OMP_PROFILE = "work";
      expect(
        resolveToolOutputRoot({
          outputRoot: "/home",
          toolTarget: "omp",
          feature: "rules",
          global: true,
        }),
      ).toBe(join("/rulesync-home", ".omp", "profiles", "work", "agent"));
      expect(
        resolveToolOutputRoot({
          outputRoot: "/project",
          toolTarget: "omp",
          feature: "rules",
          global: false,
        }),
      ).toBe("/project");

      delete process.env.OMP_PROFILE;
      process.env.PI_CODING_AGENT_DIR = resolve("/custom-agent");
      expect(
        resolveToolOutputRoot({
          outputRoot: "/home",
          toolTarget: "omp",
          feature: "rules",
          global: true,
        }),
      ).toBe(resolve("/custom-agent"));
    });

    it("rejects an agent directory at the filesystem root, naming the variables", () => {
      process.env.PI_CODING_AGENT_DIR = "/";
      expect(() =>
        resolveToolOutputRoot({
          outputRoot: "/home",
          toolTarget: "omp",
          feature: "rules",
          global: true,
        }),
      ).toThrow("PI_CODING_AGENT_DIR / PI_CONFIG_DIR is not a usable output root");
    });
  });
});
