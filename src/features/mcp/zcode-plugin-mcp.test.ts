import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import { ZcodePluginMcp } from "./zcode-plugin-mcp.js";

const buildRulesyncMcp = (mcpServers: Record<string, unknown>) =>
  new RulesyncMcp({
    outputRoot: ".",
    relativeDirPath: ".rulesync",
    relativeFilePath: "mcp.json",
    fileContent: JSON.stringify({ mcpServers }),
  });

describe("ZcodePluginMcp", () => {
  it("writes .mcp.json at the plugin root", () => {
    expect(ZcodePluginMcp.getSettablePaths()).toEqual({
      relativeDirPath: ".",
      relativeFilePath: ".mcp.json",
    });
  });

  it("writes servers in ZCode's shape and maps disabled to the plugin's enabled: false", async () => {
    const logger = createMockLogger();

    const mcp = await ZcodePluginMcp.fromRulesyncMcp({
      outputRoot: ".",
      rulesyncMcp: buildRulesyncMcp({
        local: { command: "npx", args: ["-y", "server"], env: { TOKEN: "x" }, disabled: true },
        remote: { type: "streamable-http", url: "https://example.com/mcp" },
        events: { type: "sse", url: "https://example.com/sse" },
        socket: { type: "websocket", url: "wss://example.com" },
      }),
      logger,
    });

    expect(JSON.parse(mcp.getFileContent())).toEqual({
      mcpServers: {
        local: { command: "npx", args: ["-y", "server"], env: { TOKEN: "x" }, enabled: false },
        remote: { type: "http", url: "https://example.com/mcp" },
        events: { type: "sse", url: "https://example.com/sse" },
      },
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("socket"));
  });

  it("carries timeoutMs, cwd, protocolVersion and alwaysLoad into the plugin's .mcp.json and back", async () => {
    const mcp = await ZcodePluginMcp.fromRulesyncMcp({
      outputRoot: ".",
      rulesyncMcp: buildRulesyncMcp({
        local: {
          command: "srv",
          cwd: "./tools",
          timeout: 30000,
          protocolVersion: "legacy",
          alwaysLoad: true,
        },
        remote: { type: "sse", url: "https://example.com/sse", alwaysLoad: false },
      }),
    });

    expect(JSON.parse(mcp.getFileContent())).toEqual({
      mcpServers: {
        local: {
          command: "srv",
          args: [],
          cwd: "./tools",
          timeoutMs: 30000,
          protocolVersion: "legacy",
          alwaysLoad: true,
        },
        remote: { type: "sse", url: "https://example.com/sse", alwaysLoad: false },
      },
    });
    expect(mcp.toRulesyncMcp().getMcpServers()).toEqual({
      local: {
        command: "srv",
        args: [],
        cwd: "./tools",
        timeout: 30000,
        protocolVersion: "legacy",
        alwaysLoad: true,
      },
      remote: { type: "sse", url: "https://example.com/sse", alwaysLoad: false },
    });
  });

  it("drops isolation from the plugin's .mcp.json with a warning", async () => {
    const logger = createMockLogger();
    const mcp = await ZcodePluginMcp.fromRulesyncMcp({
      outputRoot: ".",
      rulesyncMcp: buildRulesyncMcp({
        local: { command: "srv", isolation: "workspace", alwaysLoad: true },
      }),
      logger,
    });

    // ZCode's plugin loader reads isolation only for its built-in marketplace.
    expect(JSON.parse(mcp.getFileContent())).toEqual({
      mcpServers: { local: { command: "srv", args: [], alwaysLoad: true } },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('"local": dropping isolation, as ZCode reads it only'),
    );
  });

  it("keeps isolation on import but drops it with a warning when generating the bundle again", async () => {
    const imported = new ZcodePluginMcp({
      outputRoot: ".",
      relativeDirPath: ".",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({
        mcpServers: { local: { command: "srv", args: [], isolation: "workspace" } },
      }),
    }).toRulesyncMcp();
    expect(imported.getMcpServers()).toEqual({
      local: { command: "srv", args: [], isolation: "workspace" },
    });

    const logger = createMockLogger();
    const regenerated = await ZcodePluginMcp.fromRulesyncMcp({
      outputRoot: ".",
      rulesyncMcp: imported,
      logger,
    });
    expect(JSON.parse(regenerated.getFileContent())).toEqual({
      mcpServers: { local: { command: "srv", args: [] } },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('"local": dropping isolation'),
    );
  });

  it("imports both the mcpServers wrapper and a bare server map", () => {
    const wrapped = new ZcodePluginMcp({
      outputRoot: ".",
      relativeDirPath: ".",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({
        mcpServers: { local: { command: "npx", args: [], enabled: false } },
      }),
    });
    const bare = new ZcodePluginMcp({
      outputRoot: ".",
      relativeDirPath: ".",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({ local: { command: "npx", args: [], enabled: true } }),
    });

    expect(wrapped.toRulesyncMcp().getMcpServers()).toEqual({
      local: { command: "npx", args: [], disabled: true },
    });
    expect(bare.toRulesyncMcp().getMcpServers()).toEqual({
      local: { command: "npx", args: [] },
    });
  });

  it("is deletable, since the plugin bundle is generated in full", () => {
    const mcp = ZcodePluginMcp.forDeletion({
      outputRoot: ".",
      relativeDirPath: ".",
      relativeFilePath: ".mcp.json",
    });
    expect(mcp.isDeletable()).toBe(true);
  });
});
