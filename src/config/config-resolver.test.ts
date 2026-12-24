import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import type { ToolTargets } from "../types/tool-targets.js";
import { writeFileContent } from "../utils/file.js";
import { fallbackLogger, type Logger } from "../utils/logger.js";
import { ConfigResolver, resolveEffectiveInputRoots } from "./config-resolver.js";

const { getHomeDirectoryMock } = vi.hoisted(() => {
  return {
    getHomeDirectoryMock: vi.fn(),
  };
});

vi.mock("../utils/file.js", async () => {
  const actual = await vi.importActual<typeof import("../utils/file.js")>("../utils/file.js");
  return {
    ...actual,
    getHomeDirectory: getHomeDirectoryMock,
  };
});

describe("config-resolver", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  let homeDir: string;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
    homeDir = testDir;
    // Convert relative testDir to absolute path for mocking process.cwd()
    const absoluteTestDir = resolve(testDir);
    vi.spyOn(process, "cwd").mockReturnValue(absoluteTestDir);
    getHomeDirectoryMock.mockReturnValue(homeDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
    getHomeDirectoryMock.mockClear();
  });

  describe("deprecated target aliases", () => {
    it("should resolve grokcli in object-form targets of the config file", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: { grokcli: ["rules"], cursor: ["rules"] } }),
      );

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getTargets()).toEqual(["cursor", "grokbuild"]);
      expect(config.getConfigFileTargets()).toEqual(["cursor", "grokbuild"]);
    });

    it("should resolve grokcli in array-form targets of the config file", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["grokcli"], features: ["rules"] }),
      );

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getTargets()).toEqual(["grokbuild"]);
    });

    it("should resolve grokcli passed on the command line", async () => {
      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
        targets: ["grokcli"] as unknown as ["grokbuild"],
        features: ["rules"],
      });

      expect(config.getTargets()).toEqual(["grokbuild"]);
    });
  });

  describe("global configuration", () => {
    it("should load global: true from config file", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        global: true,
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getGlobal()).toBe(true);
    });

    it("should load global: false from config file", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        global: false,
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getGlobal()).toBe(false);
    });

    it("should default global to false when not specified", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getGlobal()).toBe(false);
    });

    it("should allow CLI flag to override config file", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        global: false,
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
        global: true,
      });

      expect(config.getGlobal()).toBe(true);
    });
  });

  describe("silent configuration", () => {
    it("should load silent: true from config file", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        silent: true,
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getSilent()).toBe(true);
    });

    it("should load silent: false from config file", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        silent: false,
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getSilent()).toBe(false);
    });

    it("should default silent to false when not specified", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getSilent()).toBe(false);
    });

    it("should allow CLI flag to override config file for silent", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        silent: false,
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
        silent: true,
      });

      expect(config.getSilent()).toBe(true);
    });

    it("should re-configure the supplied logger from config-file silent/verbose", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        silent: true,
        verbose: false,
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);
      const logger = { warn: vi.fn(), configure: vi.fn() } as unknown as Logger;
      const fallbackConfigureSpy = vi.spyOn(fallbackLogger, "configure");

      try {
        await ConfigResolver.resolve({ configPath: join(testDir, "rulesync.jsonc") }, { logger });

        expect(logger.configure).toHaveBeenCalledWith({ verbose: false, silent: true });
        expect(fallbackConfigureSpy).toHaveBeenCalledWith({ verbose: false, silent: true });
      } finally {
        fallbackConfigureSpy.mockRestore();
        fallbackLogger.configure({ verbose: false, silent: false });
      }
    });

    it("should re-configure the supplied logger with CLI flags winning over the config file", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        silent: false,
        verbose: false,
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);
      const logger = { warn: vi.fn(), configure: vi.fn() } as unknown as Logger;

      try {
        await ConfigResolver.resolve(
          { configPath: join(testDir, "rulesync.jsonc"), silent: true, verbose: true },
          { logger },
        );

        expect(logger.configure).toHaveBeenCalledWith({ verbose: true, silent: true });
      } finally {
        fallbackLogger.configure({ verbose: false, silent: false });
      }
    });

    it("should enable logger verbose from config-file verbose", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        verbose: true,
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);
      const logger = { warn: vi.fn(), configure: vi.fn() } as unknown as Logger;

      try {
        await ConfigResolver.resolve({ configPath: join(testDir, "rulesync.jsonc") }, { logger });

        expect(logger.configure).toHaveBeenCalledWith({ verbose: true, silent: false });
      } finally {
        fallbackLogger.configure({ verbose: false, silent: false });
      }
    });

    it("should not touch the fallbackLogger when no logger is supplied", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        silent: true,
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);
      const fallbackConfigureSpy = vi.spyOn(fallbackLogger, "configure");

      try {
        await ConfigResolver.resolve({ configPath: join(testDir, "rulesync.jsonc") });

        expect(fallbackConfigureSpy).not.toHaveBeenCalled();
      } finally {
        fallbackConfigureSpy.mockRestore();
      }
    });
  });

  describe("retireTargets", () => {
    beforeEach(async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ outputRoots: ["./"], targets: ["claudecode"] }),
      );
    });

    it("defaults to no retired targets", async () => {
      const config = await ConfigResolver.resolve({ configPath: join(testDir, "rulesync.jsonc") });
      expect(config.getRetireTargets()).toEqual([]);
    });

    it("takes retired targets from the CLI", async () => {
      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
        retireTargets: ["cursor"],
        features: ["rules"],
      });
      expect(config.getRetireTargets()).toEqual(["cursor"]);
    });

    it("resolves a deprecated target alias in retired targets", async () => {
      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
        retireTargets: ["grokcli"] as unknown as ["grokbuild"],
        features: ["rules"],
      });
      expect(config.getRetireTargets()).toEqual(["grokbuild"]);
    });

    it("requires --features", async () => {
      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
          retireTargets: ["cursor"],
        }),
      ).rejects.toThrow(/requires --features/);
    });

    it("rejects the '*' feature wildcard", async () => {
      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
          retireTargets: ["cursor"],
          features: ["*"],
        }),
      ).rejects.toThrow(/requires --features/);
    });

    it("rejects --retire-targets combined with --targets", async () => {
      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
          targets: ["claudecode"],
          retireTargets: ["cursor"],
        }),
      ).rejects.toThrow(/cannot be combined with --targets/);
    });

    it("rejects retiring a target the config file still declares", async () => {
      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
          retireTargets: ["claudecode"],
          features: ["rules"],
        }),
      ).rejects.toThrow(/still configured: claudecode/);
    });

    it("keeps the configured per-target features with object-form targets", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ outputRoots: ["./"], targets: { claudecode: ["rules"] } }),
      );
      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
        retireTargets: ["cursor"],
        features: ["mcp"],
      });
      expect(config.getFeatures("claudecode")).toEqual(["rules"]);
      expect(config.getRetireFeatures()).toEqual(["mcp"]);
    });

    it("scopes an array-form run to the retired features", async () => {
      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
        retireTargets: ["cursor"],
        features: ["mcp"],
      });
      expect(config.getFeatures()).toEqual(["mcp"]);
      expect(config.getRetireFeatures()).toEqual(["mcp"]);
    });

    it("keeps the configured features when a configured array-form target retires one", async () => {
      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
        retireTargets: ["claudecode"],
        features: ["mcp"],
      });
      expect(config.getFeatures()).toEqual(["rules"]);
      expect(config.getConfigFileFeatures("claudecode")).toEqual(["rules"]);
      expect(config.getRetireFeatures()).toEqual(["mcp"]);
    });

    it("retires a feature an object-form target no longer has", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ outputRoots: ["./"], targets: { claudecode: ["rules"] } }),
      );
      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
        retireTargets: ["claudecode"],
        features: ["mcp"],
      });
      expect(config.getRetireTargets()).toEqual(["claudecode"]);
      expect(config.getFeatures("claudecode")).toEqual(["rules"]);
    });

    it("is not a config-file option", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ outputRoots: ["./"], targets: ["claudecode"], retireTargets: ["cursor"] }),
      );
      const config = await ConfigResolver.resolve({ configPath: join(testDir, "rulesync.jsonc") });
      expect(config.getRetireTargets()).toEqual([]);
    });
  });

  describe("config file targets (getConfigFileTargets)", () => {
    it("expands wildcard targets ['*'] to the full non-legacy target list", async () => {
      // Regression for #1981 / #1894: a `targets: ["*"]` config must not collapse
      // to an empty config-file target list, otherwise root-file ownership in
      // `generate --check` is computed against no targets and the bug reproduces.
      const configContent = JSON.stringify({ outputRoots: ["./"], targets: ["*"] });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      const configFileTargets = config.getConfigFileTargets();
      expect(configFileTargets.length).toBeGreaterThan(1);
      expect(configFileTargets).toContain("claudecode");
      expect(configFileTargets).toContain("codexcli");
      // Legacy targets are excluded from wildcard expansion (must be explicit).
      expect(configFileTargets).not.toContain("claudecode-legacy");
    });

    it("preserves packaging targets explicitly listed with wildcard", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["*", "claudecode-plugin"],
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getConfigFileTargets()).toContain("claudecode-plugin");
    });

    it("keeps the full config-file target list even when CLI -t selects one target", async () => {
      const configContent = JSON.stringify({ outputRoots: ["./"], targets: ["*"] });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
        targets: ["codexcli"],
      });

      // CLI -t narrows the generated targets, but config-file ownership must
      // still see every target the config lists.
      expect(config.getTargets()).toEqual(["codexcli"]);
      expect(config.getConfigFileTargets().length).toBeGreaterThan(1);
      expect(config.getConfigFileTargets()).toContain("claudecode");
    });
  });

  describe("config file features (getConfigFileFeatures)", () => {
    it("keeps per-target features from object-form targets when CLI -t replaces them", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        targets: { codexcli: ["rules"], opencode: ["mcp"] },
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
        targets: ["codexcli"],
        features: ["rules"],
      });

      expect(config.getConfigFileFeatures("codexcli")).toEqual(["rules"]);
      expect(config.getConfigFileFeatures("opencode")).toEqual(["mcp"]);
      expect(config.getConfigFileFeatures("claudecode")).toEqual([]);
    });

    it("applies CLI -f to every array-form config file target, as a run without -t would", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["codexcli", "opencode"],
        features: ["mcp"],
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
        targets: ["codexcli"],
        features: ["rules"],
      });

      expect(config.getFeatures("codexcli")).toEqual(["rules"]);
      expect(config.getConfigFileFeatures("opencode")).toEqual(["rules"]);
    });

    it("uses the config file's array-form features when CLI -f is absent", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["codexcli", "opencode"],
        features: ["mcp"],
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
        targets: ["codexcli"],
      });

      expect(config.getConfigFileFeatures("opencode")).toEqual(["mcp"]);
    });

    it("expands a wildcard feature list from the config file", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["codexcli", "opencode"],
        features: ["*"],
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getConfigFileFeatures("opencode")).toContain("rules");
      expect(config.getConfigFileFeatures("opencode")).toContain("mcp");
    });
  });

  describe("base directory resolution", () => {
    it("should load configured outputRoots from file", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./src", "./packages"],
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      // outputRoots are now resolved to absolute paths
      expect(config.getOutputRoots()).toContain(resolve("./src"));
      expect(config.getOutputRoots()).toContain(resolve("./packages"));
    });

    it("should handle multiple outputRoots", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./app1", "./app2", "./app3"],
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      // outputRoots are now resolved to absolute paths
      expect(config.getOutputRoots()).toHaveLength(3);
      expect(config.getOutputRoots()).toContain(resolve("./app1"));
      expect(config.getOutputRoots()).toContain(resolve("./app2"));
      expect(config.getOutputRoots()).toContain(resolve("./app3"));
    });

    it("should resolve outputRoots configured per target", async () => {
      const configContent = JSON.stringify({
        targets: ["copilot", "claudecode"],
        outputRoots: {
          copilot: "./build/copilot",
          claudecode: ["./build/claudecode", "./build/claude-extra"],
        },
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getOutputRoots("copilot")).toEqual([resolve("./build/copilot")]);
      expect(config.getOutputRoots("claudecode")).toEqual([
        resolve("./build/claudecode"),
        resolve("./build/claude-extra"),
      ]);
      expect(config.getOutputRoots()).toEqual([
        resolve("./build/copilot"),
        resolve("./build/claudecode"),
        resolve("./build/claude-extra"),
      ]);
    });
  });

  describe("flattenedCommandNaming", () => {
    it("should load flattenedCommandNaming from config file", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["cursor"],
        flattenedCommandNaming: "path",
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getFlattenedCommandNaming()).toBe("path");
    });

    it("should default flattenedCommandNaming to basename when not specified", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["cursor"],
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getFlattenedCommandNaming()).toBe("basename");
    });

    it("should allow rulesync.local.jsonc to override flattenedCommandNaming", async () => {
      const baseConfigContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["cursor"],
        flattenedCommandNaming: "basename",
      });
      const localConfigContent = JSON.stringify({
        flattenedCommandNaming: "path",
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), baseConfigContent);
      await writeFileContent(join(testDir, "rulesync.local.jsonc"), localConfigContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getFlattenedCommandNaming()).toBe("path");
    });

    it("should allow rulesync.local.jsonc to route entries to gitexclude", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ outputRoots: ["./"], targets: ["claudecode"] }),
      );
      await writeFileContent(
        join(testDir, "rulesync.local.jsonc"),
        JSON.stringify({ gitignoreDestination: "gitexclude" }),
      );

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getRootGitignoreDestination()).toBe("gitexclude");
      expect(config.getGitignoreDestination("claudecode", "rules")).toBe("gitexclude");
    });

    it("should reject an invalid flattenedCommandNaming value", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["cursor"],
        flattenedCommandNaming: "foo",
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
        }),
      ).rejects.toThrow(/flattenedCommandNaming/);
    });
  });

  describe("language", () => {
    it("should load language from config file", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["cursor"],
        language: "ja",
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getLanguage()).toBe("ja");
    });

    it("should leave language unset when not specified", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["cursor"],
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getLanguage()).toBeUndefined();
    });

    it("should allow rulesync.local.jsonc to override language", async () => {
      const baseConfigContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["cursor"],
        language: "en",
      });
      const localConfigContent = JSON.stringify({
        language: "pt-BR",
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), baseConfigContent);
      await writeFileContent(join(testDir, "rulesync.local.jsonc"), localConfigContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getLanguage()).toBe("pt-BR");
    });

    it("should keep the base language when rulesync.local.jsonc does not set one", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ outputRoots: ["./"], targets: ["cursor"], language: "zh-CN" }),
      );
      await writeFileContent(
        join(testDir, "rulesync.local.jsonc"),
        JSON.stringify({ verbose: true }),
      );

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getLanguage()).toBe("zh-CN");
    });

    it("should reject an unsupported language value", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["cursor"],
        language: "klingon",
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
        }),
      ).rejects.toThrow(/language/);
    });
  });

  describe("preserveUnmanagedRuleContent", () => {
    it("defaults to false and reads the value from rulesync.jsonc", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["agentsmd"] }),
      );
      const defaults = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });
      expect(defaults.getPreserveUnmanagedRuleContent()).toBe(false);

      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["agentsmd"], preserveUnmanagedRuleContent: true }),
      );
      const enabled = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });
      expect(enabled.getPreserveUnmanagedRuleContent()).toBe(true);
    });
  });

  describe("local configuration (rulesync.local.jsonc)", () => {
    it("should read deriveSubprojectPathFromGlobs from rulesync.jsonc and let rulesync.local.jsonc override it", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["agentsmd"], deriveSubprojectPathFromGlobs: true }),
      );

      const fromFile = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });
      expect(fromFile.getDeriveSubprojectPathFromGlobs()).toBe(true);

      await writeFileContent(
        join(testDir, "rulesync.local.jsonc"),
        JSON.stringify({ deriveSubprojectPathFromGlobs: false }),
      );

      const overridden = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });
      expect(overridden.getDeriveSubprojectPathFromGlobs()).toBe(false);
    });

    it("should read preserveUnownedSkills from rulesync.jsonc and default it to false", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["claudecode"] }),
      );
      const byDefault = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });
      expect(byDefault.getPreserveUnownedSkills()).toBe(false);

      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["claudecode"], preserveUnownedSkills: true }),
      );
      const fromFile = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });
      expect(fromFile.getPreserveUnownedSkills()).toBe(true);
      expect(fromFile.getPreservedSkillNames()).toEqual([]);
      expect(byDefault.getPreservedSkillNames()).toEqual([]);
    });

    it("should read a list of preserved skill names without turning on preserve-all", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({
          targets: ["claudecode"],
          preserveUnownedSkills: ["lark-doc", "lark-wiki", "lark-doc"],
        }),
      );
      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getPreserveUnownedSkills()).toBe(false);
      expect(config.getPreservedSkillNames()).toEqual(["lark-doc", "lark-wiki"]);
    });

    it("should treat an empty list of preserved skill names like false", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["claudecode"], preserveUnownedSkills: [] }),
      );
      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getPreserveUnownedSkills()).toBe(false);
      expect(config.getPreservedSkillNames()).toEqual([]);
    });

    it.each([
      ["a path", "../lark-doc"],
      ["a nested path", "team/lark-doc"],
      ["a Windows path", "team\\lark-doc"],
      ["the parent directory", ".."],
      ["the current directory", "."],
      ["an empty name", ""],
      ["a control character", "lark\ndoc"],
      ["a glob star", "lark-*"],
      ["a glob question mark", "lark-do?"],
      ["a glob character class", "lark-[dw]oc"],
      ["a glob brace", "lark-{doc,wiki}"],
      ["leading whitespace", " lark-doc"],
      ["trailing whitespace", "lark-doc "],
    ])("should reject %s as a preserved skill name", async (_label, name) => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["claudecode"], preserveUnownedSkills: [name] }),
      );

      await expect(
        ConfigResolver.resolve({ configPath: join(testDir, "rulesync.jsonc") }),
      ).rejects.toThrow(/preserveUnownedSkills\[0\]: (?!.*array of skill names)/);
    });

    it("should name the accepted forms when preserveUnownedSkills has the wrong type", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["claudecode"], preserveUnownedSkills: "lark-doc" }),
      );

      await expect(
        ConfigResolver.resolve({ configPath: join(testDir, "rulesync.jsonc") }),
      ).rejects.toThrow("preserveUnownedSkills must be true, false, or an array of skill names");
    });

    it("should read preserveUnownedMcpServers from rulesync.jsonc and default it to false", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["codexcli"] }),
      );
      const byDefault = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });
      expect(byDefault.getPreserveUnownedMcpServers()).toBe(false);

      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["codexcli"], preserveUnownedMcpServers: true }),
      );
      const fromFile = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });
      expect(fromFile.getPreserveUnownedMcpServers()).toBe(true);
    });

    it("should use rulesync.local.jsonc to override rulesync.jsonc", async () => {
      const baseConfigContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["cursor"],
        verbose: false,
      });
      const localConfigContent = JSON.stringify({
        targets: ["claudecode"],
        verbose: true,
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), baseConfigContent);
      await writeFileContent(join(testDir, "rulesync.local.jsonc"), localConfigContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getTargets()).toEqual(["claudecode"]);
      expect(config.getVerbose()).toBe(true);
    });

    it("should preserve rulesync.jsonc values not overridden by rulesync.local.jsonc", async () => {
      const baseConfigContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["cursor"],
        features: ["rules", "mcp"],
        verbose: false,
        delete: true,
      });
      const localConfigContent = JSON.stringify({
        verbose: true,
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), baseConfigContent);
      await writeFileContent(join(testDir, "rulesync.local.jsonc"), localConfigContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getTargets()).toEqual(["cursor"]);
      expect(config.getFeatures()).toEqual(["rules", "mcp"]);
      expect(config.getVerbose()).toBe(true);
      expect(config.getDelete()).toBe(true);
    });

    it("should allow CLI options to override rulesync.local.jsonc", async () => {
      const baseConfigContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["cursor"],
      });
      const localConfigContent = JSON.stringify({
        targets: ["claudecode"],
        verbose: true,
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), baseConfigContent);
      await writeFileContent(join(testDir, "rulesync.local.jsonc"), localConfigContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
        targets: ["copilot"],
        verbose: false,
      });

      expect(config.getTargets()).toEqual(["copilot"]);
      expect(config.getVerbose()).toBe(false);
    });

    it("should work without rulesync.local.jsonc", async () => {
      const baseConfigContent = JSON.stringify({
        outputRoots: ["./"],
        targets: ["cursor"],
        verbose: true,
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), baseConfigContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getTargets()).toEqual(["cursor"]);
      expect(config.getVerbose()).toBe(true);
    });

    it("should work with only rulesync.local.jsonc (no base config)", async () => {
      const localConfigContent = JSON.stringify({
        targets: ["claudecode"],
        verbose: true,
      });
      await writeFileContent(join(testDir, "rulesync.local.jsonc"), localConfigContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getTargets()).toEqual(["claudecode"]);
      expect(config.getVerbose()).toBe(true);
    });

    it("should load rulesync.local.jsonc from the same directory as the base config", async () => {
      const subDir = join(testDir, "subdir");
      await writeFileContent(
        join(subDir, "rulesync.jsonc"),
        JSON.stringify({ outputRoots: ["./"] }),
      );
      await writeFileContent(
        join(subDir, "rulesync.local.jsonc"),
        JSON.stringify({ targets: ["cline"] }),
      );

      const config = await ConfigResolver.resolve({
        configPath: join(subDir, "rulesync.jsonc"),
      });

      expect(config.getTargets()).toEqual(["cline"]);
    });
  });

  describe("malformed config files", () => {
    it.each([
      ["a missing comma", '{"targets": ["cursor"] "features": ["rules"]}'],
      ["unquoted keys", '{targets: ["cursor"], features: ["rules"]}'],
      ["trailing garbage", '{"targets": ["cursor"], "features": ["rules"]} xyz'],
      ["a truncated document", '{"targets": ["cursor"], "features": '],
    ])("should reject rulesync.jsonc with %s and name the file", async (_label, content) => {
      const configPath = join(testDir, "rulesync.jsonc");
      await writeFileContent(configPath, content);

      await expect(ConfigResolver.resolve({ configPath })).rejects.toThrow(
        `Failed to parse ${JSON.stringify(configPath)}: Failed to parse JSONC content:`,
      );
    });

    it("should reject a malformed rulesync.local.jsonc and name the local file", async () => {
      const configPath = join(testDir, "rulesync.jsonc");
      const localConfigPath = join(testDir, "rulesync.local.jsonc");
      await writeFileContent(configPath, JSON.stringify({ targets: ["cursor"] }));
      await writeFileContent(localConfigPath, '{targets: ["copilot"]}');

      await expect(ConfigResolver.resolve({ configPath })).rejects.toThrow(
        `Failed to parse ${JSON.stringify(localConfigPath)}`,
      );
    });

    it("should reject __proto__ instead of reading values through the prototype", async () => {
      const configPath = join(testDir, "rulesync.jsonc");
      await writeFileContent(
        configPath,
        '{"__proto__": {"targets": ["copilot"], "delete": true}, "features": ["rules"]}',
      );

      await expect(ConfigResolver.resolve({ configPath })).rejects.toThrow(
        `${JSON.stringify(configPath)} uses "__proto__" as a key`,
      );
    });

    it("should still accept comments and trailing commas", async () => {
      const configPath = join(testDir, "rulesync.jsonc");
      await writeFileContent(
        configPath,
        `{
  // Generate Cursor rules only
  "targets": ["cursor",],
  /* block comment */
  "features": ["rules"],
}
`,
      );

      const config = await ConfigResolver.resolve({ configPath });

      expect(config.getTargets()).toEqual(["cursor"]);
      expect(config.getFeatures()).toEqual(["rules"]);
    });
  });

  describe("configPath security", () => {
    it("should accept configPath within current directory", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getOutputRoots()).toHaveLength(1);
    });

    it("should reject configPath with path traversal attempting to escape current directory", async () => {
      await expect(
        ConfigResolver.resolve({
          configPath: "../../etc/passwd",
        }),
      ).rejects.toThrow("Path traversal detected");
    });

    it("should reject absolute paths outside current directory", async () => {
      await expect(
        ConfigResolver.resolve({
          configPath: "/etc/passwd",
        }),
      ).rejects.toThrow("Path traversal detected");
    });

    it("should reject paths attempting to access parent directories", async () => {
      await expect(
        ConfigResolver.resolve({
          configPath: "../../../sensitive-file.txt",
        }),
      ).rejects.toThrow("Path traversal detected");
    });
  });

  describe("defaults are not named requests", () => {
    it("should not take the default features or targets for a choice of the user", async () => {
      const configPath = "rulesync.jsonc";
      await writeFileContent(
        join(testDir, configPath),
        JSON.stringify({ targets: { claudecode: ["rules"] } }),
      );

      const overlaid = await ConfigResolver.resolve({ configPath, targets: ["cursor"] });
      const chosen = await ConfigResolver.resolve({
        configPath,
        targets: ["cursor"],
        features: ["rules"],
      });
      const objectForm = await ConfigResolver.resolve({ configPath });
      const nothingSet = await ConfigResolver.resolve({ configPath: "missing.jsonc" });

      const request = { target: "cursor", feature: "rules" } as const;
      expect(overlaid.getFeatures()).toEqual(["rules"]);
      expect(overlaid.isNamedRequest(request)).toBe(false);
      expect(chosen.isNamedRequest(request)).toBe(true);
      expect(objectForm.isNamedRequest({ target: "claudecode", feature: "rules" })).toBe(true);
      expect(nothingSet.getTargets()).toEqual(["agentsmd"]);
      expect(nothingSet.isNamedTarget("agentsmd")).toBe(false);
    });
  });

  describe("object-form targets end-to-end", () => {
    it("should load object-form targets from rulesync.jsonc without reintroducing default features", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        targets: {
          claudecode: { rules: true, ignore: { fileMode: "local" } },
          cursor: ["rules", "mcp"],
        },
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getTargets()).toEqual(["claudecode", "cursor"]);
      expect(config.getFeatures("claudecode")).toEqual(["rules", "ignore"]);
      expect(config.getFeatures("cursor")).toEqual(["rules", "mcp"]);
      expect(config.getFeatureOptions("claudecode", "ignore")).toEqual({ fileMode: "local" });
    });

    it("should reject merged config when base has array-form features and local has object-form targets", async () => {
      const baseConfigContent = JSON.stringify({
        outputRoots: ["./"],
        features: ["rules"],
      });
      const localConfigContent = JSON.stringify({
        targets: { claudecode: ["rules"] },
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), baseConfigContent);
      await writeFileContent(join(testDir, "rulesync.local.jsonc"), localConfigContent);

      await expect(
        ConfigResolver.resolve({ configPath: join(testDir, "rulesync.jsonc") }),
      ).rejects.toThrow(/detected after merging .* with .* the two files combined/);
    });

    it("should reject object-form targets combined with features from a config file", async () => {
      const configContent = JSON.stringify({
        outputRoots: ["./"],
        targets: { claudecode: ["rules"] },
        features: ["rules"],
      });
      await writeFileContent(join(testDir, "rulesync.jsonc"), configContent);

      await expect(
        ConfigResolver.resolve({ configPath: join(testDir, "rulesync.jsonc") }),
      ).rejects.toThrow(/when 'targets' is in object form, 'features' must be omitted/);
    });
  });

  describe("inputRoot — configPath resolution", () => {
    it("should resolve a relative configPath against inputRoot, not cwd", async () => {
      const inputRoot = join(testDir, "central-rules");
      await writeFileContent(
        join(inputRoot, "rulesync.jsonc"),
        JSON.stringify({ targets: ["claudecode"], verbose: true }),
      );
      // A differently-configured file in cwd that must NOT be picked up.
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["cursor"], verbose: false }),
      );

      const config = await ConfigResolver.resolve({
        configPath: "rulesync.jsonc",
        inputRoot,
      });

      expect(config.getTargets()).toEqual(["claudecode"]);
      expect(config.getVerbose()).toBe(true);
    });

    it("should resolve the default configPath against inputRoot when no configPath is provided", async () => {
      const inputRoot = join(testDir, "central-rules");
      await writeFileContent(
        join(inputRoot, "rulesync.jsonc"),
        JSON.stringify({ targets: ["claudecode"] }),
      );
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["cursor"] }),
      );

      const config = await ConfigResolver.resolve({ inputRoot });

      expect(config.getTargets()).toEqual(["claudecode"]);
    });

    it("should load rulesync.local.jsonc from inputRoot alongside the base config", async () => {
      const inputRoot = join(testDir, "central-rules");
      await writeFileContent(
        join(inputRoot, "rulesync.jsonc"),
        JSON.stringify({ targets: ["cursor"], verbose: false }),
      );
      await writeFileContent(
        join(inputRoot, "rulesync.local.jsonc"),
        JSON.stringify({ targets: ["claudecode"], verbose: true }),
      );

      const config = await ConfigResolver.resolve({
        configPath: "rulesync.jsonc",
        inputRoot,
      });

      expect(config.getTargets()).toEqual(["claudecode"]);
      expect(config.getVerbose()).toBe(true);
    });

    it("should reject a relative configPath that escapes inputRoot", async () => {
      const inputRoot = join(testDir, "central-rules");
      // Ensure parent contains a tempting target.
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["cursor"] }),
      );

      await expect(
        ConfigResolver.resolve({
          configPath: "../rulesync.jsonc",
          inputRoot,
        }),
      ).rejects.toThrow("Path traversal detected");
    });
  });

  describe("inputRoot — global precedence", () => {
    it("should force global to false when inputRoot is set and config file has global: true", async () => {
      const inputRoot = join(testDir, "central-rules");
      await writeFileContent(
        join(inputRoot, "rulesync.jsonc"),
        JSON.stringify({ outputRoots: ["./"], global: true }),
      );

      const config = await ConfigResolver.resolve({
        configPath: "rulesync.jsonc",
        inputRoot,
      });

      expect(config.getGlobal()).toBe(false);
    });

    it("should warn when dropping config-file global: true because inputRoot overrides it", async () => {
      const inputRoot = join(testDir, "central-rules");
      await writeFileContent(
        join(inputRoot, "rulesync.jsonc"),
        JSON.stringify({ outputRoots: ["./"], global: true }),
      );
      const logger = { warn: vi.fn(), configure: vi.fn() } as unknown as Logger;

      await ConfigResolver.resolve(
        {
          configPath: "rulesync.jsonc",
          inputRoot,
        },
        { logger },
      );

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring "global: true"'));
    });

    it("should fall back to the shared fallbackLogger when no logger is supplied", async () => {
      const inputRoot = join(testDir, "central-rules");
      await writeFileContent(
        join(inputRoot, "rulesync.jsonc"),
        JSON.stringify({ outputRoots: ["./"], global: true }),
      );
      const fallbackWarnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});

      try {
        await ConfigResolver.resolve({
          configPath: "rulesync.jsonc",
          inputRoot,
        });

        expect(fallbackWarnSpy).toHaveBeenCalledWith(
          expect.stringContaining('Ignoring "global: true"'),
        );
      } finally {
        fallbackWarnSpy.mockRestore();
      }
    });

    it("should warn when only the config file (not CLI) supplies inputRoot and global: true", async () => {
      // The warning must fire symmetrically whether inputRoot is set via
      // CLI flag or via the config file — otherwise users moving from
      // --input-root to a config-file-driven setup would silently lose
      // their global-scope output.
      const configuredRoot = join(testDir, "from-config");
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ inputRoot: configuredRoot, global: true }),
      );
      const logger = { warn: vi.fn(), configure: vi.fn() } as unknown as Logger;

      const config = await ConfigResolver.resolve(
        {
          configPath: join(testDir, "rulesync.jsonc"),
        },
        { logger },
      );

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring "global: true"'));
      expect(config.getGlobal()).toBe(false);
    });

    it("should not warn when CLI --global is explicitly passed alongside inputRoot", async () => {
      const inputRoot = join(testDir, "central-rules");
      await writeFileContent(
        join(inputRoot, "rulesync.jsonc"),
        JSON.stringify({ outputRoots: ["./"], global: true }),
      );
      const logger = { warn: vi.fn(), configure: vi.fn() } as unknown as Logger;

      await ConfigResolver.resolve(
        {
          configPath: "rulesync.jsonc",
          inputRoot,
          global: true,
        },
        { logger },
      );

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should honor config file global: true when inputRoot is omitted", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ outputRoots: ["./"], global: true }),
      );

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getGlobal()).toBe(true);
    });

    it("should allow CLI --global true to re-enable global even when inputRoot is set", async () => {
      const inputRoot = join(testDir, "central-rules");
      await writeFileContent(
        join(inputRoot, "rulesync.jsonc"),
        JSON.stringify({ outputRoots: ["./"], global: true }),
      );

      const config = await ConfigResolver.resolve({
        configPath: "rulesync.jsonc",
        inputRoot,
        global: true,
      });

      expect(config.getGlobal()).toBe(true);
    });

    it("should let explicit CLI --global false win over config file global: true with inputRoot set", async () => {
      const inputRoot = join(testDir, "central-rules");
      await writeFileContent(
        join(inputRoot, "rulesync.jsonc"),
        JSON.stringify({ outputRoots: ["./"], global: true }),
      );

      const config = await ConfigResolver.resolve({
        configPath: "rulesync.jsonc",
        inputRoot,
        global: false,
      });

      expect(config.getGlobal()).toBe(false);
    });

    it("should keep global false by default when inputRoot is set and config file does not set global", async () => {
      const inputRoot = join(testDir, "central-rules");
      await writeFileContent(
        join(inputRoot, "rulesync.jsonc"),
        JSON.stringify({ outputRoots: ["./"] }),
      );

      const config = await ConfigResolver.resolve({
        configPath: "rulesync.jsonc",
        inputRoot,
      });

      expect(config.getGlobal()).toBe(false);
    });
  });

  describe("inputRoot — config-file sourcing", () => {
    it("should honor inputRoot set in rulesync.jsonc and expand it to `[join(inputRoot, '.rulesync')]`", async () => {
      const configuredRoot = join(testDir, "from-config");
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ inputRoot: configuredRoot }),
      );

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      // Singular `inputRoot` is a deprecated alias for the parent of the
      // default `.rulesync/` source tree and expands accordingly.
      expect(config.getInputRoots()).toEqual([join(configuredRoot, ".rulesync")]);
    });

    it("should let rulesync.local.jsonc override inputRoot from rulesync.jsonc", async () => {
      const baseRoot = join(testDir, "from-base");
      const localRoot = join(testDir, "from-local");
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ inputRoot: baseRoot }),
      );
      await writeFileContent(
        join(testDir, "rulesync.local.jsonc"),
        JSON.stringify({ inputRoot: localRoot }),
      );

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getInputRoots()).toEqual([join(localRoot, ".rulesync")]);
    });

    it("should accept an inputRoots array in rulesync.jsonc and normalize entries to absolute paths", async () => {
      const rootA = join(testDir, "root-a");
      const rootB = join(testDir, "root-b");
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ inputRoots: [rootA, rootB] }),
      );

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getInputRoots()).toEqual([rootA, rootB]);
    });

    it("should reject a single file that declares both inputRoot and inputRoots", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ inputRoot: "./a", inputRoots: ["./a", "./b"] }),
      );

      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
        }),
      ).rejects.toThrow(/'inputRoot' and 'inputRoots' cannot be combined/);
    });

    it("should let inputRoots in rulesync.local.jsonc win over inputRoot in rulesync.jsonc", async () => {
      const baseRoot = join(testDir, "base");
      const localA = join(testDir, "local-a");
      const localB = join(testDir, "local-b");
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ inputRoot: baseRoot }),
      );
      await writeFileContent(
        join(testDir, "rulesync.local.jsonc"),
        JSON.stringify({ inputRoots: [localA, localB] }),
      );

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getInputRoots()).toEqual([localA, localB]);
    });

    it("should let CLI inputRoots override any file-configured input roots", async () => {
      const cliA = join(testDir, "cli-a");
      const cliB = join(testDir, "cli-b");
      const configuredRoot = join(testDir, "from-config");
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ inputRoot: configuredRoot, targets: ["cursor"] }),
      );

      const config = await ConfigResolver.resolve({
        configPath: "rulesync.jsonc",
        inputRoots: [cliA, cliB],
      });

      expect(config.getInputRoots()).toEqual([cliA, cliB]);
      expect(config.getTargets()).toEqual(["cursor"]);
    });

    it("should ignore a config file beside the first CLI input root", async () => {
      const cliA = join(testDir, "cli-a");
      const cliB = join(testDir, "cli-b");
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["cursor"] }),
      );
      await writeFileContent(
        join(cliA, "rulesync.jsonc"),
        JSON.stringify({ targets: ["claudecode"] }),
      );

      const config = await ConfigResolver.resolve({
        configPath: "rulesync.jsonc",
        inputRoots: [cliA, cliB],
      });

      expect(config.getTargets()).toEqual(["cursor"]);
      expect(config.getInputRoots()).toEqual([cliA, cliB]);
    });

    it("should reject a CLI invocation that combines --input-root and --input-roots", async () => {
      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
          inputRoot: "./a",
          inputRoots: ["./a", "./b"],
        }),
      ).rejects.toThrow(/'inputRoot' and 'inputRoots' cannot be combined/);
    });

    it("should reject an empty programmatic inputRoots override", async () => {
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ inputRoots: ["/"] }),
      );

      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
          inputRoots: [],
        }),
      ).rejects.toThrow(/'inputRoots' must be non-empty/);
    });

    it("should dedupe duplicate entries after normalization", async () => {
      const rootA = join(testDir, "root-a");
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ inputRoots: [rootA, rootA] }),
      );

      const config = await ConfigResolver.resolve({
        configPath: join(testDir, "rulesync.jsonc"),
      });

      expect(config.getInputRoots()).toEqual([rootA]);
    });

    it("should reject a config-file inputRoot that fails validateOutputRoot", async () => {
      // This test specifically pins the symmetric `validateOutputRoot` block that
      // runs on `configByFile.inputRoot` (config-resolver.ts ~line 181). The
      // `configOutputRoot` pre-check is unaffected here because cwd is inside the
      // test temp dir and CLI `inputRoot` is unset; only the config-file
      // inputRoot triggers validation. Picking the filesystem root forces the
      // dedicated "filesystem root" error message — distinct from the
      // "Path traversal" / "normalized absolute path" messages that would
      // come from the pre-check, so removing the symmetric block would no
      // longer satisfy this assertion.
      await writeFileContent(join(testDir, "rulesync.jsonc"), JSON.stringify({ inputRoot: "/" }));

      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
        }),
      ).rejects.toThrow(/outputRoot must not be the filesystem root/);
    });
  });

  describe("relative FREEHAND_HOME", () => {
    const originalFreehandHome = process.env.FREEHAND_HOME;

    afterEach(() => {
      if (originalFreehandHome === undefined) delete process.env.FREEHAND_HOME;
      else process.env.FREEHAND_HOME = originalFreehandHome;
    });

    it("warns on a global freehand run only", async () => {
      const run = async (options: { targets: ToolTargets; global: boolean }) => {
        const logger = createMockLogger();
        await ConfigResolver.resolve(
          { configPath: join(testDir, "rulesync.jsonc"), ...options },
          { logger },
        );
        return logger.warn.mock.calls.filter(([message]) =>
          String(message).includes('FREEHAND_HOME "fh-home" is a relative path'),
        );
      };

      process.env.FREEHAND_HOME = "fh-home";
      expect(await run({ targets: ["freehand"], global: true })).toHaveLength(1);
      expect(await run({ targets: ["freehand"], global: false })).toHaveLength(0);
      expect(await run({ targets: ["kiro-ide"], global: true })).toHaveLength(0);

      process.env.FREEHAND_HOME = join(resolve(testDir), "fh-home");
      expect(await run({ targets: ["freehand"], global: true })).toHaveLength(0);
    });
  });

  describe("KIRO_HOME overlapping an input root", () => {
    const originalKiroHome = process.env.KIRO_HOME;

    afterEach(() => {
      if (originalKiroHome === undefined) delete process.env.KIRO_HOME;
      else process.env.KIRO_HOME = originalKiroHome;
    });

    it("refuses a global kiro-cli run whose KIRO_HOME is the rulesync source directory", async () => {
      process.env.KIRO_HOME = join(resolve(testDir), ".rulesync");

      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
          targets: ["kiro-cli"],
          global: true,
        }),
      ).rejects.toThrow("KIRO_HOME");
    });

    it("names the configuration file when only its targets include kiro-cli", async () => {
      process.env.KIRO_HOME = join(resolve(testDir), ".rulesync");
      await writeFileContent(
        join(testDir, "rulesync.jsonc"),
        JSON.stringify({ targets: ["kiro-cli", "claudecode"] }),
      );

      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
          targets: ["claudecode"],
          global: true,
        }),
      ).rejects.toThrow(/configuration files \(.*rulesync\.jsonc" \/ ".*rulesync\.local\.jsonc"\)/);
      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
          targets: ["kiro-cli"],
          global: true,
        }),
      ).rejects.toThrow(/^(?![\s\S]*configuration file)[\s\S]*KIRO_HOME/);
    });

    it("leaves project runs, other targets and a KIRO_HOME beside the sources alone", async () => {
      process.env.KIRO_HOME = join(resolve(testDir), ".rulesync");
      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
          targets: ["kiro-cli"],
        }),
      ).resolves.toBeDefined();
      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
          targets: ["kiro-ide"],
          global: true,
        }),
      ).resolves.toBeDefined();

      process.env.KIRO_HOME = join(resolve(testDir), "kiro-work");
      await expect(
        ConfigResolver.resolve({
          configPath: join(testDir, "rulesync.jsonc"),
          targets: ["kiro-cli"],
          global: true,
        }),
      ).resolves.toBeDefined();
    });
  });
});

