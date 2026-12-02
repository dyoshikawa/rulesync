import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_MCP_SCHEMA_URL } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { FactorydroidMcp } from "./factorydroid-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("FactorydroidMcp", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  const validMcpConfig = {
    mcpServers: {
      filesystem: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      },
    },
  };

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

  describe("getSettablePaths", () => {
    it("should return correct paths for factorydroid mcp", () => {
      const paths = FactorydroidMcp.getSettablePaths();
      expect(paths).toEqual({
        relativeDirPath: ".factory",
        relativeFilePath: "mcp.json",
      });
    });
  });

  describe("constructor", () => {
    it("should create instance with valid MCP config", () => {
      const mcp = new FactorydroidMcp({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify(validMcpConfig),
        validate: true,
      });

      expect(mcp).toBeInstanceOf(FactorydroidMcp);
      expect(mcp.getJson()).toEqual(validMcpConfig);
    });

    it("should handle empty MCP config", () => {
      const mcp = new FactorydroidMcp({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "mcp.json",
        fileContent: "{}",
        validate: true,
      });

      expect(mcp.getJson()).toEqual({});
    });
  });

  describe("fromRulesyncMcp", () => {
    it("should create FactorydroidMcp from RulesyncMcp", () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "rulesync.mcp.json",
        fileContent: JSON.stringify(validMcpConfig),
        validate: true,
      });

      const factorydroidMcp = FactorydroidMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        validate: true,
      });

      expect(factorydroidMcp).toBeInstanceOf(FactorydroidMcp);
      expect(factorydroidMcp.getJson()).toEqual(validMcpConfig);
      expect(factorydroidMcp.getRelativeFilePath()).toBe("mcp.json");
    });

    it("should handle RulesyncMcp with empty servers", () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "rulesync.mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
        validate: true,
      });

      const factorydroidMcp = FactorydroidMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        validate: true,
      });

      expect(factorydroidMcp.getJson()).toEqual({ mcpServers: {} });
    });

    it("should write the enabledTools and disabledTools filters unchanged", () => {
      // Droid reads both per-server filters: https://docs.factory.com/harness/mcp
      const filteredConfig = {
        mcpServers: {
          filtered: {
            command: "server",
            enabledTools: ["read", "search"],
            disabledTools: ["write"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "rulesync.mcp.json",
        fileContent: JSON.stringify(filteredConfig),
        validate: true,
      });

      const factorydroidMcp = FactorydroidMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        validate: true,
      });

      expect(factorydroidMcp.getJson()).toEqual(filteredConfig);
    });

    it("should skip a server whose enabledTools list is empty, with a warning", () => {
      // Droid applies `enabledTools` only "when the list is non-empty"
      // (https://docs.factory.com/harness/mcp), so `[]` would load every tool,
      // while canonically an empty allowlist allows none.
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "rulesync.mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            emptyAllow: { command: "server", enabledTools: [] },
            emptyDeny: { command: "server", disabledTools: [] },
            kept: { command: "server", enabledTools: ["read"] },
          },
        }),
        validate: true,
      });
      const logger = createMockLogger();

      const factorydroidMcp = FactorydroidMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        validate: true,
        logger,
      });

      expect(factorydroidMcp.getJson()).toEqual({
        mcpServers: {
          emptyDeny: { command: "server", disabledTools: [] },
          kept: { command: "server", enabledTools: ["read"] },
        },
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"emptyAllow"'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("empty enabledTools"));
    });

    describe("oauth", () => {
      const toRulesyncMcp = (mcpServers: Record<string, unknown>): RulesyncMcp =>
        new RulesyncMcp({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "rulesync.mcp.json",
          fileContent: JSON.stringify({ mcpServers }),
          validate: true,
        });

      it("should write factorydroidOauth as oauth and keep it out of other tools", () => {
        const factorydroidOauth = {
          authorizationServerIssuer: "https://auth.example.com",
          clientId: "droid-client",
          scopes: ["read"],
          resource: false,
        };
        const rulesyncMcp = toRulesyncMcp({
          remote: {
            type: "http",
            url: "https://mcp.example.com/mcp",
            oauth: { clientId: "claude-client", callbackPort: 8080 },
            factorydroidOauth,
          },
        });
        const logger = createMockLogger();

        const factorydroidMcp = FactorydroidMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp,
          logger,
        });

        expect(factorydroidMcp.getJson()).toEqual({
          mcpServers: {
            remote: { type: "http", url: "https://mcp.example.com/mcp", oauth: factorydroidOauth },
          },
        });
        expect(logger.warn).not.toHaveBeenCalled();
        expect(rulesyncMcp.getMcpServers().remote).not.toHaveProperty("factorydroidOauth");
      });

      it("should drop factorydroidOauth on a stdio server with a warning", () => {
        const logger = createMockLogger();

        const factorydroidMcp = FactorydroidMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: toRulesyncMcp({
            local: { command: "server", factorydroidOauth: { callbackPort: 9000 } },
          }),
          logger,
        });

        expect(factorydroidMcp.getJson()).toEqual({ mcpServers: { local: { command: "server" } } });
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("http/sse"));
      });

      it("should drop oauth and factorydroidOauth on stdio and WebSocket servers with a warning", () => {
        const logger = createMockLogger();

        const factorydroidMcp = FactorydroidMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: toRulesyncMcp({
            local: { command: "server", oauth: { callbackPort: 9000 } },
            socket: {
              url: "wss://ws.example.com/mcp",
              oauth: { callbackPort: 9000 },
              factorydroidOauth: { callbackPort: 9001 },
            },
          }),
          logger,
        });

        expect(factorydroidMcp.getJson()).toEqual({
          mcpServers: {
            local: { command: "server" },
            socket: { url: "wss://ws.example.com/mcp" },
          },
        });
        expect(logger.warn).toHaveBeenCalledTimes(3);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("dropped `oauth`"));
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("dropped `factorydroidOauth`"),
        );
      });

      it("should apply Factory Droid's clientMetadataUrl rules to the canonical oauth", () => {
        const logger = createMockLogger();

        const factorydroidMcp = FactorydroidMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: toRulesyncMcp({
            conflicting: {
              type: "http",
              url: "https://a.example.com/mcp",
              oauth: {
                clientMetadataUrl: "https://auth.example.com/oauth/client-metadata.json",
                authorizationServerIssuer: "https://auth.example.com",
                clientId: "x",
                clientSecret: "s",
                tokenEndpointAuthMethod: "client_secret_basic",
              },
            },
            publicClient: {
              type: "http",
              url: "https://b.example.com/mcp",
              oauth: {
                clientMetadataUrl: "https://auth.example.com/oauth/client-metadata.json",
                tokenEndpointAuthMethod: "none",
              },
            },
          }),
          logger,
        });

        expect(factorydroidMcp.getJson()).toEqual({
          mcpServers: {
            conflicting: {
              type: "http",
              url: "https://a.example.com/mcp",
              oauth: {
                clientMetadataUrl: "https://auth.example.com/oauth/client-metadata.json",
                authorizationServerIssuer: "https://auth.example.com",
              },
            },
            publicClient: {
              type: "http",
              url: "https://b.example.com/mcp",
              oauth: {
                clientMetadataUrl: "https://auth.example.com/oauth/client-metadata.json",
                tokenEndpointAuthMethod: "none",
              },
            },
          },
        });
        expect(logger.warn).toHaveBeenCalledTimes(2);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("dropped `oauth.clientId` and `oauth.clientSecret`"),
        );
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("dropped `oauth.tokenEndpointAuthMethod`"),
        );
      });

      it("should translate the canonical oauth into Factory Droid's shape", () => {
        const logger = createMockLogger();

        const factorydroidMcp = FactorydroidMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: toRulesyncMcp({
            claudeShaped: {
              type: "http",
              url: "https://a.example.com/mcp",
              oauth: {
                clientId: "x",
                callbackPort: 8080,
                authServerMetadataUrl: "https://auth.example.com/.well-known/oauth",
              },
            },
            onlyMetadataUrl: {
              type: "http",
              url: "https://b.example.com/mcp",
              oauth: { authServerMetadataUrl: "https://auth.example.com/.well-known/oauth" },
            },
            withIssuer: {
              type: "sse",
              url: "https://c.example.com/sse",
              oauth: { clientId: "y", authorizationServerIssuer: "https://auth.example.com" },
            },
            disabled: { type: "http", url: "https://d.example.com/mcp", oauth: false },
          }),
          logger,
        });

        expect(factorydroidMcp.getJson()).toEqual({
          mcpServers: {
            claudeShaped: {
              type: "http",
              url: "https://a.example.com/mcp",
              oauth: { callbackPort: 8080 },
            },
            onlyMetadataUrl: { type: "http", url: "https://b.example.com/mcp" },
            withIssuer: {
              type: "sse",
              url: "https://c.example.com/sse",
              oauth: { clientId: "y", authorizationServerIssuer: "https://auth.example.com" },
            },
            disabled: { type: "http", url: "https://d.example.com/mcp", oauth: false },
          },
        });
        expect(logger.warn).toHaveBeenCalledTimes(3);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("dropped `oauth.authServerMetadataUrl`"),
        );
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("dropped `oauth.clientId`"),
        );
      });
    });
  });

  describe("fromFile", () => {
    it("should load FactorydroidMcp from file", async () => {
      const mcpFile = join(testDir, ".factory", "mcp.json");

      await writeFileContent(mcpFile, JSON.stringify(validMcpConfig, null, 2));

      const mcp = await FactorydroidMcp.fromFile({
        outputRoot: testDir,
        validate: true,
      });

      expect(mcp).toBeInstanceOf(FactorydroidMcp);
      expect(mcp.getJson()).toEqual(validMcpConfig);
    });

    it("should throw error when file does not exist", async () => {
      await expect(
        FactorydroidMcp.fromFile({
          outputRoot: testDir,
          validate: true,
        }),
      ).rejects.toThrow();
    });
  });

  describe("toRulesyncMcp", () => {
    it("should convert to RulesyncMcp", () => {
      const mcp = new FactorydroidMcp({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify(validMcpConfig),
        validate: true,
      });

      const rulesyncMcp = mcp.toRulesyncMcp();

      expect(rulesyncMcp).toBeInstanceOf(RulesyncMcp);
      expect(rulesyncMcp.getJson()).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        ...validMcpConfig,
      });
    });

    it("should import the enabledTools and disabledTools filters", () => {
      const filteredConfig = {
        mcpServers: {
          filtered: {
            command: "server",
            enabledTools: ["read"],
            disabledTools: ["write"],
          },
        },
      };
      const mcp = new FactorydroidMcp({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify(filteredConfig),
        validate: true,
      });

      expect(mcp.toRulesyncMcp().getMcpServers()).toEqual(filteredConfig.mcpServers);
    });

    it("should import a Factory Droid oauth object as factorydroidOauth and regenerate it unchanged", () => {
      const factoryConfig = {
        mcpServers: {
          remote: {
            type: "http",
            url: "https://mcp.example.com/mcp",
            oauth: {
              clientMetadataUrl: "https://auth.example.com/oauth/client-metadata.json",
              tokenEndpointAuthMethod: "none",
            },
          },
          disabled: { type: "http", url: "https://d.example.com/mcp", oauth: false },
        },
      };
      const mcp = new FactorydroidMcp({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify(factoryConfig),
        validate: true,
      });

      const rulesyncMcp = mcp.toRulesyncMcp();

      expect(rulesyncMcp.getJson().mcpServers).toEqual({
        remote: {
          type: "http",
          url: "https://mcp.example.com/mcp",
          factorydroidOauth: factoryConfig.mcpServers.remote.oauth,
        },
        disabled: factoryConfig.mcpServers.disabled,
      });

      // Round-trip twice: the output stays stable and nothing is lost.
      const regenerated = FactorydroidMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
      expect(regenerated.getJson()).toEqual(factoryConfig);
      const regeneratedAgain = FactorydroidMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: regenerated.toRulesyncMcp(),
      });
      expect(regeneratedAgain.getJson()).toEqual(factoryConfig);
    });
  });

  describe("validate", () => {
    it("should return success for valid MCP config", () => {
      const mcp = new FactorydroidMcp({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify(validMcpConfig),
        validate: false,
      });

      const result = mcp.validate();
      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });
  });

  describe("forDeletion", () => {
    it("should create deletion marker", () => {
      const mcp = FactorydroidMcp.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "mcp.json",
      });

      expect(mcp).toBeInstanceOf(FactorydroidMcp);
      expect(mcp.getJson()).toEqual({});
    });
  });
});
