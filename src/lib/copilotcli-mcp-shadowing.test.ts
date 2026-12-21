import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Config, type ConfigParams } from "../config/config.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { fileExists, writeFileContent } from "../utils/file.js";
import type { FeatureGenerateResult } from "../utils/result.js";
import { warnCopilotcliMcpShadowing } from "./copilotcli-mcp-shadowing.js";
import { generate } from "./generate.js";

describe("warnCopilotcliMcpShadowing", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  const createConfig = (params: Partial<ConfigParams> = {}): Config =>
    new Config({
      outputRoots: [testDir],
      inputRoots: [join(testDir, ".rulesync")],
      targets: ["copilotcli"],
      features: ["mcp"],
      verbose: false,
      delete: false,
      ...params,
    });

  const mcpResult = (sourceLoadFailed = false): FeatureGenerateResult => ({
    count: 1,
    paths: [],
    hasDiff: true,
    sourceLoadFailed,
  });

  /** A `.github/mcp.json` with a server the `.mcp.json` beside it lacks. */
  const writeShadowedRoot = async (root: string) => {
    await writeFileContent(
      join(root, ".github", "mcp.json"),
      JSON.stringify({ mcpServers: { fresh: { type: "stdio", command: "npx" } } }),
    );
    await writeFileContent(join(root, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
  };

  const shadowWarnings = (logger: ReturnType<typeof createMockLogger>) =>
    vi
      .mocked(logger.warn)
      .mock.calls.filter(([message]) => String(message).includes("takes precedence over"));

  it("should warn for a shadowed project root", async () => {
    await writeShadowedRoot(testDir);
    const logger = createMockLogger();

    await warnCopilotcliMcpShadowing({ config: createConfig(), logger, mcpResult: mcpResult() });

    expect(shadowWarnings(logger)).toHaveLength(1);
  });

  it("should check every output root", async () => {
    const second = join(testDir, "second");
    await writeShadowedRoot(testDir);
    await writeShadowedRoot(second);
    const logger = createMockLogger();

    await warnCopilotcliMcpShadowing({
      config: createConfig({ outputRoots: [testDir, second] }),
      logger,
      mcpResult: mcpResult(),
    });

    expect(shadowWarnings(logger)).toHaveLength(2);
  });

  it.each<[string, Partial<ConfigParams>]>([
    ["global mode", { global: true }],
    ["a dry run", { dryRun: true }],
    ["a check run", { check: true }],
    ["copilotcli not targeted", { targets: ["claudecode"] }],
    ["copilotcli not generating mcp", { targets: { copilotcli: ["rules"] }, features: undefined }],
  ])("should skip the check in %s", async (_label, params) => {
    await writeShadowedRoot(testDir);
    const logger = createMockLogger();

    await warnCopilotcliMcpShadowing({
      config: createConfig(params),
      logger,
      mcpResult: mcpResult(),
    });

    expect(shadowWarnings(logger)).toHaveLength(0);
  });

  it("should skip the check when the MCP sources failed to load", async () => {
    // Nothing was written, so .github/mcp.json is from an earlier run.
    await writeShadowedRoot(testDir);
    const logger = createMockLogger();

    await warnCopilotcliMcpShadowing({
      config: createConfig(),
      logger,
      mcpResult: mcpResult(true),
    });

    expect(shadowWarnings(logger)).toHaveLength(0);
  });
  describe("through generate", () => {
    const writeSources = async () => {
      await writeFileContent(
        join(testDir, ".rulesync", "mcp.json"),
        JSON.stringify({ mcpServers: { fresh: { command: "fresh-mcp" } } }),
      );
    };

    it("should warn when a stale .mcp.json hides the generated servers", async () => {
      await writeSources();
      await writeFileContent(
        join(testDir, ".mcp.json"),
        JSON.stringify({ mcpServers: { stale: { command: "stale-mcp" } } }),
      );
      const logger = createMockLogger();

      await generate({ config: createConfig(), logger });

      expect(shadowWarnings(logger)).toHaveLength(1);
    });

    it("should not warn about a .mcp.json the same run's retire sweep removes", async () => {
      await writeSources();
      await generate({
        config: createConfig({ targets: ["claudecode"] }),
        logger: createMockLogger(),
      });
      // That claudecode output, left stale: it lacks the server copilotcli writes.
      await writeFileContent(
        join(testDir, ".mcp.json"),
        JSON.stringify({ mcpServers: { stale: { command: "stale-mcp" } } }, null, 2),
      );
      const logger = createMockLogger();

      await generate({
        config: createConfig({ retireTargets: ["claudecode"], delete: true }),
        logger,
      });

      expect(await fileExists(join(testDir, ".mcp.json"))).toBe(false);
      expect(shadowWarnings(logger)).toHaveLength(0);
    });
  });
});