describe("resolveEffectiveInputRoots", () => {
  // These tests spy on `process.cwd()`, and this block sits outside the
  // `config-resolver` describe that owns the file's restoring `afterEach`.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves relative entries against the passed-in cwd, not process.cwd()", () => {
    const cwd = resolve(join("/", "callers", "project"));
    vi.spyOn(process, "cwd").mockReturnValue(resolve(join("/", "somewhere", "else")));

    const resolved = resolveEffectiveInputRoots({
      cliInputRoot: undefined,
      cliInputRoots: ["./.rulesync", "./.rulesync.local"],
      configByFile: {},
      cwd,
      logger: undefined,
    });

    expect(resolved.inputRoots).toEqual([join(cwd, ".rulesync"), join(cwd, ".rulesync.local")]);
    expect(resolved.field).toBe("inputRoots");
  });

  it("resolves a relative singular inputRoot against the passed-in cwd as well", () => {
    const cwd = resolve(join("/", "callers", "project"));
    vi.spyOn(process, "cwd").mockReturnValue(resolve(join("/", "somewhere", "else")));

    const resolved = resolveEffectiveInputRoots({
      cliInputRoot: "../shared",
      cliInputRoots: undefined,
      configByFile: {},
      cwd,
      logger: undefined,
    });

    expect(resolved.inputRoots).toEqual([resolve(cwd, join("..", "shared", ".rulesync"))]);
    expect(resolved.field).toBe("inputRoot");
  });
});
