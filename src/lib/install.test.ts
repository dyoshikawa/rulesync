import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ConfigResolver } from "../config/config-resolver.js";
import type { SourceEntry } from "../config/config.js";
import { Config } from "../config/config.js";
import { createMockLogger, getLoggedText } from "../test-utils/mock-logger.js";
import { installApm } from "./apm/apm-install.js";
import { apmManifestExists } from "./apm/apm-manifest.js";
import { installGh } from "./gh/gh-install.js";
import { installCommand } from "./install.js";
import { checkOutdatedSources } from "./sources-outdated.js";
import { resolveAndFetchSources } from "./sources.js";

// Mock dependencies
vi.mock("../config/config-resolver.js");
vi.mock("./sources.js");
vi.mock("./sources-outdated.js");
vi.mock("./apm/apm-install.js");
vi.mock("./apm/apm-manifest.js");
vi.mock("./gh/gh-install.js");

function createMockConfig(sources: SourceEntry[]): Config {
  return {
    getSources: () => sources,
  } as unknown as Config;
}

describe("installCommand", () => {
  let mockLogger: ReturnType<typeof createMockLogger>;

  beforeEach(() => {
    mockLogger = createMockLogger();
    vi.mocked(apmManifestExists).mockResolvedValue(false);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("rulesync mode (default)", () => {
    it("should install skills and log success", async () => {
      const sources: SourceEntry[] = [{ source: "owner/repo" }];
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(createMockConfig(sources));
      vi.mocked(resolveAndFetchSources).mockResolvedValue({
        fetchedSkillCount: 3,

        fetchedRuleCount: 0,

        fetchedCommandCount: 0,

        fetchedSubagentCount: 0,
        sourcesProcessed: 1,
        failedSourceCount: 0,
      });

      await installCommand(mockLogger, {});

      expect(resolveAndFetchSources).toHaveBeenCalledWith(
        expect.objectContaining({
          sources,
          projectRoot: process.cwd(),
          options: {
            updateSources: undefined,
            frozen: undefined,
            token: undefined,
          },
        }),
      );
      expect(mockLogger.success).toHaveBeenCalledWith(
        "Installed 3 skill(s) and 0 rule(s) from 1 source(s).",
      );
    });

    it("should report all up to date when no skills fetched", async () => {
      const sources: SourceEntry[] = [{ source: "owner/repo" }];
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(createMockConfig(sources));
      vi.mocked(resolveAndFetchSources).mockResolvedValue({
        fetchedSkillCount: 0,

        fetchedRuleCount: 0,

        fetchedCommandCount: 0,

        fetchedSubagentCount: 0,
        sourcesProcessed: 1,
        failedSourceCount: 0,
      });

      await installCommand(mockLogger, {});

      expect(mockLogger.success).toHaveBeenCalledWith(
        "All source artifacts up to date (1 source(s) checked).",
      );
    });

    it("should remove stale source artifacts when no sources are defined", async () => {
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(createMockConfig([]));
      vi.mocked(resolveAndFetchSources).mockResolvedValue({
        fetchedSkillCount: 0,
        fetchedRuleCount: 0,
        fetchedCommandCount: 0,
        fetchedSubagentCount: 0,
        sourcesProcessed: 0,
        failedSourceCount: 0,
      });

      await installCommand(mockLogger, {});

      expect(mockLogger.warn).toHaveBeenCalledWith(
        "No sources defined in configuration. Removing stale source artifacts.",
      );
      expect(resolveAndFetchSources).toHaveBeenCalledWith({
        sources: [],
        projectRoot: process.cwd(),
        options: {
          updateSources: undefined,
          frozen: undefined,
          token: undefined,
        },
        logger: mockLogger,
      });
    });

    it("should warn and suggest --mode apm when apm.yml is present but no sources", async () => {
      vi.mocked(apmManifestExists).mockResolvedValue(true);
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(createMockConfig([]));

      await installCommand(mockLogger, {});

      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining("apm.yml is present"));
      expect(resolveAndFetchSources).not.toHaveBeenCalled();
    });

    it("should error when both apm.yml and sources are defined", async () => {
      vi.mocked(apmManifestExists).mockResolvedValue(true);
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(
        createMockConfig([{ source: "owner/repo" }]),
      );

      await expect(installCommand(mockLogger, {})).rejects.toThrow(
        /Both apm.yml and rulesync.jsonc/,
      );
    });

    it("should throw when one or more rulesync sources fail", async () => {
      const sources: SourceEntry[] = [{ source: "owner/repo" }];
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(createMockConfig(sources));
      vi.mocked(resolveAndFetchSources).mockResolvedValue({
        fetchedSkillCount: 0,

        fetchedRuleCount: 0,

        fetchedCommandCount: 0,

        fetchedSubagentCount: 0,
        sourcesProcessed: 1,
        failedSourceCount: 1,
      });

      await expect(installCommand(mockLogger, {})).rejects.toThrow(
        /Failed to install 1 of 1 rulesync source/,
      );
      expect(mockLogger.success).not.toHaveBeenCalled();
    });
  });

  describe("option forwarding (rulesync mode)", () => {
    it("should pass --update option", async () => {
      const sources: SourceEntry[] = [{ source: "owner/repo" }];
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(createMockConfig(sources));
      vi.mocked(resolveAndFetchSources).mockResolvedValue({
        fetchedSkillCount: 0,

        fetchedRuleCount: 0,

        fetchedCommandCount: 0,

        fetchedSubagentCount: 0,
        sourcesProcessed: 1,
        failedSourceCount: 0,
      });

      await installCommand(mockLogger, { update: true });

      expect(resolveAndFetchSources).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({ updateSources: true }),
        }),
      );
    });

    it("should pass --frozen option", async () => {
      const sources: SourceEntry[] = [{ source: "owner/repo" }];
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(createMockConfig(sources));
      vi.mocked(resolveAndFetchSources).mockResolvedValue({
        fetchedSkillCount: 0,

        fetchedRuleCount: 0,

        fetchedCommandCount: 0,

        fetchedSubagentCount: 0,
        sourcesProcessed: 1,
        failedSourceCount: 0,
      });

      await installCommand(mockLogger, { frozen: true });

      expect(resolveAndFetchSources).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({ frozen: true }),
        }),
      );
    });

    it("should pass --token option", async () => {
      const sources: SourceEntry[] = [{ source: "owner/repo" }];
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(createMockConfig(sources));
      vi.mocked(resolveAndFetchSources).mockResolvedValue({
        fetchedSkillCount: 0,

        fetchedRuleCount: 0,

        fetchedCommandCount: 0,

        fetchedSubagentCount: 0,
        sourcesProcessed: 1,
        failedSourceCount: 0,
      });

      await installCommand(mockLogger, { token: "my-token" });

      expect(resolveAndFetchSources).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({ token: "my-token" }),
        }),
      );
    });
  });

  describe("--outdated", () => {
    const sources: SourceEntry[] = [{ source: "owner/repo" }, { source: "other/repo" }];

    beforeEach(() => {
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(createMockConfig(sources));
    });

    it("should succeed without installing when every source is up to date", async () => {
      vi.mocked(checkOutdatedSources).mockResolvedValue([
        {
          source: "owner/repo",
          transport: "github",
          status: "up-to-date",
          requestedRef: "main",
          lockedRef: "a".repeat(40),
          latestRef: "a".repeat(40),
        },
      ]);

      await installCommand(mockLogger, { outdated: true, token: "t" });

      expect(checkOutdatedSources).toHaveBeenCalledWith({
        sources,
        projectRoot: process.cwd(),
        token: "t",
        logger: mockLogger,
      });
      expect(resolveAndFetchSources).not.toHaveBeenCalled();
      expect(mockLogger.success).toHaveBeenCalledWith(
        "All 1 source(s) are up to date with the lockfile.",
      );
    });

    it("should exit with code 1 when a source is outdated or not locked", async () => {
      vi.mocked(checkOutdatedSources).mockResolvedValue([
        {
          source: "owner/repo",
          transport: "github",
          status: "outdated",
          requestedRef: "main",
          lockedRef: "a".repeat(40),
          latestRef: "b".repeat(40),
        },
        {
          source: "other/repo",
          transport: "github",
          status: "not-locked",
          requestedRef: "main",
          latestRef: "c".repeat(40),
        },
      ]);

      const error = await installCommand(mockLogger, { outdated: true }).catch((e: unknown) => e);

      expect(error).toMatchObject({
        exitCode: 1,
        message: expect.stringContaining("2 of 2 source(s)"),
        details: {
          sources: expect.arrayContaining([expect.objectContaining({ status: "outdated" })]),
        },
      });
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining("outdated"));
      expect(resolveAndFetchSources).not.toHaveBeenCalled();
    });

    it("should exit with code 2 when a source cannot be resolved", async () => {
      vi.mocked(checkOutdatedSources).mockResolvedValue([
        {
          source: "owner/repo",
          transport: "github",
          status: "outdated",
          requestedRef: "main",
          lockedRef: "a".repeat(40),
          latestRef: "b".repeat(40),
        },
        { source: "other/repo", transport: "github", status: "failed", error: "offline" },
      ]);

      const error = await installCommand(mockLogger, { outdated: true }).catch((e: unknown) => e);

      expect(error).toMatchObject({ exitCode: 2 });
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining("offline"));
    });

    it("should reject combining --outdated with --update or --frozen", async () => {
      await expect(installCommand(mockLogger, { outdated: true, update: true })).rejects.toThrow(
        /cannot be combined/,
      );
      await expect(installCommand(mockLogger, { outdated: true, frozen: true })).rejects.toThrow(
        /cannot be combined/,
      );
      expect(checkOutdatedSources).not.toHaveBeenCalled();
    });

    it("should reject --outdated outside rulesync mode", async () => {
      await expect(installCommand(mockLogger, { outdated: true, mode: "gh" })).rejects.toThrow(
        /only supported in rulesync mode/,
      );
    });
  });

  describe("apm mode", () => {
    it("errors when apm.yml is missing", async () => {
      vi.mocked(apmManifestExists).mockResolvedValue(false);

      await expect(installCommand(mockLogger, { mode: "apm" })).rejects.toThrow(
        /requires an apm.yml/,
      );
    });

    it("routes to installApm and reports success when files are deployed", async () => {
      vi.mocked(apmManifestExists).mockResolvedValue(true);
      vi.mocked(installApm).mockResolvedValue({
        dependenciesProcessed: 2,
        deployedFileCount: 5,
        failedDependencyCount: 0,
      });

      await installCommand(mockLogger, { mode: "apm", update: true, token: "tok" });

      expect(installApm).toHaveBeenCalledWith(
        expect.objectContaining({
          projectRoot: process.cwd(),
          options: expect.objectContaining({ update: true, token: "tok" }),
        }),
      );
      expect(mockLogger.success).toHaveBeenCalledWith(
        "Installed 5 file(s) from 2 apm dependency(ies).",
      );
    });

    it("reports up-to-date when no files are deployed", async () => {
      vi.mocked(apmManifestExists).mockResolvedValue(true);
      vi.mocked(installApm).mockResolvedValue({
        dependenciesProcessed: 2,
        deployedFileCount: 0,
        failedDependencyCount: 0,
      });

      await installCommand(mockLogger, { mode: "apm" });

      expect(mockLogger.success).toHaveBeenCalledWith(
        "All apm dependencies up to date (2 checked).",
      );
    });

    it("throws when installApm reports failed dependencies", async () => {
      vi.mocked(apmManifestExists).mockResolvedValue(true);
      vi.mocked(installApm).mockResolvedValue({
        dependenciesProcessed: 2,
        deployedFileCount: 1,
        failedDependencyCount: 1,
      });

      await expect(installCommand(mockLogger, { mode: "apm" })).rejects.toThrow(
        /Failed to install 1 of 2 apm dependency/,
      );
    });
  });

  describe("gh mode", () => {
    it("invokes installGh with sources from rulesync.jsonc and reports success", async () => {
      const sources: SourceEntry[] = [{ source: "owner/repo", agent: "claude-code" }];
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(createMockConfig(sources));
      vi.mocked(installGh).mockResolvedValue({
        sourcesProcessed: 1,
        installedSkillCount: 2,
        failedSourceCount: 0,
      });

      await installCommand(mockLogger, { mode: "gh" });

      expect(installGh).toHaveBeenCalledWith(
        expect.objectContaining({
          sources,
          projectRoot: process.cwd(),
          options: { update: undefined, frozen: undefined, token: undefined },
        }),
      );
      expect(mockLogger.success).toHaveBeenCalledWith("Installed 2 skill(s) from 1 gh source(s).");
    });

    it("warns when no sources are defined", async () => {
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(createMockConfig([]));

      await installCommand(mockLogger, { mode: "gh" });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        "No sources defined in configuration. Nothing to install.",
      );
      expect(installGh).not.toHaveBeenCalled();
    });

    it("throws when installGh reports failed sources", async () => {
      const sources: SourceEntry[] = [{ source: "owner/repo" }];
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(createMockConfig(sources));
      vi.mocked(installGh).mockResolvedValue({
        sourcesProcessed: 1,
        installedSkillCount: 0,
        failedSourceCount: 1,
      });

      await expect(installCommand(mockLogger, { mode: "gh" })).rejects.toThrow(
        /Failed to install 1 of 1 gh source/,
      );
    });
  });

  describe("error handling", () => {
    it("should propagate errors from resolveAndFetchSources", async () => {
      const sources: SourceEntry[] = [{ source: "owner/repo" }];
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(createMockConfig(sources));
      vi.mocked(resolveAndFetchSources).mockRejectedValue(
        new Error("Frozen install failed: lockfile is missing entries"),
      );

      await expect(installCommand(mockLogger, { frozen: true })).rejects.toThrow(
        "Frozen install failed: lockfile is missing entries",
      );
    });

    it("should propagate generic errors", async () => {
      const sources: SourceEntry[] = [{ source: "owner/repo" }];
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(createMockConfig(sources));
      vi.mocked(resolveAndFetchSources).mockRejectedValue(new Error("Network error"));

      await expect(installCommand(mockLogger, {})).rejects.toThrow("Network error");
    });
  });
  describe("credentials in a source URL", () => {
    const SECRET = "s3cr3t-t0ken";
    const sources: SourceEntry[] = [
      { source: "owner/repo" },
      { source: `https://ci-user:${SECRET}@example.com/team/skills.git`, transport: "git" },
    ];
    const expectedWarning =
      'Source "https://***@example.com/team/skills.git" has credentials in its URL. Rulesync keeps them out of its messages and lockfiles, but they stay readable in the configuration file. Use a credential helper, SSH authentication or a token environment variable instead.';

    beforeEach(() => {
      vi.mocked(ConfigResolver.resolve).mockResolvedValue(createMockConfig(sources));
    });

    it("warns and still installs in rulesync mode", async () => {
      vi.mocked(resolveAndFetchSources).mockResolvedValue({
        fetchedSkillCount: 1,
        fetchedRuleCount: 0,
        fetchedCommandCount: 0,
        fetchedSubagentCount: 0,
        sourcesProcessed: 2,
        failedSourceCount: 0,
      });

      await installCommand(mockLogger, {});

      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith(expectedWarning);
      expect(resolveAndFetchSources).toHaveBeenCalledWith(expect.objectContaining({ sources }));
      expect(getLoggedText(mockLogger)).not.toContain(SECRET);
    });

    it("warns and still installs in gh mode", async () => {
      vi.mocked(installGh).mockResolvedValue({
        sourcesProcessed: 2,
        installedSkillCount: 1,
        failedSourceCount: 0,
      });

      await installCommand(mockLogger, { mode: "gh" });

      expect(mockLogger.warn).toHaveBeenCalledWith(expectedWarning);
      expect(installGh).toHaveBeenCalledWith(expect.objectContaining({ sources }));
      expect(getLoggedText(mockLogger)).not.toContain(SECRET);
    });

    it("warns and still checks with --outdated", async () => {
      vi.mocked(checkOutdatedSources).mockResolvedValue([
        {
          source: "https://***@example.com/team/skills.git",
          transport: "git",
          status: "up-to-date",
          requestedRef: "main",
          lockedRef: "a".repeat(40),
          latestRef: "a".repeat(40),
        },
      ]);

      await installCommand(mockLogger, { outdated: true });

      expect(mockLogger.warn).toHaveBeenCalledWith(expectedWarning);
      expect(checkOutdatedSources).toHaveBeenCalledWith(expect.objectContaining({ sources }));
      expect(getLoggedText(mockLogger)).not.toContain(SECRET);
    });
  });
});
