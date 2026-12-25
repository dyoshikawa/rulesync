import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_MCP_SCHEMA_URL,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { DevinMcp } from "./devin-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("DevinMcp", () => {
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
    it("should return project paths by default", () => {
      const paths = DevinMcp.getSettablePaths();

      expect(paths.relativeDirPath).toBe(".devin");
      expect(paths.relativeFilePath).toBe("mcp_config.json");
    });

    it("should return project paths when global is false", () => {
      const paths = DevinMcp.getSettablePaths({ global: false });

      expect(paths.relativeDirPath).toBe(".devin");
      expect(paths.relativeFilePath).toBe("mcp_config.json");
    });

    it("should return the global ~/.config/devin paths when global is true", () => {
      const paths = DevinMcp.getSettablePaths({ global: true });

      expect(paths.relativeDirPath).toBe(join(".config", "devin"));
      expect(paths.relativeFilePath).toBe("mcp_config.json");
    });
  });

  describe("constructor", () => {
    it("should create instance with default parameters", () => {
      const validJsonContent = JSON.stringify({
        mcpServers: {
          "@modelcontextprotocol/server-filesystem": {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
          },
        },
      });

      const devinMcp = new DevinMcp({
        relativeDirPath: ".devin",
        relativeFilePath: "mcp_config.json",
        fileContent: validJsonContent,
      });

      expect(devinMcp).toBeInstanceOf(DevinMcp);
      expect(devinMcp.getRelativeDirPath()).toBe(".devin");
      expect(devinMcp.getRelativeFilePath()).toBe("mcp_config.json");
      expect(devinMcp.getFileContent()).toBe(validJsonContent);
    });

    it("should create instance with custom outputRoot", () => {
      const validJsonContent = JSON.stringify({ mcpServers: {} });

      const devinMcp = new DevinMcp({
        outputRoot: "/custom/path",
        relativeDirPath: ".devin",
        relativeFilePath: "mcp_config.json",
        fileContent: validJsonContent,
      });

      expect(devinMcp.getFilePath()).toBe("/custom/path/.devin/mcp_config.json");
    });

    it("should parse JSON content correctly", () => {
      const jsonData = {
        mcpServers: {
          "test-server": {
            command: "node",
            args: ["server.js"],
            env: {
              NODE_ENV: "development",
            },
          },
        },
      };
      const validJsonContent = JSON.stringify(jsonData);

      const devinMcp = new DevinMcp({
        relativeDirPath: ".devin",
        relativeFilePath: "mcp_config.json",
        fileContent: validJsonContent,
      });

      expect(devinMcp.getJson()).toEqual(jsonData);
    });

    it("should handle empty JSON object", () => {
      const emptyJsonContent = JSON.stringify({});

      const devinMcp = new DevinMcp({
        relativeDirPath: ".devin",
        relativeFilePath: "mcp_config.json",
        fileContent: emptyJsonContent,
      });

      expect(devinMcp.getJson()).toEqual({});
    });

    it("should validate content by default", () => {
      const validJsonContent = JSON.stringify({ mcpServers: {} });

      expect(() => {
        const _instance = new DevinMcp({
          relativeDirPath: ".devin",
          relativeFilePath: "mcp_config.json",
          fileContent: validJsonContent,
        });
      }).not.toThrow();
    });

    it("should skip validation when validate is false", () => {
      const validJsonContent = JSON.stringify({ mcpServers: {} });

      expect(() => {
        const _instance = new DevinMcp({
          relativeDirPath: ".devin",
          relativeFilePath: "mcp_config.json",
          fileContent: validJsonContent,
          validate: false,
        });
      }).not.toThrow();
    });

    it("should throw error for invalid JSON content", () => {
      const invalidJsonContent = "{ invalid json }";

      expect(() => {
        const _instance = new DevinMcp({
          relativeDirPath: ".devin",
          relativeFilePath: "mcp_config.json",
          fileContent: invalidJsonContent,
        });
      }).toThrow();
    });
  });

  describe("fromFile", () => {
    it("should create instance from project file with default parameters", async () => {
      const devinDir = join(testDir, ".devin");
      await ensureDir(devinDir);

      const jsonData = {
        mcpServers: {
          filesystem: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", devinDir],
          },
        },
      };
      await writeFileContent(join(devinDir, "mcp_config.json"), JSON.stringify(jsonData, null, 2));

      const devinMcp = await DevinMcp.fromFile({
        outputRoot: testDir,
      });

      expect(devinMcp).toBeInstanceOf(DevinMcp);
      expect(devinMcp.getJson()).toEqual(jsonData);
      expect(devinMcp.getFilePath()).toBe(join(testDir, ".devin", "mcp_config.json"));
    });

    it("should initialize empty mcpServers if project file does not exist", async () => {
      const devinMcp = await DevinMcp.fromFile({
        outputRoot: testDir,
      });

      expect(devinMcp).toBeInstanceOf(DevinMcp);
      expect(devinMcp.getJson()).toEqual({ mcpServers: {} });
      expect(devinMcp.getFilePath()).toBe(join(testDir, ".devin", "mcp_config.json"));
    });

    it("should create instance from custom outputRoot", async () => {
      const customDir = join(testDir, "custom");
      const devinDir = join(customDir, ".devin");
      await ensureDir(devinDir);

      const jsonData = {
        mcpServers: {
          git: {
            command: "node",
            args: ["git-server.js"],
          },
        },
      };
      await writeFileContent(join(devinDir, "mcp_config.json"), JSON.stringify(jsonData));

      const devinMcp = await DevinMcp.fromFile({
        outputRoot: customDir,
      });

      expect(devinMcp.getFilePath()).toBe(join(customDir, ".devin", "mcp_config.json"));
      expect(devinMcp.getJson()).toEqual(jsonData);
    });

    it("should skip validation when validate is false", async () => {
      const devinDir = join(testDir, ".devin");
      await ensureDir(devinDir);
      await writeFileContent(join(devinDir, "mcp_config.json"), JSON.stringify({ mcpServers: {} }));

      const devinMcp = await DevinMcp.fromFile({
        outputRoot: testDir,
        validate: false,
      });

      expect(devinMcp.getJson()).toEqual({ mcpServers: {} });
    });

    it("should create instance from global file at the ~/.config/devin path", async () => {
      const globalDir = join(testDir, ".config", "devin");
      await ensureDir(globalDir);

      const jsonData = {
        mcpServers: {
          filesystem: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", globalDir],
          },
        },
      };
      await writeFileContent(join(globalDir, "mcp_config.json"), JSON.stringify(jsonData, null, 2));

      const devinMcp = await DevinMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      expect(devinMcp).toBeInstanceOf(DevinMcp);
      expect(devinMcp.getJson()).toEqual(jsonData);
      expect(devinMcp.getFilePath()).toBe(join(testDir, ".config", "devin", "mcp_config.json"));
      expect(devinMcp.getRelativeDirPath()).toBe(join(".config", "devin"));
    });

    it("should initialize empty global config if it does not exist", async () => {
      const devinMcp = await DevinMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      expect(devinMcp.getJson()).toEqual({ mcpServers: {} });
      expect(devinMcp.getFilePath()).toBe(join(testDir, ".config", "devin", "mcp_config.json"));
    });

    it("should read only mcpServers, dropping unknown top-level keys", async () => {
      const globalDir = join(testDir, ".config", "devin");
      await ensureDir(globalDir);
      const existing = {
        mcpServers: {
          "old-server": {
            command: "node",
            args: ["old-server.js"],
          },
        },
        otherSetting: { value: 42 },
      };
      await writeFileContent(join(globalDir, "mcp_config.json"), JSON.stringify(existing, null, 2));

      const devinMcp = await DevinMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      const json = devinMcp.getJson();
      expect(json.mcpServers).toEqual({
        "old-server": {
          command: "node",
          args: ["old-server.js"],
        },
      });
      expect((json as any).otherSetting).toBeUndefined();
    });

    it("should fall back to legacy config.json mcpServers when mcp_config.json is absent", async () => {
      const devinDir = join(testDir, ".devin");
      await ensureDir(devinDir);
      const legacy = {
        mcpServers: {
          "legacy-server": { command: "node", args: ["legacy.js"] },
        },
        permissions: { allow: ["read_file"] },
      };
      await writeFileContent(join(devinDir, "config.json"), JSON.stringify(legacy, null, 2));

      const devinMcp = await DevinMcp.fromFile({ outputRoot: testDir });

      expect(devinMcp.getJson()).toEqual({
        mcpServers: { "legacy-server": { command: "node", args: ["legacy.js"] } },
      });
      // The instance still targets the dedicated file, so a regenerate writes
      // the new location rather than re-seeding the deprecated key.
      expect(devinMcp.getFilePath()).toBe(join(testDir, ".devin", "mcp_config.json"));
    });

    it("should prefer mcp_config.json over the legacy config.json key when both exist", async () => {
      const devinDir = join(testDir, ".devin");
      await ensureDir(devinDir);
      await writeFileContent(
        join(devinDir, "config.json"),
        JSON.stringify({ mcpServers: { stale: { command: "old" } } }),
      );
      await writeFileContent(
        join(devinDir, "mcp_config.json"),
        JSON.stringify({ mcpServers: { current: { command: "new" } } }),
      );

      const devinMcp = await DevinMcp.fromFile({ outputRoot: testDir });

      expect(devinMcp.getJson()).toEqual({ mcpServers: { current: { command: "new" } } });
    });

    it("should throw error for malformed JSON in existing file", async () => {
      const devinDir = join(testDir, ".devin");
      await ensureDir(devinDir);
      await writeFileContent(join(devinDir, "mcp_config.json"), "{ invalid json }");

      await expect(
        DevinMcp.fromFile({
          outputRoot: testDir,
        }),
      ).rejects.toThrow();
    });
  });

  describe("fromRulesyncMcp", () => {
    it("should write mcpServers from RulesyncMcp with default parameters", async () => {
      const jsonData = {
        mcpServers: {
          "test-server": {
            command: "node",
            args: ["test-server.js"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const devinMcp = await DevinMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(devinMcp).toBeInstanceOf(DevinMcp);
      expect(devinMcp.getJson()).toEqual(jsonData);
      expect(devinMcp.getRelativeDirPath()).toBe(".devin");
      expect(devinMcp.getRelativeFilePath()).toBe("mcp_config.json");
    });

    it("should strip codex-only envVars from devin output", async () => {
      const jsonData = {
        mcpServers: {
          pal: {
            type: "stdio",
            command: "uvx",
            args: ["pal-mcp-server"],
            envVars: ["OPENAI_API_KEY"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const devinMcp = await DevinMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      const json = devinMcp.getJson() as any;
      expect(json.mcpServers.pal).toBeDefined();
      expect(json.mcpServers.pal.envVars).toBeUndefined();
      expect(json.mcpServers.pal.command).toBe("uvx");
      expect(json.mcpServers.pal.args).toEqual(["pal-mcp-server"]);
    });

    it("should write mcpServers from RulesyncMcp in global mode at the ~/.config/devin path", async () => {
      const jsonData = {
        mcpServers: {
          "global-server": {
            command: "node",
            args: ["global-server.js"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const devinMcp = await DevinMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      expect(devinMcp.getJson()).toEqual(jsonData);
      expect(devinMcp.getRelativeDirPath()).toBe(join(".config", "devin"));
      expect(devinMcp.getFilePath()).toBe(join(testDir, ".config", "devin", "mcp_config.json"));
    });

    it("should own the dedicated file outright, replacing its full content", async () => {
      const devinDir = join(testDir, ".devin");
      await ensureDir(devinDir);
      const existing = {
        mcpServers: {
          "old-server": { command: "node", args: ["old.js"] },
        },
        someOtherKey: "dropped",
      };
      await writeFileContent(join(devinDir, "mcp_config.json"), JSON.stringify(existing, null, 2));

      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            "new-server": { command: "python", args: ["new.py"] },
          },
        }),
      });

      const devinMcp = await DevinMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // The dedicated mcp_config.json is MCP-only and rulesync-owned, so the
      // file is rewritten whole rather than merged like the shared config.json.
      expect(devinMcp.getJson()).toEqual({
        mcpServers: { "new-server": { command: "python", args: ["new.py"] } },
      });
    });

    it("should warn about unmanaged servers about to be dropped from mcp_config.json", async () => {
      const devinDir = join(testDir, ".devin");
      await ensureDir(devinDir);
      // Devin's auto-migration (or `devin mcp add`) may have written user
      // servers into the same file rulesync now owns.
      await writeFileContent(
        join(devinDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            "user-server": { command: "node", args: ["user.js"] },
            managed: { command: "echo" },
          },
        }),
      );
      const logger = createMockLogger();

      await DevinMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify({ mcpServers: { managed: { command: "echo" } } }),
        }),
        logger,
      });

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("user-server"));
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("managed,"));
    });

    it("should handle empty mcpServers object", async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      const devinMcp = await DevinMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(devinMcp.getJson()).toEqual({ mcpServers: {} });
    });
  });

  describe("toRulesyncMcp", () => {
    it("should convert to RulesyncMcp with default configuration", () => {
      const jsonData = {
        mcpServers: {
          filesystem: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
          },
        },
      };
      const devinMcp = new DevinMcp({
        relativeDirPath: ".devin",
        relativeFilePath: "mcp_config.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = devinMcp.toRulesyncMcp();

      expect(rulesyncMcp).toBeInstanceOf(RulesyncMcp);
      expect(rulesyncMcp.getFileContent()).toBe(
        JSON.stringify(
          {
            $schema: RULESYNC_MCP_SCHEMA_URL,
            ...jsonData,
          },
          null,
          2,
        ),
      );
      expect(rulesyncMcp.getRelativeDirPath()).toBe(RULESYNC_RELATIVE_DIR_PATH);
      expect(rulesyncMcp.getRelativeFilePath()).toBe("mcp.jsonc");
    });

    it("should extract only mcpServers, dropping tool-specific top-level keys", () => {
      const jsonData = {
        mcpServers: {
          "test-server": {
            command: "node",
            args: ["server.js"],
          },
        },
        userSettings: { theme: "light" },
        version: "2.0.0",
      };
      const devinMcp = new DevinMcp({
        relativeDirPath: ".devin",
        relativeFilePath: "mcp_config.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = devinMcp.toRulesyncMcp();

      const exportedJson = JSON.parse(rulesyncMcp.getFileContent());
      expect(exportedJson).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "test-server": {
            command: "node",
            args: ["server.js"],
          },
        },
      });
      expect((exportedJson as any).userSettings).toBeUndefined();
      expect((exportedJson as any).version).toBeUndefined();
    });

    it("should handle empty mcpServers object when converting", () => {
      const devinMcp = new DevinMcp({
        relativeDirPath: ".devin",
        relativeFilePath: "mcp_config.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      const rulesyncMcp = devinMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {},
      });
    });
  });

  describe("validate", () => {
    it("should always return success", () => {
      const devinMcp = new DevinMcp({
        relativeDirPath: ".devin",
        relativeFilePath: "mcp_config.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
        validate: false,
      });

      const result = devinMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });
  });

  describe("forDeletion", () => {
    it("should create minimal instance for deletion (project)", () => {
      const devinMcp = DevinMcp.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".devin",
        relativeFilePath: "mcp_config.json",
      });

      expect(devinMcp).toBeInstanceOf(DevinMcp);
      expect(devinMcp.getJson()).toEqual({});
      expect(devinMcp.getFilePath()).toBe(join(testDir, ".devin", "mcp_config.json"));
      // The dedicated file is rulesync-owned, so it is deletable (unlike the
      // shared config.json the MCP feature previously patched).
      expect(devinMcp.isDeletable()).toBe(true);
    });

    it("should create minimal instance for deletion at the global ~/.config/devin path", () => {
      const devinMcp = DevinMcp.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".config", "devin"),
        relativeFilePath: "mcp_config.json",
        global: true,
      });

      expect(devinMcp.getJson()).toEqual({});
      expect(devinMcp.getFilePath()).toBe(join(testDir, ".config", "devin", "mcp_config.json"));
      expect(devinMcp.getRelativeDirPath()).toBe(join(".config", "devin"));
    });
  });

  describe("integration", () => {
    it("should handle complete workflow: fromFile -> toRulesyncMcp -> fromRulesyncMcp", async () => {
      const devinDir = join(testDir, ".devin");
      await ensureDir(devinDir);

      const originalJsonData = {
        mcpServers: {
          "workflow-server": {
            command: "node",
            args: ["workflow-server.js", "--config", "mcp_config.json"],
            env: {
              NODE_ENV: "test",
            },
          },
        },
      };
      await writeFileContent(
        join(devinDir, "mcp_config.json"),
        JSON.stringify(originalJsonData, null, 2),
      );

      const originalDevinMcp = await DevinMcp.fromFile({
        outputRoot: testDir,
      });
      const rulesyncMcp = originalDevinMcp.toRulesyncMcp();
      const newDevinMcp = await DevinMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(newDevinMcp.getJson()).toEqual(originalJsonData);
      expect(newDevinMcp.getFilePath()).toBe(join(testDir, ".devin", "mcp_config.json"));
    });
  });

  describe("oauth and transport", () => {
    const url = "https://mcp.example.com/mcp";

    const generate = async (mcpServers: Record<string, unknown>) => {
      const logger = createMockLogger();
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: ".rulesync",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers }),
      });
      const mcp = await DevinMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, logger });
      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      return { mcp, servers: mcp.getJson().mcpServers, warnings };
    };

    const importServers = (mcpServers: Record<string, unknown>) =>
      new DevinMcp({
        relativeDirPath: ".devin",
        relativeFilePath: "mcp_config.json",
        fileContent: JSON.stringify({ mcpServers }),
      }).toRulesyncMcp();

    it("should write the canonical oauth block as Devin's flat fields", async () => {
      const { servers, warnings } = await generate({
        app: {
          type: "http",
          url,
          oauth: {
            clientId: "lsc_app",
            clientSecret: "app-secret",
            scopes: ["read", "write"],
            resource: "api://app",
            callbackPort: 8080,
          },
        },
        noResource: { url, oauth: { clientId: "a", scope: "read write", resource: false } },
        defaultResource: { url, oauth: { client_secret: "app-secret", resource: "auto" } },
      });

      expect(servers).toEqual({
        app: {
          url,
          transport: "http",
          oauthClientId: "lsc_app",
          oauthClientSecret: "app-secret",
          oauthScopes: ["read", "write"],
          oauthResource: "api://app",
        },
        noResource: {
          url,
          oauthClientId: "a",
          oauthScopes: ["read", "write"],
          oauthResource: "",
        },
        defaultResource: { url, oauthClientSecret: "app-secret" },
      });
      expect(warnings).toEqual([
        'Devin MCP server "app": dropping "oauth.callbackPort", which Devin does not read.',
      ]);
    });

    it("should keep one spelling when a server has both flat and nested values", async () => {
      const { servers, warnings } = await generate({
        app: {
          url,
          oauthClientId: "flat",
          oauthResource: "",
          oauthClientSecret: "flat-secret",
          oauth: { clientId: "nested", clientSecret: "nested-secret", resource: "https://x.test" },
        },
        namespaced: {
          url,
          devinOauthClientSecret: "canonical-secret",
          oauthClientSecret: "flat-secret",
        },
      });

      expect(servers).toEqual({
        app: {
          url,
          oauthClientId: "flat",
          oauthResource: "",
          oauthClientSecret: "flat-secret",
        },
        namespaced: { url, oauthClientSecret: "canonical-secret" },
      });
      expect(warnings).toHaveLength(3);
      expect(warnings.join("\n")).not.toMatch(/flat-secret|nested-secret|canonical-secret/);
    });

    it("should drop malformed values without quoting them", async () => {
      const { servers, warnings } = await generate({
        app: { url, oauth: { clientId: " ", clientSecret: 1234567, resource: true } },
        scalar: { url, oauth: true },
        blank: { url, devinOauthClientSecret: " " },
      });

      expect(servers).toEqual({ app: { url }, scalar: { url }, blank: { url } });
      expect(warnings).toHaveLength(5);
      expect(warnings.join("\n")).not.toContain("1234567");
    });

    it("should name the transport of a remote server transport and skip WebSocket", async () => {
      const { servers, warnings } = await generate({
        sse: { type: "sse", url },
        streamable: { type: "streamable-http", url },
        alias: { transport: "sse", url },
        unstated: { url },
        socket: { type: "ws", url: "wss://mcp.example.com" },
        local: { type: "stdio", command: "server", oauth: { clientId: "a" } },
      });

      expect(servers).toEqual({
        sse: { transport: "sse", url },
        streamable: { transport: "http", url },
        alias: { transport: "sse", url },
        unstated: { url },
        local: { type: "stdio", command: "server" },
      });
      expect(warnings).toEqual([
        expect.stringContaining('skipping "socket"'),
        'Devin MCP server "local": dropping "oauth", which Devin reads only on remote servers.',
      ]);
    });

    it("should import the flat fields as canonical ones no other tool misreads", () => {
      const imported = importServers({
        app: {
          url,
          transport: "sse",
          oauthClientId: "lsc_app",
          oauthClientSecret: "app-secret",
          oauthScopes: ["read"],
          oauthResource: "",
        },
      });

      expect(imported.getJson().mcpServers).toEqual({
        app: {
          type: "sse",
          url,
          oauth: { clientId: "lsc_app", scopes: ["read"], resource: false },
          devinOauthClientSecret: "app-secret",
        },
      });
      // What every other tool's generator sees.
      expect(imported.getMcpServers()).toEqual({
        app: {
          type: "sse",
          url,
          oauth: { clientId: "lsc_app", scopes: ["read"], resource: false },
        },
      });
    });

    it("should converge a file that holds the old nested oauth next to flat keys", async () => {
      const imported = importServers({
        old: { url, oauth: { clientId: "nested", clientSecret: "app-secret", callbackPort: 8080 } },
        both: {
          url,
          oauthClientId: "flat",
          oauthClientSecret: "flat-secret",
          oauth: { clientId: "nested", clientSecret: "nested-secret" },
        },
      });

      expect(imported.getJson().mcpServers).toEqual({
        old: {
          url,
          oauth: { clientId: "nested", callbackPort: 8080 },
          devinOauthClientSecret: "app-secret",
        },
        both: { url, oauth: { clientId: "flat" }, devinOauthClientSecret: "flat-secret" },
      });

      const { servers } = await generate(imported.getJson().mcpServers);
      expect(servers).toEqual({
        old: { url, oauthClientId: "nested", oauthClientSecret: "app-secret" },
        both: { url, oauthClientId: "flat", oauthClientSecret: "flat-secret" },
      });
    });

    it("should not let a blank flat secret win over a nested one on import", () => {
      const imported = importServers({
        app: { url, oauthClientSecret: "", oauth: { clientId: "a", clientSecret: "app-secret" } },
      });

      expect(imported.getJson().mcpServers).toEqual({
        app: { url, oauth: { clientId: "a" }, devinOauthClientSecret: "app-secret" },
      });
    });

    it("should name the secret key the author wrote on a local server", async () => {
      const { servers, warnings } = await generate({
        local: { command: "server", devinOauthClientSecret: "app-secret" },
      });

      expect(servers).toEqual({ local: { command: "server" } });
      expect(warnings).toEqual([expect.stringContaining('dropping "devinOauthClientSecret"')]);
    });

    it("should round-trip through import and generate", async () => {
      const native = {
        app: {
          url,
          transport: "http",
          oauthClientId: "lsc_app",
          oauthClientSecret: "${env:SECRET}",
          oauthScopes: ["read"],
          oauthResource: "api://app",
          disabledTools: ["danger"],
        },
      };

      const { servers } = await generate(importServers(native).getJson().mcpServers);

      expect(servers).toEqual(native);
    });
  });
});
