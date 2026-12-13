import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { AugmentcodePluginMcp } from "./augmentcode-plugin-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("AugmentcodePluginMcp", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const testSetup = await setupTestDirectory();
    testDir = testSetup.testDir;
    cleanup = testSetup.cleanup;
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  const rulesyncMcpOf = (mcpServers: Record<string, unknown>) =>
    new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({ mcpServers }),
    });

  it("should write .mcp.json with an array command split into command and args", async () => {
    const mcp = await AugmentcodePluginMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: rulesyncMcpOf({
        foo: { command: ["npx", "-y", "foo-mcp"] },
        remote: { type: "http", url: "https://example.com/mcp" },
      }),
    });

    expect(mcp).toBeInstanceOf(AugmentcodePluginMcp);
    expect(mcp.getRelativeFilePath()).toBe(".mcp.json");
    expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
      foo: { command: "npx", args: ["-y", "foo-mcp"] },
      remote: { type: "http", url: "https://example.com/mcp" },
    });
  });

  it("should warn about a command line that Auggie 1.3.0+ cannot start", async () => {
    const logger = createMockLogger();

    await AugmentcodePluginMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: rulesyncMcpOf({ foo: { command: "node server.js" } }),
      logger,
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain("AugmentCode plugin MCP");
  });

  it("should import the plugin .mcp.json back unchanged", async () => {
    const generated = await AugmentcodePluginMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: rulesyncMcpOf({ foo: { command: ["npx", "foo-mcp"] } }),
    });

    expect(JSON.parse(generated.toRulesyncMcp().getFileContent()).mcpServers).toEqual({
      foo: { command: "npx", args: ["foo-mcp"] },
    });
  });

  it("should return an AugmentcodePluginMcp for deletion", () => {
    const mcp = AugmentcodePluginMcp.forDeletion({
      outputRoot: testDir,
      relativeDirPath: ".",
      relativeFilePath: ".mcp.json",
    });

    expect(mcp).toBeInstanceOf(AugmentcodePluginMcp);
  });
});
