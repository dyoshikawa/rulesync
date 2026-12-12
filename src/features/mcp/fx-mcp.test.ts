import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { FxMcp } from "./fx-mcp.js";
import { McpProcessor } from "./mcp-processor.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("FxMcp", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  it("should use ~/.fx/mcp.json", () => {
    expect(FxMcp.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ".fx",
      relativeFilePath: "mcp.json",
    });
  });

  it("should be a global-only MCP target", () => {
    expect(McpProcessor.getToolTargets({ global: true })).toContain("fx");
    expect(McpProcessor.getToolTargets()).not.toContain("fx");
  });

  it("should write the mcpServers block", () => {
    const rulesyncMcp = new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({
        mcpServers: { context: { command: "npx", args: ["-y", "context"] } },
      }),
    });

    const mcp = FxMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, global: true });

    expect(mcp).toBeInstanceOf(FxMcp);
    expect(mcp.getJson()).toEqual({
      mcpServers: { context: { command: "npx", args: ["-y", "context"] } },
    });
  });

  it("should read ~/.fx/mcp.json back", async () => {
    await writeFileContent(
      join(testDir, ".fx", "mcp.json"),
      JSON.stringify({ mcpServers: { remote: { type: "http", url: "https://example.com/mcp" } } }),
    );

    const mcp = await FxMcp.fromFile({ outputRoot: testDir, global: true });

    expect(mcp).toBeInstanceOf(FxMcp);
    expect(mcp.toRulesyncMcp().getMcpServers()).toHaveProperty("remote");
  });
});
