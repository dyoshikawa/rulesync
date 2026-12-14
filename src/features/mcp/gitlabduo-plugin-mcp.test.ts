import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { AGENT_PLUGINS_MCP_SCHEMA_URL } from "../shared/agent-plugins-schemas.js";
import { GitlabduoPluginMcp } from "./gitlabduo-plugin-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

const buildRulesyncMcp = (mcpServers: Record<string, unknown>) =>
  new RulesyncMcp({
    outputRoot: ".",
    relativeDirPath: ".rulesync",
    relativeFilePath: "mcp.json",
    fileContent: JSON.stringify({ mcpServers }),
  });

describe("GitlabduoPluginMcp", () => {
  it("writes mcp.json at the plugin root", () => {
    expect(GitlabduoPluginMcp.getSettablePaths()).toEqual({
      relativeDirPath: ".",
      relativeFilePath: "mcp.json",
    });
  });

  it("writes the Agent Plugins shape, keeping sse servers", async () => {
    const logger = createMockLogger();

    const mcp = await GitlabduoPluginMcp.fromRulesyncMcp({
      outputRoot: ".",
      rulesyncMcp: buildRulesyncMcp({
        local: {
          command: ["npx", "-y"],
          args: ["server"],
          env: { TOKEN: "x" },
          cwd: "${PLUGIN_ROOT}/tools",
        },
        remote: { type: "http", url: "https://example.com/mcp", headers: { A: "b" } },
        events: { type: "sse", url: "https://example.com/sse" },
      }),
      logger,
    });

    expect(JSON.parse(mcp.getFileContent())).toEqual({
      $schema: AGENT_PLUGINS_MCP_SCHEMA_URL,
      mcpServers: {
        local: {
          type: "stdio",
          command: "npx",
          args: ["-y", "server"],
          env: { TOKEN: "x" },
          cwd: "${PLUGIN_ROOT}/tools",
        },
        remote: { type: "streamable-http", url: "https://example.com/mcp", headers: { A: "b" } },
        events: { type: "sse", url: "https://example.com/sse" },
      },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("skips disabled servers and drops fields the closed shape rejects", async () => {
    const logger = createMockLogger();

    const mcp = await GitlabduoPluginMcp.fromRulesyncMcp({
      outputRoot: ".",
      rulesyncMcp: buildRulesyncMcp({
        off: { command: "npx", disabled: true },
        slow: { command: "node", timeout: 1000, env: { PLUGIN_ROOT: "/x", KEEP: "1" } },
      }),
      logger,
    });

    expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
      slow: { type: "stdio", command: "node", env: { KEEP: "1" } },
    });
    const warnings = logger.warn.mock.calls.map(([message]) => String(message));
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('disabled gitlabduo-plugin MCP server "off"'),
        expect.stringContaining(`dropping "timeout"`),
        expect.stringContaining("dropping env PLUGIN_ROOT"),
      ]),
    );
  });

  it("imports stdio and remote servers back to the canonical shape", () => {
    const mcp = new GitlabduoPluginMcp({
      outputRoot: ".",
      relativeDirPath: ".",
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({
        $schema: AGENT_PLUGINS_MCP_SCHEMA_URL,
        mcpServers: {
          local: { type: "stdio", command: "npx", args: ["server"] },
          remote: { type: "streamable-http", url: "https://example.com/mcp" },
          events: { type: "sse", url: "https://example.com/sse" },
        },
      }),
    });

    expect(JSON.parse(mcp.toRulesyncMcp().getFileContent()).mcpServers).toEqual({
      local: { command: "npx", args: ["server"] },
      remote: { type: "http", url: "https://example.com/mcp" },
      events: { type: "sse", url: "https://example.com/sse" },
    });
  });
});
