import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { readFileContent, writeFileContent } from "../../utils/file.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import { ZeroMcp } from "./zero-mcp.js";

function makeRulesyncMcp(mcpServers: Record<string, unknown>): RulesyncMcp {
  return new RulesyncMcp({
    outputRoot: "/mock",
    relativeDirPath: ".rulesync",
    relativeFilePath: "mcp.json",
    fileContent: JSON.stringify({ mcpServers }),
  });
}

describe("ZeroMcp", () => {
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

  describe("getSettablePaths", () => {
    it("should use .zero/config.json in project scope", () => {
      expect(ZeroMcp.getSettablePaths()).toEqual({
        relativeDirPath: ".zero",
        relativeFilePath: "config.json",
      });
    });

    it.each([
      ["linux", join(".config", "zero")],
      ["darwin", join(".config", "zero")],
      ["win32", join("AppData", "Roaming", "zero")],
    ] as const)("should use the %s user config dir in global scope", (platform, expected) => {
      vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      expect(ZeroMcp.getSettablePaths({ global: true }).relativeDirPath).toBe(expected);
    });
  });

  describe("fromRulesyncMcp", () => {
    it("should write stdio and http servers under mcp.servers", async () => {
      const mcp = await ZeroMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp({
          docs: { command: "docs-mcp", args: ["--port", "7777"], env: { A: "1" } },
          github: {
            type: "http",
            url: "https://api.example.com/mcp",
            headers: { Authorization: "Bearer x" },
            disabled: true,
          },
        }),
      });

      expect(JSON.parse(mcp.getFileContent())).toEqual({
        mcp: {
          servers: {
            docs: { type: "stdio", command: "docs-mcp", args: ["--port", "7777"], env: { A: "1" } },
            github: {
              type: "http",
              url: "https://api.example.com/mcp",
              headers: { Authorization: "Bearer x" },
              disabled: true,
            },
          },
        },
      });
    });

    it("should keep the other keys of an existing config.json", async () => {
      await writeFileContent(
        join(testDir, ".zero", "config.json"),
        JSON.stringify({ defaultModel: "m", mcp: { servers: { old: { command: "x" } } } }),
      );

      const mcp = await ZeroMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp({ docs: { command: "docs-mcp" } }),
      });

      expect(JSON.parse(mcp.getFileContent())).toEqual({
        defaultModel: "m",
        mcp: { servers: { docs: { type: "stdio", command: "docs-mcp" } } },
      });
    });

    it("should write zeroOauth as oauth and carry over unmanaged keys of existing servers", async () => {
      await writeFileContent(
        join(testDir, ".zero", "config.json"),
        JSON.stringify({
          mcp: {
            servers: {
              github: { type: "http", url: "https://old", oauth: { scope: "repo" }, extra: 1 },
              docs: { type: "http", url: "https://docs", oauth: { scope: "x" } },
              same: { type: "http", url: "https://same", oauth: { scope: "s" } },
            },
          },
        }),
      );

      const mcp = await ZeroMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp({
          github: { type: "http", url: "https://api.example.com/mcp" },
          docs: { command: "docs-mcp" },
          same: { type: "http", url: "https://same" },
          linear: { type: "http", url: "https://linear", zeroOauth: { clientId: "id" } },
        }),
      });

      expect(JSON.parse(mcp.getFileContent()).mcp.servers).toEqual({
        // The url changed, so the old `oauth` block (which may hold a client
        // secret) is dropped while other unmanaged keys are kept.
        github: { type: "http", url: "https://api.example.com/mcp", extra: 1 },
        same: { type: "http", url: "https://same", oauth: { scope: "s" } },
        // `oauth` is not carried onto a server that became stdio.
        docs: { type: "stdio", command: "docs-mcp" },
        linear: { type: "http", url: "https://linear", oauth: { clientId: "id" } },
      });
    });

    const generateServers = async (mcpServers: Record<string, unknown>) => {
      const logger = createMockLogger();
      const mcp = await ZeroMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp(mcpServers),
        logger,
      });
      return {
        servers: JSON.parse(mcp.getFileContent()).mcp.servers,
        warnings: logger.warn.mock.calls.map(([message]) => String(message)),
      };
    };

    it("should write sse servers, and keep their oauth block while the url is unchanged", async () => {
      await writeFileContent(
        join(testDir, ".zero", "config.json"),
        JSON.stringify({
          mcp: {
            servers: { legacy: { type: "sse", url: "https://l/sse", oauth: { clientID: "id" } } },
          },
        }),
      );

      const { servers, warnings } = await generateServers({
        events: {
          type: "sse",
          url: "https://example.com/sse",
          headers: { A: "1" },
          auth: "oauth",
          zeroOauth: { clientID: "x" },
        },
        legacy: { type: "sse", url: "https://l/sse" },
      });

      expect(servers).toEqual({
        events: {
          type: "sse",
          url: "https://example.com/sse",
          headers: { A: "1" },
          auth: "oauth",
          oauth: { clientID: "x" },
        },
        legacy: { type: "sse", url: "https://l/sse", oauth: { clientID: "id" } },
      });
      expect(warnings).toEqual([]);
    });

    it("should write timeout as whole toolTimeoutSeconds Zero accepts", async () => {
      const { servers, warnings } = await generateServers({
        exact: { command: "x", timeout: 900000 },
        rounded: { type: "http", url: "https://x", timeout: 1 },
        max: { command: "x", timeout: 86400000 },
        capped: { command: "x", timeout: 86400001 },
        zero: { command: "x", timeout: 0 },
        negative: { command: "x", timeout: -5000 },
      });

      expect(servers).toEqual({
        exact: { type: "stdio", command: "x", toolTimeoutSeconds: 900 },
        rounded: { type: "http", url: "https://x", toolTimeoutSeconds: 1 },
        max: { type: "stdio", command: "x", toolTimeoutSeconds: 86400 },
        capped: { type: "stdio", command: "x", toolTimeoutSeconds: 86400 },
        zero: { type: "stdio", command: "x" },
        negative: { type: "stdio", command: "x" },
      });
      expect(warnings).toEqual([
        expect.stringContaining('"capped": capping timeout at 86400 seconds'),
        expect.stringContaining('"zero": leaving out timeout'),
        expect.stringContaining('"negative": leaving out timeout'),
      ]);
    });

    it("should carry over an existing toolTimeoutSeconds only when Zero accepts it", async () => {
      await writeFileContent(
        join(testDir, ".zero", "config.json"),
        JSON.stringify({
          mcp: {
            servers: {
              kept: { type: "stdio", command: "x", toolTimeoutSeconds: 600 },
              replaced: { type: "stdio", command: "x", toolTimeoutSeconds: 600 },
              tooLong: { type: "stdio", command: "x", toolTimeoutSeconds: 86401 },
              negative: { type: "stdio", command: "x", toolTimeoutSeconds: -1 },
              fraction: { type: "stdio", command: "x", toolTimeoutSeconds: 1.5 },
              text: { type: "stdio", command: "x", toolTimeoutSeconds: "60" },
            },
          },
        }),
      );

      const { servers, warnings } = await generateServers({
        kept: { command: "x" },
        replaced: { command: "x", timeout: 30000 },
        tooLong: { command: "x" },
        negative: { command: "x" },
        fraction: { command: "x" },
        text: { command: "x" },
      });

      const plain = { type: "stdio", command: "x" };
      expect(servers).toEqual({
        kept: { ...plain, toolTimeoutSeconds: 600 },
        replaced: { ...plain, toolTimeoutSeconds: 30 },
        tooLong: plain,
        negative: plain,
        fraction: plain,
        text: plain,
      });
      expect(warnings).toHaveLength(4);
    });

    it("should skip a remote server whose url would make Zero refuse every server", async () => {
      const { servers, warnings } = await generateServers({
        fromEnv: { type: "http", url: "${MCP_URL}" },
        hostFromEnv: { type: "sse", url: "https://${HOST}/sse" },
        socket: { type: "sse", url: "wss://example.com/sse" },
        ws: { type: "ws", url: "wss://example.com" },
        backslash: { type: "http", url: "https://example.com\\mcp" },
        badEscape: { type: "http", url: "https://example.com/%zz" },
        hostEscape: { type: "http", url: "https://ex%61mple.com/mcp" },
        off: { type: "http", url: "${MCP_URL}", disabled: true },
        escaped: { type: "http", url: "https://example.com/a%20b?q=100%" },
        ok: { type: "sse", url: "https://example.com:8443?a={b}" },
      });

      expect(Object.keys(servers)).toEqual(["off", "escaped", "ok"]);
      expect(warnings.filter((warning) => warning.includes("skipping"))).toHaveLength(7);
    });

    it("should skip invalid names with a warning", async () => {
      const logger = createMockLogger();
      const mcp = await ZeroMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp({
          "bad name": { command: "x" },
          ok: { command: "ok" },
        }),
        logger,
      });

      expect(Object.keys(JSON.parse(mcp.getFileContent()).mcp.servers)).toEqual(["ok"]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it("should warn that environment variable references are written literally", async () => {
      const logger = createMockLogger();
      await ZeroMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp({ docs: { command: "x", env: { TOKEN: "${TOKEN}" } } }),
        logger,
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("does not expand"));
    });

    it("should refuse to rewrite an unparseable config.json", async () => {
      await writeFileContent(join(testDir, ".zero", "config.json"), "{ not json");
      await expect(
        ZeroMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: makeRulesyncMcp({ docs: { command: "x" } }),
        }),
      ).rejects.toThrow();
      expect(await readFileContent(join(testDir, ".zero", "config.json"))).toBe("{ not json");
    });
  });

  describe("toRulesyncMcp", () => {
    it("should import only mcp.servers", async () => {
      await writeFileContent(
        join(testDir, ".zero", "config.json"),
        JSON.stringify({
          apiKey: "secret",
          mcp: {
            servers: {
              docs: { type: "stdio", command: "docs-mcp", args: ["a"] },
              github: {
                type: "http",
                url: "https://x",
                auth: "oauth",
                oauth: { scope: "repo" },
                disabled: true,
              },
            },
          },
        }),
      );

      const mcp = await ZeroMcp.fromFile({ outputRoot: testDir });
      const imported = JSON.parse(mcp.toRulesyncMcp().getFileContent());

      expect(imported.apiKey).toBeUndefined();
      expect(imported.mcpServers).toEqual({
        docs: { type: "stdio", command: "docs-mcp", args: ["a"] },
        github: {
          type: "http",
          url: "https://x",
          auth: "oauth",
          zeroOauth: { scope: "repo" },
          disabled: true,
        },
      });
    });
  });

  it("should import toolTimeoutSeconds as timeout and generate the same servers again", async () => {
    const native = {
      legacy: { type: "sse", url: "https://l/sse", toolTimeoutSeconds: 900 },
      docs: { type: "stdio", command: "x" },
    };
    const importServers = (servers: Record<string, unknown>) =>
      new ZeroMcp({
        outputRoot: testDir,
        relativeDirPath: ".zero",
        relativeFilePath: "config.json",
        fileContent: JSON.stringify({ mcp: { servers } }),
      }).toRulesyncMcp();

    const imported = importServers(native);
    expect(imported.getMcpServers()).toEqual({
      legacy: { type: "sse", url: "https://l/sse", timeout: 900000 },
      docs: { type: "stdio", command: "x" },
    });

    const regenerated = await ZeroMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: imported,
    });
    expect(JSON.parse(regenerated.getFileContent()).mcp.servers).toEqual(native);

    expect(
      importServers({
        zero: { command: "x", toolTimeoutSeconds: 0 },
        tooLong: { command: "x", toolTimeoutSeconds: 86401 },
      }).getMcpServers(),
    ).toEqual({
      zero: { type: "stdio", command: "x" },
      tooLong: { type: "stdio", command: "x" },
    });
  });

  it("should never be deletable", () => {
    const mcp = ZeroMcp.forDeletion({
      outputRoot: testDir,
      relativeDirPath: ".zero",
      relativeFilePath: "config.json",
    });
    expect(mcp.isDeletable()).toBe(false);
  });
});
