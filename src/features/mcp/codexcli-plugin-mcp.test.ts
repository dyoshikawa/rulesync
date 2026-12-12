import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { CodexcliPluginMcp } from "./codexcli-plugin-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

const buildRulesyncMcp = (mcpServers: Record<string, unknown>) =>
  new RulesyncMcp({
    outputRoot: ".",
    relativeDirPath: ".rulesync",
    relativeFilePath: "mcp.json",
    fileContent: JSON.stringify({ mcpServers }),
  });

describe("CodexcliPluginMcp", () => {
  it("writes mcp.json at the plugin root", () => {
    expect(CodexcliPluginMcp.getSettablePaths()).toEqual({
      relativeDirPath: ".",
      relativeFilePath: "mcp.json",
    });
  });

  it("writes the Agent Plugins 1.0.0 shape and rewrites a ${PLUGIN_ROOT} command", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CodexcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          local: { command: "node", args: ["${PLUGIN_ROOT}/server.js"], cwd: "${PLUGIN_DATA}" },
          bundled: { command: "${PLUGIN_ROOT}/bin/server" },
          remote: { type: "http", url: "https://example.com/mcp" },
        }),
        logger,
      });

      expect(JSON.parse(mcp.getFileContent())).toEqual({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: {
          local: {
            type: "stdio",
            command: "node",
            args: ["${PLUGIN_ROOT}/server.js"],
            cwd: "${PLUGIN_DATA}",
          },
          bundled: { type: "stdio", command: "./bin/server" },
          remote: { type: "streamable-http", url: "https://example.com/mcp" },
        },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  it("skips SSE servers, which Codex refuses", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CodexcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          legacy: { type: "sse", url: "https://example.com/sse" },
        }),
        logger,
      });

      expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({});
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"legacy"'));
    } finally {
      await cleanup();
    }
  });

  it("imports mcp.json back into Rulesync servers", () => {
    const mcp = new CodexcliPluginMcp({
      outputRoot: ".",
      relativeDirPath: ".",
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { local: { type: "stdio", command: "./bin/server" } },
      }),
    });

    expect(JSON.parse(mcp.toRulesyncMcp().getFileContent()).mcpServers).toEqual({
      local: { command: "./bin/server" },
    });
  });
});
