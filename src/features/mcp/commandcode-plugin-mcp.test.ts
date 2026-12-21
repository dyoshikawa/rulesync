import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { CommandcodePluginMcp } from "./commandcode-plugin-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

const buildRulesyncMcp = (mcpServers: Record<string, unknown>) =>
  new RulesyncMcp({
    outputRoot: ".",
    relativeDirPath: ".rulesync",
    relativeFilePath: "mcp.json",
    fileContent: JSON.stringify({ mcpServers }),
  });

describe("CommandcodePluginMcp", () => {
  it("writes mcp.json at the plugin root", () => {
    expect(CommandcodePluginMcp.getSettablePaths()).toEqual({
      relativeDirPath: ".",
      relativeFilePath: "mcp.json",
    });
  });

  it("writes the Agent Plugins 1.0.0 shape, keeping SSE servers", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CommandcodePluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          local: { command: "node", args: ["${PLUGIN_ROOT}/server.js"], cwd: "${PLUGIN_DATA}" },
          remote: { type: "http", url: "https://example.com/mcp" },
          legacy: { type: "sse", url: "https://example.com/sse", headers: { A: "b" } },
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
          remote: { type: "streamable-http", url: "https://example.com/mcp" },
          legacy: { type: "sse", url: "https://example.com/sse", headers: { A: "b" } },
        },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  it("keeps the 1.0.0 schema even when the manifest names another version", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      await writeFileContent(
        join(testDir, "plugin.json"),
        JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
          name: "x",
        }),
      );
      const mcp = await CommandcodePluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({}),
      });

      expect(JSON.parse(mcp.getFileContent()).$schema).toBe(
        "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      );
    } finally {
      await cleanup();
    }
  });

  it("rewrites a ${PLUGIN_ROOT} command to a ./ path without a warning", async () => {
    const logger = createMockLogger();
    const mcp = await CommandcodePluginMcp.fromRulesyncMcp({
      outputRoot: ".",
      rulesyncMcp: buildRulesyncMcp({
        bundled: { command: "${PLUGIN_ROOT}/bin/server", args: ["--port", "1"] },
        array: { command: ["${PLUGIN_ROOT}/bin/other", "--flag"] },
      }),
      logger,
    });

    expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
      bundled: { type: "stdio", command: "./bin/server", args: ["--port", "1"] },
      array: { type: "stdio", command: "./bin/other", args: ["--flag"] },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty path", "${PLUGIN_ROOT}/"],
    ["a .. segment", "${PLUGIN_ROOT}/../evil"],
    ["a nested .. segment", "${PLUGIN_ROOT}/bin/../../evil"],
  ])("keeps a ${PLUGIN_ROOT} command with %s and warns about it", async (_label, command) => {
    const logger = createMockLogger();
    const mcp = await CommandcodePluginMcp.fromRulesyncMcp({
      outputRoot: ".",
      rulesyncMcp: buildRulesyncMcp({ escape: { command } }),
      logger,
    });

    expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
      escape: { type: "stdio", command },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('commandcode-plugin MCP server "escape": Command Code accepts'),
    );
  });

  it("warns about other path commands and drops reserved env", async () => {
    const logger = createMockLogger();
    const mcp = await CommandcodePluginMcp.fromRulesyncMcp({
      outputRoot: ".",
      rulesyncMcp: buildRulesyncMcp({
        absolute: { command: "/usr/bin/server", env: { PLUGIN_ROOT: "/x", KEEP: "1" } },
      }),
      logger,
    });

    expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
      absolute: { type: "stdio", command: "/usr/bin/server", env: { KEEP: "1" } },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('commandcode-plugin MCP server "absolute": Command Code accepts'),
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("dropping env PLUGIN_ROOT"));
  });

  it("imports servers back to the canonical shape", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      await writeFileContent(
        join(testDir, "mcp.json"),
        JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
          mcpServers: {
            local: { type: "stdio", command: "./bin/server", args: ["--x"] },
            remote: { type: "streamable-http", url: "https://example.com/mcp" },
            legacy: { type: "sse", url: "https://example.com/sse" },
          },
        }),
      );
      const mcp = await CommandcodePluginMcp.fromFile({ outputRoot: testDir });

      expect(mcp.toRulesyncMcp().getMcpServers()).toEqual({
        local: { command: "./bin/server", args: ["--x"] },
        remote: { type: "http", url: "https://example.com/mcp" },
        legacy: { type: "sse", url: "https://example.com/sse" },
      });
    } finally {
      await cleanup();
    }
  });

  it("keeps plain HTTP urls and client headers, which only Codex refuses", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CommandcodePluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          remote: {
            type: "http",
            url: "http://example.com/mcp",
            headers: { Authorization: "Bearer x" },
          },
        }),
        logger,
      });

      expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
        remote: {
          type: "streamable-http",
          url: "http://example.com/mcp",
          headers: { Authorization: "Bearer x" },
        },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });
});
