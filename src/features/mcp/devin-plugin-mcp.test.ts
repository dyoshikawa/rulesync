import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { resetRunWarningState } from "../../utils/warned-once.js";
import { DevinMcp } from "./devin-mcp.js";
import { DevinPluginMcp } from "./devin-plugin-mcp.js";
import { McpProcessor, type McpProcessorToolTarget } from "./mcp-processor.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("DevinPluginMcp", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  const buildRulesyncMcp = (mcpServers: Record<string, unknown>) =>
    new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({ mcpServers }),
    });

  it("writes .mcp.json at the plugin root, while devin keeps .devin/mcp_config.json", () => {
    expect(DevinPluginMcp.getSettablePaths()).toEqual({
      relativeDirPath: ".",
      relativeFilePath: ".mcp.json",
    });
    expect(DevinMcp.getSettablePaths().relativeDirPath).toBe(".devin");
  });

  it("writes the whole mcpServers map, replacing any existing file content", async () => {
    await writeFileContent(
      join(testDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { stale: { command: "old" } } }),
    );

    const mcp = await DevinPluginMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({
        local: { command: "npx", args: ["-y", "server"], disabledTools: ["dangerous"] },
      }),
    });

    expect(mcp).toBeInstanceOf(DevinPluginMcp);
    expect(mcp.isDeletable()).toBe(true);
    expect(JSON.parse(mcp.getFileContent())).toEqual({
      mcpServers: {
        local: { command: "npx", args: ["-y", "server"], disabledTools: ["dangerous"] },
      },
    });
  });

  it("round-trips .mcp.json and ignores keys other than mcpServers", async () => {
    await writeFileContent(
      join(testDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: { remote: { url: "https://example.com/mcp" } },
        extra: true,
      }),
    );

    const mcp = await DevinPluginMcp.fromFile({ outputRoot: testDir });

    expect(mcp).toBeInstanceOf(DevinPluginMcp);
    expect(JSON.parse(mcp.getFileContent())).toEqual({
      mcpServers: { remote: { url: "https://example.com/mcp" } },
    });
    expect(mcp.toRulesyncMcp().getMcpServers()).toEqual({
      remote: { url: "https://example.com/mcp" },
    });
  });

  it("defaults to an empty server map when .mcp.json is missing", async () => {
    const mcp = await DevinPluginMcp.fromFile({ outputRoot: testDir });

    expect(JSON.parse(mcp.getFileContent())).toEqual({ mcpServers: {} });
  });

  it("throws a descriptive error for malformed JSON", async () => {
    await writeFileContent(join(testDir, ".mcp.json"), "{ not json");

    await expect(DevinPluginMcp.fromFile({ outputRoot: testDir })).rejects.toThrow(
      /Failed to parse Devin plugin MCP config/,
    );
  });

  it("never writes a client secret, whatever its spelling, and says so without quoting it", async () => {
    const url = "https://mcp.example.com/mcp";
    const logger = createMockLogger();
    const mcp = await DevinPluginMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({
        camel: { url, oauth: { clientId: "a", clientSecret: "app-secret" } },
        snake: { url, oauth: { clientId: "a", client_secret: "app-secret" } },
        namespaced: { url, oauth: { clientId: "a" }, devinOauthClientSecret: "app-secret" },
        raw: { url, oauthClientId: "a", oauthClientSecret: "app-secret" },
        local: { command: "server", oauthClientSecret: "app-secret" },
      }),
      logger,
    });

    expect(JSON.parse(mcp.getFileContent())).toEqual({
      mcpServers: {
        camel: { url, oauthClientId: "a" },
        snake: { url, oauthClientId: "a" },
        namespaced: { url, oauthClientId: "a" },
        raw: { url, oauthClientId: "a" },
        local: { command: "server" },
      },
    });
    const warnings = logger.warn.mock.calls.map(([message]) => String(message));
    expect(warnings).toHaveLength(5);
    expect(warnings.join("\n")).not.toContain("app-secret");
  });

  it("writes scopes only next to a client id, and transport for SSE", async () => {
    const url = "https://mcp.example.com/mcp";
    const logger = createMockLogger();
    const mcp = await DevinPluginMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({
        scoped: { type: "http", url, oauth: { clientId: "a", scopes: ["read"] } },
        noClient: { type: "sse", url, oauth: { scopes: ["read"] } },
      }),
      logger,
    });

    expect(JSON.parse(mcp.getFileContent())).toEqual({
      mcpServers: {
        scoped: { type: "http", url, oauthClientId: "a", oauthScopes: ["read"] },
        noClient: { type: "sse", transport: "sse", url },
      },
    });
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('dropping "oauthScopes"'));
  });

  describe("an output root shared with another plugin target", () => {
    const url = "https://mcp.example.com/mcp";

    const generateBoth = async ({
      targets,
      server,
    }: {
      targets: McpProcessorToolTarget[];
      server: Record<string, unknown>;
    }) => {
      resetRunWarningState();
      const logger = createMockLogger();
      const contents: string[] = [];
      for (const toolTarget of targets) {
        const processor = new McpProcessor({ logger, outputRoot: testDir, toolTarget });
        const [file] = await processor.convertRulesyncFilesToToolFiles([
          buildRulesyncMcp({ app: server }),
        ]);
        contents.push(file?.getFileContent() ?? "");
      }
      return {
        contents,
        conflicts: logger.warn.mock.calls
          .map(([message]) => String(message))
          .filter((message) => message.includes("both write")),
      };
    };

    it("writes the same bytes as claudecode-plugin for a plain HTTP server", async () => {
      const { contents, conflicts } = await generateBoth({
        targets: ["claudecode-plugin", "devin-plugin"],
        server: { type: "http", url, headers: { A: "1" } },
      });

      expect(contents[1]).toBe(contents[0]);
      expect(conflicts).toEqual([]);
    });

    it.each([
      { targets: ["claudecode-plugin", "devin-plugin"] as const },
      { targets: ["devin-plugin", "augmentcode-plugin"] as const },
    ])("warns when the content differs, for $targets", async ({ targets }) => {
      const { conflicts } = await generateBoth({
        targets: [...targets],
        server: { type: "http", url, oauth: { clientId: "a", clientSecret: "app-secret" } },
      });

      expect(conflicts).toEqual([
        expect.stringContaining(`The ${targets[0]} and ${targets[1]} targets both write`),
      ]);
      expect(conflicts.join()).not.toContain("app-secret");
    });
  });
});
