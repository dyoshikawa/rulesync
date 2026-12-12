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

  it.each([
    ["plain HTTP to a non-loopback host", "http://example.com/mcp", "must use HTTPS"],
    ["user information", "https://user@example.com/mcp", "user information"],
    ["a fragment", "https://example.com/mcp#frag", "a fragment"],
    ["a non-HTTP scheme", "ws://example.com/mcp", "not an absolute HTTP or HTTPS URL"],
    ["no scheme", "example.com/mcp", "not an absolute URL"],
  ])("skips a remote server whose url has %s", async (_label, url, reason) => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CodexcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({ remote: { type: "http", url } }),
        logger,
      });

      expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({});
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(reason));
    } finally {
      await cleanup();
    }
  });

  it.each(["http://localhost:3000/mcp", "http://127.0.0.1:3000/mcp", "http://[::1]:3000/mcp"])(
    "keeps plain HTTP to the loopback host in %s",
    async (url) => {
      const { testDir, cleanup } = await setupTestDirectory();
      try {
        const logger = createMockLogger();
        const mcp = await CodexcliPluginMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: buildRulesyncMcp({ local: { type: "http", url } }),
          logger,
        });

        expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
          local: { type: "streamable-http", url },
        });
        expect(logger.warn).not.toHaveBeenCalled();
      } finally {
        await cleanup();
      }
    },
  );

  it("drops the headers Codex sets itself, case-insensitively", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CodexcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer x", "User-Agent": "y", "X-Team": "z" },
          },
          onlyOwned: {
            type: "http",
            url: "https://example.com/other",
            headers: { "content-type": "application/json" },
          },
        }),
        logger,
      });

      expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
        remote: {
          type: "streamable-http",
          url: "https://example.com/mcp",
          headers: { "X-Team": "z" },
        },
        onlyOwned: { type: "streamable-http", url: "https://example.com/other" },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("dropping headers Authorization, User-Agent"),
      );
    } finally {
      await cleanup();
    }
  });

  it("drops PLUGIN_ROOT / PLUGIN_DATA from env in any letter case", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CodexcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          local: {
            command: "node",
            env: { plugin_root: "/x", Plugin_Data: "/y", KEEP: "1" },
          },
        }),
        logger,
      });

      expect(JSON.parse(mcp.getFileContent()).mcpServers.local.env).toEqual({ KEEP: "1" });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("dropping env plugin_root"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("dropping env Plugin_Data"));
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
