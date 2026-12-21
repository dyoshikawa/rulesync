import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { CopilotcliPluginMcp } from "./copilotcli-plugin-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

const buildRulesyncMcp = (mcpServers: Record<string, unknown>) =>
  new RulesyncMcp({
    outputRoot: ".",
    relativeDirPath: ".rulesync",
    relativeFilePath: "mcp.json",
    fileContent: JSON.stringify({ mcpServers }),
  });

describe("CopilotcliPluginMcp", () => {
  it("writes mcp.json at the plugin root", () => {
    expect(CopilotcliPluginMcp.getSettablePaths()).toEqual({
      relativeDirPath: ".",
      relativeFilePath: "mcp.json",
    });
  });

  it("writes the Agent Plugins shape, keeping SSE servers", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CopilotcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          local: { command: "node", args: ["${PLUGIN_ROOT}/server.js"] },
          remote: { type: "http", url: "https://example.com/mcp" },
          legacy: { type: "sse", url: "https://example.com/sse", headers: { A: "b" } },
        }),
        logger,
      });

      expect(JSON.parse(mcp.getFileContent())).toEqual({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: {
          local: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/server.js"] },
          remote: { type: "streamable-http", url: "https://example.com/mcp" },
          legacy: { type: "sse", url: "https://example.com/sse", headers: { A: "b" } },
        },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  it("matches the Agent Plugins version of the plugin manifest", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      await writeFileContent(
        join(testDir, "plugin.json"),
        JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
          name: "x",
        }),
      );
      const mcp = await CopilotcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({}),
      });

      expect(JSON.parse(mcp.getFileContent()).$schema).toBe(
        "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
      );
    } finally {
      await cleanup();
    }
  });

  it("skips disabled servers and drops reserved env and unsupported fields with warnings", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CopilotcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          off: { command: "node", disabled: true },
          local: { command: "node", env: { PLUGIN_ROOT: "/x", OK: "1" }, timeout: 5 },
          ws: { type: "ws", url: "wss://example.com" },
        }),
        logger,
      });

      expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
        local: { type: "stdio", command: "node", env: { OK: "1" } },
      });
      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      expect(warnings).toEqual(
        expect.arrayContaining([
          expect.stringContaining('Skipping disabled copilotcli-plugin MCP server "off"'),
          expect.stringContaining(`dropping "timeout"`),
          expect.stringContaining("dropping env PLUGIN_ROOT"),
          expect.stringContaining("stdio, streamable-http and sse"),
        ]),
      );
    } finally {
      await cleanup();
    }
  });

  it("imports servers back to the canonical shape", () => {
    const mcp = new CopilotcliPluginMcp({
      outputRoot: ".",
      relativeDirPath: ".",
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: {
          local: { type: "stdio", command: "node", args: ["a"] },
          remote: { type: "streamable-http", url: "https://example.com/mcp" },
          legacy: { type: "sse", url: "https://example.com/sse" },
        },
      }),
    });

    expect(JSON.parse(mcp.toRulesyncMcp().getFileContent()).mcpServers).toEqual({
      local: { command: "node", args: ["a"] },
      remote: { type: "http", url: "https://example.com/mcp" },
      legacy: { type: "sse", url: "https://example.com/sse" },
    });
  });

  it("names Copilot CLI when the file is not valid JSON", () => {
    expect(
      () =>
        new CopilotcliPluginMcp({
          outputRoot: ".",
          relativeDirPath: ".",
          relativeFilePath: "mcp.json",
          fileContent: "{ broken",
        }),
    ).toThrow(/Copilot CLI plugin MCP config/);
  });
});
