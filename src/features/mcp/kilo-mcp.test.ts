import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_MCP_SCHEMA_URL,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { KiloMcp } from "./kilo-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("KiloMcp", () => {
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
    it("should return correct paths for local mode", () => {
      const paths = KiloMcp.getSettablePaths();

      expect(paths.relativeDirPath).toBe(".");
      expect(paths.relativeFilePath).toBe("kilo.json");
    });

    it("should return correct paths for global mode", () => {
      const paths = KiloMcp.getSettablePaths({ global: true });

      expect(paths.relativeDirPath).toBe(join(".config", "kilo"));
      expect(paths.relativeFilePath).toBe("kilo.json");
    });
  });

  describe("isDeletable", () => {
    it("should always return false because kilo.json may contain other settings", () => {
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify({ mcp: {} }),
      });

      expect(kiloMcp.isDeletable()).toBe(false);
    });

    it("should return false when created via forDeletion with global: true", () => {
      const kiloMcp = KiloMcp.forDeletion({
        relativeDirPath: join(".config", "kilo"),
        relativeFilePath: "kilo.json",
        global: true,
      });

      expect(kiloMcp.isDeletable()).toBe(false);
    });
  });

  describe("constructor", () => {
    it("should create instance with default parameters", () => {
      const validJsonContent = JSON.stringify({
        mcp: {
          "test-server": {
            type: "local",
            command: ["node", "server.js"],
            environment: {},
            enabled: true,
          },
        },
      });

      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: validJsonContent,
      });

      expect(kiloMcp).toBeInstanceOf(KiloMcp);
      expect(kiloMcp.getRelativeDirPath()).toBe(".");
      expect(kiloMcp.getRelativeFilePath()).toBe("kilo.json");
      expect(kiloMcp.getFileContent()).toBe(validJsonContent);
    });

    it("should create instance with custom outputRoot", () => {
      const validJsonContent = JSON.stringify({
        mcp: {},
      });

      const kiloMcp = new KiloMcp({
        outputRoot: "/custom/path",
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: validJsonContent,
      });

      expect(kiloMcp.getFilePath()).toBe("/custom/path/kilo.json");
    });

    it("should parse JSON content correctly", () => {
      const jsonData = {
        mcp: {
          "test-server": {
            type: "local",
            command: ["node", "server.js"],
            environment: { NODE_ENV: "development" },
            enabled: true,
          },
        },
      };
      const validJsonContent = JSON.stringify(jsonData);

      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: validJsonContent,
      });

      expect(kiloMcp.getJson()).toEqual(jsonData);
    });

    it("should handle empty JSON object", () => {
      const emptyJsonContent = JSON.stringify({});

      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: emptyJsonContent,
      });

      expect(kiloMcp.getJson()).toEqual({});
    });

    it("should validate content by default", () => {
      const validJsonContent = JSON.stringify({
        mcp: {},
      });

      expect(() => {
        const _instance = new KiloMcp({
          relativeDirPath: ".",
          relativeFilePath: "kilo.json",
          fileContent: validJsonContent,
        });
      }).not.toThrow();
    });

    it("should skip validation when validate is false", () => {
      const validJsonContent = JSON.stringify({
        mcp: {},
      });

      expect(() => {
        const _instance = new KiloMcp({
          relativeDirPath: ".",
          relativeFilePath: "kilo.json",
          fileContent: validJsonContent,
          validate: false,
        });
      }).not.toThrow();
    });
  });

  describe("fromFile", () => {
    it("should refuse a malformed kilo.jsonc instead of importing what was readable", async () => {
      await writeFileContent(join(testDir, "kilo.jsonc"), '{"mcp": {}, "a":');

      await expect(KiloMcp.fromFile({ outputRoot: testDir })).rejects.toThrow(
        `at ${join(testDir, "kilo.jsonc")}: `,
      );
    });

    it("should import a kilo.jsonc with a byte order mark, comments and trailing commas", async () => {
      await writeFileContent(
        join(testDir, "kilo.jsonc"),
        '\uFEFF// Mine.\n{ "mcp": { "local": { "type": "local", "command": ["node"], }, }, }\n',
      );

      const imported = await KiloMcp.fromFile({ outputRoot: testDir });

      expect(Object.keys(imported.getJson().mcp ?? {})).toEqual(["local"]);
    });

    it("should create instance from file with default parameters", async () => {
      const jsonData = {
        mcp: {
          filesystem: {
            type: "local",
            command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", testDir],
            environment: {},
            enabled: true,
          },
        },
      };
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(jsonData, null, 2));

      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
      });

      expect(kiloMcp).toBeInstanceOf(KiloMcp);
      expect(kiloMcp.getJson()).toEqual(jsonData);
      expect(kiloMcp.getFilePath()).toBe(join(testDir, "kilo.json"));
    });

    it("should initialize empty mcp if file does not exist", async () => {
      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
      });

      expect(kiloMcp).toBeInstanceOf(KiloMcp);
      expect(kiloMcp.getJson()).toEqual({ mcp: {} });
      expect(kiloMcp.getFilePath()).toBe(join(testDir, "kilo.jsonc"));
    });

    it("should initialize mcp if missing in existing file", async () => {
      const jsonData = {
        customConfig: {
          setting: "value",
        },
      };
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(jsonData));

      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
      });

      expect(kiloMcp.getJson()).toEqual({
        customConfig: {
          setting: "value",
        },
        mcp: {},
      });
    });

    it("should create instance from file with custom outputRoot", async () => {
      const customDir = join(testDir, "custom");
      await ensureDir(customDir);

      const jsonData = {
        mcp: {
          git: {
            type: "local",
            command: ["node", "git-server.js"],
            environment: {},
            enabled: true,
          },
        },
      };
      await writeFileContent(join(customDir, "kilo.json"), JSON.stringify(jsonData));

      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: customDir,
      });

      expect(kiloMcp.getFilePath()).toBe(join(customDir, "kilo.json"));
      expect(kiloMcp.getJson()).toEqual(jsonData);
    });

    it("should handle validation when validate is true", async () => {
      const jsonData = {
        mcp: {
          "valid-server": {
            type: "local",
            command: ["node", "server.js"],
            environment: {},
            enabled: true,
          },
        },
      };
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(jsonData));

      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
        validate: true,
      });

      expect(kiloMcp.getJson()).toEqual(jsonData);
    });

    it("should skip validation when validate is false", async () => {
      const jsonData = {
        mcp: {},
      };
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(jsonData));

      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
        validate: false,
      });

      expect(kiloMcp.getJson()).toEqual(jsonData);
    });

    it("should create instance from file in global mode", async () => {
      const globalPath = join(testDir, ".config", "kilo", "kilo.json");

      const jsonData = {
        mcp: {
          filesystem: {
            type: "local",
            command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", testDir],
            environment: {},
            enabled: true,
          },
        },
      };
      await writeFileContent(globalPath, JSON.stringify(jsonData, null, 2));

      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      expect(kiloMcp).toBeInstanceOf(KiloMcp);
      expect(kiloMcp.getJson()).toEqual(jsonData);
      expect(kiloMcp.getFilePath()).toBe(globalPath);
    });

    it("should create instance from file in local mode (default)", async () => {
      const jsonData = {
        mcp: {
          git: {
            type: "local",
            command: ["node", "git-server.js"],
            environment: {},
            enabled: true,
          },
        },
      };
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(jsonData));

      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
        global: false,
      });

      expect(kiloMcp.getFilePath()).toBe(join(testDir, "kilo.json"));
      expect(kiloMcp.getJson()).toEqual(jsonData);
    });

    it("should initialize global config file if it does not exist", async () => {
      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      expect(kiloMcp).toBeInstanceOf(KiloMcp);
      expect(kiloMcp.getJson()).toEqual({ mcp: {} });
      expect(kiloMcp.getFilePath()).toBe(join(testDir, ".config", "kilo", "kilo.jsonc"));
    });

    it("should preserve non-mcp properties in global mode", async () => {
      const existingGlobalConfig = {
        mcp: {
          "old-server": {
            type: "local",
            command: ["node", "old-server.js"],
            environment: {},
            enabled: true,
          },
        },
        userSettings: {
          theme: "dark",
          fontSize: 14,
        },
        version: "1.0.0",
      };
      await writeFileContent(
        join(testDir, ".config", "kilo", "kilo.json"),
        JSON.stringify(existingGlobalConfig, null, 2),
      );

      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      const json = kiloMcp.getJson();
      expect(json.mcp).toEqual({
        "old-server": {
          type: "local",
          command: ["node", "old-server.js"],
          environment: {},
          enabled: true,
        },
      });
      expect((json as any).userSettings).toEqual({
        theme: "dark",
        fontSize: 14,
      });
      expect((json as any).version).toBe("1.0.0");
    });

    it("should import from the alternative .kilo/kilo.jsonc project location", async () => {
      const kiloDir = join(testDir, ".kilo");
      await ensureDir(kiloDir);
      const jsonData = {
        mcp: {
          "scoped-server": {
            type: "local",
            command: ["node", "scoped.js"],
            enabled: true,
          },
        },
      };
      await writeFileContent(join(kiloDir, "kilo.jsonc"), JSON.stringify(jsonData, null, 2));

      const kiloMcp = await KiloMcp.fromFile({ outputRoot: testDir });

      expect(kiloMcp.getJson().mcp).toEqual(jsonData.mcp);
      expect(kiloMcp.getRelativeDirPath()).toBe(".kilo");
      expect(kiloMcp.getFilePath()).toBe(join(testDir, ".kilo", "kilo.jsonc"));
    });

    it("should import from the alternative .kilo/kilo.json project location", async () => {
      const kiloDir = join(testDir, ".kilo");
      await ensureDir(kiloDir);
      const jsonData = {
        mcp: {
          "scoped-json": {
            type: "local",
            command: ["node", "scoped.js"],
            enabled: true,
          },
        },
      };
      await writeFileContent(join(kiloDir, "kilo.json"), JSON.stringify(jsonData, null, 2));

      const kiloMcp = await KiloMcp.fromFile({ outputRoot: testDir });

      expect(kiloMcp.getJson().mcp).toEqual(jsonData.mcp);
      expect(kiloMcp.getFilePath()).toBe(join(testDir, ".kilo", "kilo.json"));
    });

    it("should prefer the root kilo.jsonc over the .kilo/ alternative location", async () => {
      const kiloDir = join(testDir, ".kilo");
      await ensureDir(kiloDir);
      await writeFileContent(
        join(testDir, "kilo.jsonc"),
        JSON.stringify({ mcp: { root: { type: "local", command: ["root"], enabled: true } } }),
      );
      await writeFileContent(
        join(kiloDir, "kilo.jsonc"),
        JSON.stringify({ mcp: { nested: { type: "local", command: ["nested"], enabled: true } } }),
      );

      const kiloMcp = await KiloMcp.fromFile({ outputRoot: testDir });

      expect(Object.keys(kiloMcp.getJson().mcp ?? {})).toEqual(["root"]);
      expect(kiloMcp.getRelativeDirPath()).toBe(".");
    });
  });

  describe("fromRulesyncMcp", () => {
    it("should create instance from RulesyncMcp with default parameters", async () => {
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

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(kiloMcp).toBeInstanceOf(KiloMcp);
      // fromRulesyncMcp converts standard MCP format to Kilo format
      expect(kiloMcp.getJson()).toEqual({
        mcp: {
          "test-server": {
            type: "local",
            command: ["node", "test-server.js"],
            enabled: true,
          },
        },
      });
      expect(kiloMcp.getRelativeDirPath()).toBe(".");
      expect(kiloMcp.getRelativeFilePath()).toBe("kilo.jsonc");
    });

    it("should create instance from RulesyncMcp with custom outputRoot", async () => {
      const jsonData = {
        mcpServers: {
          "custom-server": {
            command: "python",
            args: ["server.py"],
            env: {
              PYTHONPATH: "/custom/path",
            },
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: "/custom/base",
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const customDir = join(testDir, "target");
      await ensureDir(customDir);
      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: customDir,
        rulesyncMcp,
      });

      expect(kiloMcp.getFilePath()).toBe(join(customDir, "kilo.jsonc"));
      // fromRulesyncMcp converts standard MCP format to Kilo format
      expect(kiloMcp.getJson()).toEqual({
        mcp: {
          "custom-server": {
            type: "local",
            command: ["python", "server.py"],
            enabled: true,
            environment: {
              PYTHONPATH: "/custom/path",
            },
          },
        },
      });
    });

    it("should handle validation when validate is true", async () => {
      const jsonData = {
        mcpServers: {
          "validated-server": {
            command: "node",
            args: ["validated-server.js"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        validate: true,
      });

      // fromRulesyncMcp converts standard MCP format to Kilo format
      expect(kiloMcp.getJson()).toEqual({
        mcp: {
          "validated-server": {
            type: "local",
            command: ["node", "validated-server.js"],
            enabled: true,
          },
        },
      });
    });

    it("should skip validation when validate is false", async () => {
      const jsonData = {
        mcpServers: {},
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        validate: false,
      });

      expect(kiloMcp.getJson()).toEqual({});
    });

    it("should handle empty mcpServers object", async () => {
      const jsonData = {
        mcpServers: {},
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(kiloMcp.getJson()).toEqual({});
    });

    it("should create instance from RulesyncMcp in global mode", async () => {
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

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      expect(kiloMcp).toBeInstanceOf(KiloMcp);
      // fromRulesyncMcp converts standard MCP format to Kilo format
      expect(kiloMcp.getJson()).toEqual({
        mcp: {
          "global-server": {
            type: "local",
            command: ["node", "global-server.js"],
            enabled: true,
          },
        },
      });
      expect(kiloMcp.getRelativeDirPath()).toBe(join(".config", "kilo"));
      expect(kiloMcp.getRelativeFilePath()).toBe("kilo.jsonc");
    });

    it("should create instance from RulesyncMcp in local mode (default)", async () => {
      const jsonData = {
        mcpServers: {
          "local-server": {
            command: "python",
            args: ["local-server.py"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });

      expect(kiloMcp.getFilePath()).toBe(join(testDir, "kilo.jsonc"));
      // fromRulesyncMcp converts standard MCP format to Kilo format
      expect(kiloMcp.getJson()).toEqual({
        mcp: {
          "local-server": {
            type: "local",
            command: ["python", "local-server.py"],
            enabled: true,
          },
        },
      });
      expect(kiloMcp.getRelativeDirPath()).toBe(".");
      expect(kiloMcp.getRelativeFilePath()).toBe("kilo.jsonc");
    });

    it("should preserve non-mcp properties when updating global config", async () => {
      const existingGlobalConfig = {
        mcp: {
          "old-server": {
            type: "local",
            command: ["node", "old-server.js"],
            environment: {},
            enabled: true,
          },
        },
        userSettings: {
          theme: "dark",
        },
        version: "1.0.0",
      };
      await writeFileContent(
        join(testDir, ".config", "kilo", "kilo.json"),
        JSON.stringify(existingGlobalConfig, null, 2),
      );

      const newMcpServers = {
        mcpServers: {
          "new-server": {
            command: "python",
            args: ["new-server.py"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: ".rulesync",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(newMcpServers),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const json = kiloMcp.getJson();
      // fromRulesyncMcp converts standard MCP format to Kilo format
      expect(json.mcp).toEqual({
        "new-server": {
          type: "local",
          command: ["python", "new-server.py"],
          enabled: true,
        },
      });
      expect((json as any).userSettings).toEqual({
        theme: "dark",
      });
      expect((json as any).version).toBe("1.0.0");
    });

    it("should merge mcp when updating global config", async () => {
      const existingGlobalConfig = {
        mcp: {
          "existing-server": {
            type: "local",
            command: ["node", "existing-server.js"],
            environment: {},
            enabled: true,
          },
        },
        customProperty: "value",
      };
      await writeFileContent(
        join(testDir, ".config", "kilo", "kilo.json"),
        JSON.stringify(existingGlobalConfig, null, 2),
      );

      const newMcpConfig = {
        mcpServers: {
          "new-server": {
            command: "python",
            args: ["new-server.py"],
          },
          "another-server": {
            command: "node",
            args: ["another.js"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: ".rulesync",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(newMcpConfig),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const json = kiloMcp.getJson();
      // Should replace mcp entirely, not merge individual servers
      // fromRulesyncMcp converts standard MCP format to Kilo format
      expect(json.mcp).toEqual({
        "new-server": {
          type: "local",
          command: ["python", "new-server.py"],
          enabled: true,
        },
        "another-server": {
          type: "local",
          command: ["node", "another.js"],
          enabled: true,
        },
      });
      expect((json as any).customProperty).toBe("value");
    });

    it("should convert enabledTools to permission keys with server prefix", async () => {
      const jsonData = {
        mcpServers: {
          "my-server": {
            command: "node",
            args: ["server.js"],
            enabledTools: ["search", "list"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(kiloMcp.getJson()).toEqual({
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        permission: {
          "my-server_search": "allow",
          "my-server_list": "allow",
        },
      });
    });

    it("should convert disabledTools to permission keys with server prefix", async () => {
      const jsonData = {
        mcpServers: {
          "my-server": {
            command: "node",
            args: ["server.js"],
            disabledTools: ["search", "list"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(kiloMcp.getJson()).toEqual({
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        permission: {
          "my-server_search": "deny",
          "my-server_list": "deny",
        },
      });
    });

    it("should convert both enabledTools and disabledTools to permission keys", async () => {
      const jsonData = {
        mcpServers: {
          "my-server": {
            command: "node",
            args: ["server.js"],
            enabledTools: ["search"],
            disabledTools: ["list"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(kiloMcp.getJson()).toEqual({
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        permission: {
          "my-server_search": "allow",
          "my-server_list": "deny",
        },
      });
    });

    it("should convert enabledTools/disabledTools for multiple servers", async () => {
      const jsonData = {
        mcpServers: {
          "server-a": {
            command: "node",
            args: ["a.js"],
            disabledTools: ["search"],
          },
          "server-b": {
            command: "node",
            args: ["b.js"],
            enabledTools: ["list"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(kiloMcp.getJson()).toEqual({
        mcp: {
          "server-a": {
            type: "local",
            command: ["node", "a.js"],
            enabled: true,
          },
          "server-b": {
            type: "local",
            command: ["node", "b.js"],
            enabled: true,
          },
        },
        permission: {
          "server-a_search": "deny",
          "server-b_list": "allow",
        },
      });
    });

    it("should convert enabledTools/disabledTools for remote servers", async () => {
      const jsonData = {
        mcpServers: {
          "remote-server": {
            type: "sse",
            url: "https://example.com/mcp",
            enabledTools: ["fetch"],
            disabledTools: ["search"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(kiloMcp.getJson()).toEqual({
        mcp: {
          "remote-server": {
            type: "remote",
            url: "https://example.com/mcp",
            enabled: true,
          },
        },
        permission: {
          "remote-server_fetch": "allow",
          "remote-server_search": "deny",
        },
      });
    });

    it("should not include tools key when no enabledTools/disabledTools are specified", async () => {
      const jsonData = {
        mcpServers: {
          "test-server": {
            command: "node",
            args: ["server.js"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(kiloMcp.getJson()).toEqual({
        mcp: {
          "test-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
      });
      expect(kiloMcp.getJson().tools).toBeUndefined();
    });

    it("should replace the filters of managed servers and keep everything else", async () => {
      const existingConfig = {
        mcp: {
          "old-server": {
            type: "local",
            command: ["node", "old.js"],
            enabled: true,
          },
        },
        tools: {
          "old-server_search": false,
          unrelated_tool: true,
        },
        permission: {
          "*": "ask",
          "old-server_list": "allow",
          "new-server_stale": "allow",
          "new-server_saved": { "*": "allow" },
          "new-server_*": "ask",
          other_tool: "deny",
          bash: { "git *": "allow" },
        },
      };
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(existingConfig, null, 2));

      const jsonData = {
        mcpServers: {
          "new-server": {
            command: "node",
            args: ["new.js"],
            disabledTools: ["list"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // The legacy map keeps only what names no managed server.
      expect(kiloMcp.getJson().tools).toEqual({ unrelated_tool: true });
      // Scalar allow/deny keys of managed servers (the canonical ones plus the
      // ones the file's `mcp` block listed) are rebuilt; wildcard keys, "Approve
      // Always" maps, other servers and built-in keys stay.
      expect(kiloMcp.getJson().permission).toEqual({
        "*": "ask",
        "new-server_saved": { "*": "allow" },
        "new-server_*": "ask",
        other_tool: "deny",
        bash: { "git *": "allow" },
        "new-server_list": "deny",
      });
    });

    it("should remove stale filters when new config has no enabledTools/disabledTools", async () => {
      const existingConfig = {
        mcp: {
          "old-server": {
            type: "local",
            command: ["node", "old.js"],
            enabled: true,
          },
        },
        tools: {
          "old-server_search": false,
        },
        permission: {
          "old-server_list": "deny",
        },
      };
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(existingConfig, null, 2));

      const jsonData = {
        mcpServers: {
          "new-server": {
            command: "node",
            args: ["new.js"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const logger = createMockLogger();
      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        logger,
      });

      // Emptied maps are retracted rather than written as `{}`.
      expect(kiloMcp.getJson().tools).toBeUndefined();
      expect(kiloMcp.getJson().permission).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("old-server_list"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("old-server_search"));
    });

    it("should leave Kilo built-in permissions alone for a server whose name prefixes them", async () => {
      await writeFileContent(
        join(testDir, "kilo.json"),
        JSON.stringify({
          permission: {
            external_directory: "deny",
            doom_loop: "deny",
            repo_clone: "deny",
            external_fetch: "deny",
          },
        }),
      );
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            external: { command: "node", args: ["x.js"] },
            doom: { command: "doom" },
            repo: { command: "repo" },
          },
        }),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(kiloMcp.getJson().permission).toEqual({
        external_directory: "deny",
        doom_loop: "deny",
        repo_clone: "deny",
      });
    });

    it("should let a deny win when two servers sanitize to the same key", async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            "a.b": { command: "node", disabledTools: ["x"] },
            a_b: { command: "node", enabledTools: ["x"] },
          },
        }),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(kiloMcp.getJson().permission).toEqual({ a_b_x: "deny" });
    });

    it("should assign an imported key to the server with the longest matching name", () => {
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify({
          mcp: {
            github: { type: "local", command: ["gh"] },
            github_enterprise: { type: "local", command: ["ghe"] },
          },
          permission: { github_list: "allow", github_enterprise_delete: "deny" },
        }),
      });

      const servers = kiloMcp.toRulesyncMcp().getJson().mcpServers;

      expect(servers.github?.enabledTools).toEqual(["list"]);
      expect(servers.github?.disabledTools).toBeUndefined();
      expect(servers.github_enterprise?.disabledTools).toEqual(["delete"]);
    });

    it("should keep a wildcard tool name as a wildcard permission key and read it back", async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { github: { command: "gh", disabledTools: ["*", "delete_?"] } },
        }),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(kiloMcp.getJson().permission).toEqual({
        "github_*": "deny",
        "github_delete_?": "deny",
      });
      const imported = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: kiloMcp.getFileContent(),
      });
      expect(imported.toRulesyncMcp().getJson().mcpServers.github?.disabledTools).toEqual([
        "*",
        "delete_?",
      ]);
    });

    it("should sanitize server and tool names the way Kilo names MCP tools", async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            "my.server": { command: "node", disabledTools: ["do.thing"] },
          },
        }),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(kiloMcp.getJson().permission).toEqual({ my_server_do_thing: "deny" });
      // The sanitized key reads back under the server it was written for.
      expect(kiloMcp.toRulesyncMcp().getJson().mcpServers["my.server"]).toMatchObject({
        disabledTools: ["do_thing"],
      });
    });

    it("should leave a bare permission action untouched when there are no tool filters", async () => {
      await writeFileContent(
        join(testDir, "kilo.json"),
        JSON.stringify({ permission: "allow" }, null, 2),
      );
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: { srv: { command: "node" } } }),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(kiloMcp.getJson().permission).toBe("allow");
      const imported = await KiloMcp.fromFile({ outputRoot: testDir });
      expect(imported.validate()).toEqual({ success: true, error: null });
      expect(imported.toRulesyncMcp().getJson().mcpServers.srv).toBeUndefined();
    });

    it("should keep a bare permission action as the catch-all it stands for", async () => {
      await writeFileContent(
        join(testDir, "kilo.json"),
        JSON.stringify({ permission: "allow" }, null, 2),
      );
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { srv: { command: "node", disabledTools: ["wipe"] } },
        }),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(kiloMcp.getJson().permission).toEqual({ "*": "allow", srv_wipe: "deny" });
    });

    it("should read existing kilo.jsonc file and preserve it", async () => {
      const jsoncContent = `{
  // Existing server configuration
  "mcp": {
    "existingServer": {
      "type": "local",
      "command": ["node", "existing.js"],
      "enabled": true
    }
  }
}`;
      await writeFileContent(join(testDir, "kilo.jsonc"), jsoncContent);

      const jsonData = {
        mcpServers: {
          "new-server": {
            command: "python",
            args: ["new-server.py"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // Should have both the new server from rulesyncMcp and preserve other properties
      const newServer = kiloMcp.getJson().mcp?.["new-server"];
      expect(newServer).toBeDefined();
      expect(newServer).toMatchObject({ type: "local" });
      // Note: existing server is replaced because we're updating mcp section
      // This is expected behavior as we're regenerating the mcp config
    });

    it("should prefer kilo.jsonc over kilo.json when generating from RulesyncMcp", async () => {
      const jsonContent = {
        mcp: {
          "json-server": {
            type: "local",
            command: ["node", "json.js"],
            enabled: true,
          },
        },
      };
      const jsoncContent = `{
  "mcp": {
    "jsonc-server": {
      "type": "local",
      "command": ["node", "jsonc.js"],
      "enabled": true
    }
  }
}`;
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(jsonContent));
      await writeFileContent(join(testDir, "kilo.jsonc"), jsoncContent);

      const rulesyncMcpData = {
        mcpServers: {
          "new-server": {
            command: "python",
            args: ["new-server.py"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(rulesyncMcpData),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // Should use content from jsonc file
      expect(kiloMcp.getRelativeFilePath()).toContain("jsonc");
    });

    it("should create kilo.jsonc as preferred format when no existing files", async () => {
      const rulesyncMcpData = {
        mcpServers: {
          "new-server": {
            command: "python",
            args: ["new-server.py"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(rulesyncMcpData),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // When creating new, should prefer jsonc
      expect(kiloMcp.getRelativeFilePath()).toBe("kilo.jsonc");
    });
  });

  describe("toRulesyncMcp", () => {
    it("should convert to RulesyncMcp with standard format (local -> stdio)", () => {
      const jsonData = {
        mcp: {
          filesystem: {
            type: "local",
            command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
            environment: {},
            enabled: true,
          },
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      expect(rulesyncMcp).toBeInstanceOf(RulesyncMcp);
      // Should convert to standard format: type: "stdio", command: string, args: string[]
      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          filesystem: {
            type: "stdio",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
            env: {},
          },
        },
      });
      expect(rulesyncMcp.getRelativeDirPath()).toBe(RULESYNC_RELATIVE_DIR_PATH);
      expect(rulesyncMcp.getRelativeFilePath()).toBe("mcp.jsonc");
    });

    it("should convert environment to env and preserve outputRoot", () => {
      const jsonData = {
        mcp: {
          "complex-server": {
            type: "local",
            command: ["node", "complex-server.js", "--port", "3000"],
            environment: {
              NODE_ENV: "production",
              DEBUG: "mcp:*",
            },
            enabled: true,
          },
        },
      };
      const kiloMcp = new KiloMcp({
        outputRoot: "/test/dir",
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      expect(rulesyncMcp.getOutputRoot()).toBe("/test/dir");
      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "complex-server": {
            type: "stdio",
            command: "node",
            args: ["complex-server.js", "--port", "3000"],
            env: {
              NODE_ENV: "production",
              DEBUG: "mcp:*",
            },
          },
        },
      });
    });

    it("should handle empty mcp object when converting", () => {
      const jsonData = {
        mcp: {},
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {},
      });
    });

    it("should extract only mcp when converting to RulesyncMcp", () => {
      const jsonData = {
        mcp: {
          "test-server": {
            type: "local",
            command: ["node", "server.js"],
            environment: {},
            enabled: true,
          },
        },
        userSettings: {
          theme: "light",
        },
        version: "2.0.0",
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      const exportedJson = JSON.parse(rulesyncMcp.getFileContent());
      expect(exportedJson).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "test-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            env: {},
          },
        },
      });
      expect((exportedJson as any).userSettings).toBeUndefined();
      expect((exportedJson as any).version).toBeUndefined();
    });

    it("should convert remote type to http (sse is deprecated)", () => {
      const jsonData = {
        mcp: {
          "remote-server": {
            type: "remote",
            url: "https://example.com/mcp",
            headers: {
              Authorization: "Bearer token",
            },
            enabled: true,
          },
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "remote-server": {
            type: "http",
            url: "https://example.com/mcp",
            headers: {
              Authorization: "Bearer token",
            },
          },
        },
      });
    });

    it("should convert disabled servers (enabled: false -> disabled: true)", () => {
      const jsonData = {
        mcp: {
          "disabled-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: false,
          },
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "disabled-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            disabled: true,
          },
        },
      });
    });

    it("should preserve cwd when converting", () => {
      const jsonData = {
        mcp: {
          "cwd-server": {
            type: "local",
            command: ["node", "server.js"],
            cwd: "/custom/path",
            enabled: true,
          },
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "cwd-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            cwd: "/custom/path",
          },
        },
      });
    });

    it("should import a server with an empty command array as one with no transport", () => {
      // Rulesync itself used to write this for a server that named no
      // transport, so it sits in real projects. Throwing took the whole
      // `import` run down — every later feature of it — over one entry with
      // nothing to import.
      const jsonData = {
        mcp: {
          "empty-command-server": {
            type: "local",
            command: [],
            enabled: false,
          },
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
        validate: false,
      });

      const imported = JSON.parse(kiloMcp.toRulesyncMcp().getFileContent());
      // Transport-less, so it lands in the block only Kilo reads.
      expect(imported.mcpServers).toEqual({});
      expect(imported.kilo.mcpServers["empty-command-server"]).toEqual({ disabled: true });
    });

    it.each(["a.b", "a_b"])(
      "should not split sanitized or bare server keys into phantom orphan servers (server=%s)",
      async (serverName) => {
        const fileContent = JSON.stringify({
          mcp: { [serverName]: { type: "local", command: ["node"] } },
          tools: {
            a_b_: false,
            a_b_read: true,
            a_b_delete: false,
            orphan_read: false,
          },
        });
        const kiloMcp = new KiloMcp({
          relativeDirPath: ".",
          relativeFilePath: "kilo.json",
          fileContent,
        });

        const imported = kiloMcp.toRulesyncMcp().getJson();

        expect(imported).toEqual({
          $schema: RULESYNC_MCP_SCHEMA_URL,
          mcpServers: {
            [serverName]: {
              type: "stdio",
              command: "node",
              enabledTools: ["read"],
              disabledTools: ["delete"],
            },
          },
          kilo: { mcpServers: { orphan: { disabledTools: ["read"] } } },
        });

        // The bare key is managed by no server, so generate keeps it in the
        // legacy map; the orphan filter moves to `permission` as usual.
        await writeFileContent(join(testDir, "kilo.json"), fileContent);
        const regenerated = await KiloMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: new RulesyncMcp({
            relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
            relativeFilePath: ".mcp.json",
            fileContent: JSON.stringify(imported),
          }).forTarget({ toolTarget: "kilo" }),
        });
        expect(regenerated.getJson().tools).toEqual({ a_b_: false });
        expect(regenerated.getJson().permission).toMatchObject({ orphan_read: "deny" });
      },
    );

    it("should read permission keys as tool filters, preferring them over the tools map", () => {
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify({
          mcp: { gh: { type: "local", command: ["gh-mcp"], enabled: true } },
          tools: { gh_search: false, gh_list: true },
          permission: {
            "*": "allow",
            gh_search: "allow",
            gh_delete: { "*": "deny" },
            gh_edit: "ask",
            "gh_*": "deny",
            gh_read: { "src/*": "allow" },
            bash: "deny",
          },
        }),
      });

      expect(kiloMcp.toRulesyncMcp().getJson().mcpServers.gh).toEqual({
        type: "stdio",
        command: "gh-mcp",
        // `permission` wins `gh_search`, as in Kilo's own `tools` shim; `ask`,
        // the catch-all and narrower pattern maps are not filters, while the
        // server's own wildcard key is.
        enabledTools: ["search", "list"],
        disabledTools: ["delete", "*"],
      });
    });

    it("should convert tools map to enabledTools per server (strip prefix)", () => {
      const jsonData = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server_search": true,
          "my-server_list": true,
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "my-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            enabledTools: ["search", "list"],
          },
        },
      });
    });

    it("should convert tools map to disabledTools per server (strip prefix)", () => {
      const jsonData = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server_search": false,
          "my-server_list": false,
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "my-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            disabledTools: ["search", "list"],
          },
        },
      });
    });

    it("should convert tools map to both enabledTools and disabledTools per server", () => {
      const jsonData = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server_search": true,
          "my-server_list": false,
          "my-server_read": true,
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "my-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            enabledTools: ["search", "read"],
            disabledTools: ["list"],
          },
        },
      });
    });

    it("should only assign tools to the correct server by prefix", () => {
      const jsonData = {
        mcp: {
          "server-a": {
            type: "local",
            command: ["node", "a.js"],
            enabled: true,
          },
          "server-b": {
            type: "local",
            command: ["node", "b.js"],
            enabled: true,
          },
        },
        tools: {
          "server-a_search": false,
          "server-b_list": true,
          unrelated_tool: false,
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "server-a": {
            type: "stdio",
            command: "node",
            args: ["a.js"],
            disabledTools: ["search"],
          },
          "server-b": {
            type: "stdio",
            command: "node",
            args: ["b.js"],
            enabledTools: ["list"],
          },
        },
        // Named by no entry of `mcp`, so it filters a server another config
        // layer defines: it comes back as a transport-less server under the
        // block only Kilo reads.
        kilo: {
          mcpServers: {
            unrelated: {
              disabledTools: ["tool"],
            },
          },
        },
      });
    });

    it("should handle tools on remote servers", () => {
      const jsonData = {
        mcp: {
          "remote-server": {
            type: "remote",
            url: "https://example.com/mcp",
            enabled: true,
          },
        },
        tools: {
          "remote-server_search": false,
          "remote-server_fetch": true,
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "remote-server": {
            type: "http",
            url: "https://example.com/mcp",
            enabledTools: ["fetch"],
            disabledTools: ["search"],
          },
        },
      });
    });

    it("should not include enabledTools/disabledTools when tools map is empty", () => {
      const jsonData = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {},
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "my-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
          },
        },
      });
    });

    it("should not include enabledTools/disabledTools when no tools key exists", () => {
      const jsonData = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "my-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
          },
        },
      });
    });
  });

  describe("validate", () => {
    it("should return successful validation result", () => {
      const jsonData = {
        mcp: {
          "test-server": {
            type: "local",
            command: ["node", "server.js"],
            environment: {},
            enabled: true,
          },
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
        validate: false, // Skip validation in constructor to test method directly
      });

      const result = kiloMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should always return success (no validation logic implemented)", () => {
      const jsonData = {
        mcp: {},
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
        validate: false,
      });

      const result = kiloMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should return success for complex MCP configuration", () => {
      const jsonData = {
        mcp: {
          filesystem: {
            type: "local",
            command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
            environment: {
              NODE_ENV: "development",
            },
            enabled: true,
          },
          git: {
            type: "local",
            command: ["node", "git-server.js"],
            environment: {},
            enabled: true,
          },
          sqlite: {
            type: "local",
            command: ["python", "sqlite-server.py", "--database", "/path/to/db.sqlite"],
            environment: {
              PYTHONPATH: "/custom/path",
              DEBUG: "true",
            },
            enabled: true,
          },
        },
        globalSettings: {
          timeout: 30000,
          retries: 3,
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
        validate: false,
      });

      const result = kiloMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should return success for configuration with tools map", () => {
      const jsonData = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server_search": true,
          "my-server_list": false,
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
        validate: false,
      });

      const result = kiloMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });
  });

  describe("integration", () => {
    it("should handle complete workflow: fromFile -> toRulesyncMcp -> fromRulesyncMcp", async () => {
      const originalJsonData = {
        mcp: {
          "workflow-server": {
            type: "local",
            command: ["node", "workflow-server.js", "--config", "config.json"],
            environment: {
              NODE_ENV: "test",
            },
            enabled: true,
          },
        },
      };
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(originalJsonData, null, 2));

      // Step 1: Load from file
      const originalKiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
      });

      // Step 2: Convert to RulesyncMcp (now converts to standard format)
      const rulesyncMcp = originalKiloMcp.toRulesyncMcp();

      // Verify RulesyncMcp has standard format
      const rulesyncJson = JSON.parse(rulesyncMcp.getFileContent());
      expect(rulesyncJson.mcpServers["workflow-server"]).toEqual({
        type: "stdio",
        command: "node",
        args: ["workflow-server.js", "--config", "config.json"],
        env: {
          NODE_ENV: "test",
        },
      });

      // Step 3: Create new KiloMcp from RulesyncMcp
      const newKiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // After round-trip, should be back to Kilo format
      expect(newKiloMcp.getJson()).toEqual({
        mcp: {
          "workflow-server": {
            type: "local",
            command: ["node", "workflow-server.js", "--config", "config.json"],
            environment: {
              NODE_ENV: "test",
            },
            enabled: true,
          },
        },
      });
      expect(newKiloMcp.getFilePath()).toBe(join(testDir, "kilo.json"));
    });

    it("should maintain data consistency across transformations", async () => {
      const complexJsonData = {
        mcp: {
          "primary-server": {
            type: "local",
            command: ["node", "primary.js", "--mode", "production"],
            environment: {
              NODE_ENV: "production",
              LOG_LEVEL: "info",
              API_KEY: "secret",
            },
            enabled: true,
          },
          "secondary-server": {
            type: "local",
            command: ["python", "secondary.py", "--workers", "4"],
            environment: {
              PYTHONPATH: "/app/lib",
            },
            enabled: true,
          },
        },
        config: {
          timeout: 60000,
          maxRetries: 5,
          logLevel: "debug",
        },
      };

      // Create KiloMcp
      const kiloMcp = new KiloMcp({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(complexJsonData),
      });

      // Convert to RulesyncMcp
      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      // Verify only mcp is in exported data
      const exportedJson = JSON.parse(rulesyncMcp.getFileContent());
      expect(exportedJson.mcpServers).toBeDefined();
      expect((exportedJson as any).config).toBeUndefined();
    });

    it("should handle complete workflow in global mode", async () => {
      const originalJsonData = {
        mcp: {
          "global-workflow-server": {
            type: "local",
            command: ["node", "global-server.js"],
            environment: {},
            enabled: true,
          },
        },
      };
      await writeFileContent(
        join(testDir, ".config", "kilo", "kilo.json"),
        JSON.stringify(originalJsonData, null, 2),
      );

      // Step 1: Load from global config
      const originalKiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      // Step 2: Convert to RulesyncMcp (now converts to standard format)
      const rulesyncMcp = originalKiloMcp.toRulesyncMcp();

      // Verify RulesyncMcp has standard format
      const rulesyncJson = JSON.parse(rulesyncMcp.getFileContent());
      expect(rulesyncJson.mcpServers["global-workflow-server"]).toEqual({
        type: "stdio",
        command: "node",
        args: ["global-server.js"],
        env: {},
      });

      // Step 3: Create new KiloMcp from RulesyncMcp in global mode
      const newKiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      // After round-trip, should be back to Kilo format
      expect(newKiloMcp.getJson()).toEqual({
        mcp: {
          "global-workflow-server": {
            type: "local",
            command: ["node", "global-server.js"],
            environment: {},
            enabled: true,
          },
        },
      });
      expect(newKiloMcp.getFilePath()).toBe(join(testDir, ".config", "kilo", "kilo.json"));
    });

    it("should round-trip enabledTools/disabledTools through Kilo format", async () => {
      // Start with Kilo format: mcp + legacy tools map
      const originalJsonData = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server_search": true,
          "my-server_list": false,
        },
      };
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(originalJsonData, null, 2));

      // Step 1: Load from file
      const originalKiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
      });

      // Step 2: Convert to RulesyncMcp
      const rulesyncMcp = originalKiloMcp.toRulesyncMcp();

      // Verify RulesyncMcp has enabledTools/disabledTools
      const rulesyncJson = JSON.parse(rulesyncMcp.getFileContent());
      expect(rulesyncJson.mcpServers["my-server"]).toEqual({
        type: "stdio",
        command: "node",
        args: ["server.js"],
        enabledTools: ["search"],
        disabledTools: ["list"],
      });

      // Step 3: Convert back to Kilo format
      const newKiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // After round-trip, the legacy tools map is migrated to permission keys
      expect(newKiloMcp.getJson()).toEqual({
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        permission: {
          "my-server_search": "allow",
          "my-server_list": "deny",
        },
      });
    });

    it("should round-trip enabledTools/disabledTools from rulesync format", async () => {
      // Start with rulesync format
      const rulesyncData = {
        mcpServers: {
          "server-a": {
            command: "node",
            args: ["a.js"],
            enabledTools: ["search", "read"],
            disabledTools: ["write"],
          },
          "server-b": {
            type: "sse",
            url: "https://example.com/mcp",
            disabledTools: ["delete"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(rulesyncData),
      });

      // Step 1: Convert to Kilo
      const kiloMcp = await KiloMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // Verify Kilo format has permission keys
      expect(kiloMcp.getJson().permission).toEqual({
        "server-a_search": "allow",
        "server-a_read": "allow",
        "server-a_write": "deny",
        "server-b_delete": "deny",
      });

      // Step 2: Convert back to rulesync
      const backToRulesync = kiloMcp.toRulesyncMcp();
      const backJson = JSON.parse(backToRulesync.getFileContent());

      expect(backJson.mcpServers["server-a"].enabledTools).toEqual(["search", "read"]);
      expect(backJson.mcpServers["server-a"].disabledTools).toEqual(["write"]);
      expect(backJson.mcpServers["server-b"].disabledTools).toEqual(["delete"]);
    });
  });

  describe("timeout and oauth fields", () => {
    it("should import timeout for local and remote servers (remote -> http)", () => {
      const jsonData = {
        mcp: {
          "local-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
            timeout: 10000,
          },
          "remote-server": {
            type: "remote",
            url: "https://example.com/mcp",
            enabled: true,
            timeout: 15000,
            oauth: {
              clientId: "client-123",
              scope: "read",
              callbackPort: 19876,
            },
          },
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "local-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            timeout: 10000,
          },
          "remote-server": {
            type: "http",
            url: "https://example.com/mcp",
            timeout: 15000,
            oauth: {
              clientId: "client-123",
              scope: "read",
              callbackPort: 19876,
            },
          },
        },
      });
    });

    it("should import oauth: false on remote servers", () => {
      const jsonData = {
        mcp: {
          "remote-server": {
            type: "remote",
            url: "https://example.com/mcp",
            enabled: true,
            oauth: false,
          },
        },
      };
      const kiloMcp = new KiloMcp({
        relativeDirPath: ".",
        relativeFilePath: "kilo.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = kiloMcp.toRulesyncMcp();

      const json = JSON.parse(rulesyncMcp.getFileContent());
      expect(json.mcpServers["remote-server"].oauth).toBe(false);
    });

    it("should round-trip timeout/oauth (import -> export)", async () => {
      const originalJsonData = {
        mcp: {
          "local-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
            timeout: 8000,
          },
          "remote-server": {
            type: "remote",
            url: "https://example.com/mcp",
            enabled: true,
            timeout: 20000,
            oauth: {
              clientId: "abc",
              callbackPort: 12345,
            },
          },
        },
      };
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(originalJsonData, null, 2));

      const originalKiloMcp = await KiloMcp.fromFile({ outputRoot: testDir });
      const rulesyncMcp = originalKiloMcp.toRulesyncMcp();
      const newKiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(newKiloMcp.getJson().mcp).toEqual({
        "local-server": {
          type: "local",
          command: ["node", "server.js"],
          enabled: true,
          timeout: 8000,
        },
        "remote-server": {
          type: "remote",
          url: "https://example.com/mcp",
          enabled: true,
          timeout: 20000,
          oauth: {
            clientId: "abc",
            callbackPort: 12345,
          },
        },
      });
    });

    it("should round-trip timeout/oauth (export -> import) from rulesync format", async () => {
      const rulesyncData = {
        mcpServers: {
          "remote-server": {
            type: "http",
            url: "https://example.com/mcp",
            timeout: 30000,
            oauth: {
              clientId: "xyz",
              scope: "read write",
            },
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(rulesyncData),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(kiloMcp.getJson().mcp).toEqual({
        "remote-server": {
          type: "remote",
          url: "https://example.com/mcp",
          enabled: true,
          timeout: 30000,
          oauth: {
            clientId: "xyz",
            scope: "read write",
          },
        },
      });

      // And back to rulesync (http preserved)
      const backToRulesync = kiloMcp.toRulesyncMcp();
      const backJson = JSON.parse(backToRulesync.getFileContent());
      expect(backJson.mcpServers["remote-server"]).toEqual({
        type: "http",
        url: "https://example.com/mcp",
        timeout: 30000,
        oauth: {
          clientId: "xyz",
          scope: "read write",
        },
      });
    });

    it("should round-trip non-conforming timeout values (negative / float) without throwing", async () => {
      // Kilo documents timeout as a positive integer, but rulesync must preserve
      // whatever is already present. The constructor always parses the config
      // (even on a rules-only run that reads the shared kilo.jsonc), so a stale
      // timeout like -5 or 1.5 must not crash.
      const originalJsonData = {
        mcp: {
          "negative-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
            timeout: -5,
          },
          "float-server": {
            type: "remote",
            url: "https://example.com/mcp",
            enabled: true,
            timeout: 1.5,
          },
        },
      };
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(originalJsonData, null, 2));

      // fromFile parses via the constructor; this must not throw.
      const originalKiloMcp = await KiloMcp.fromFile({ outputRoot: testDir });
      const originalMcp = (originalKiloMcp.getJson().mcp ?? {}) as Record<
        string,
        { timeout?: number }
      >;
      expect(originalMcp["negative-server"]?.timeout).toBe(-5);
      expect(originalMcp["float-server"]?.timeout).toBe(1.5);

      // And the values survive a full round-trip back to Kilo format.
      const rulesyncMcp = originalKiloMcp.toRulesyncMcp();
      const newKiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
      const newMcp = (newKiloMcp.getJson().mcp ?? {}) as Record<string, { timeout?: number }>;
      expect(newMcp["negative-server"]?.timeout).toBe(-5);
      expect(newMcp["float-server"]?.timeout).toBe(1.5);
    });
  });

  describe("fromInstructions", () => {
    it("should preserve an existing mcp/tools block when merging instructions", async () => {
      const existingConfig = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server_search": true,
        },
        $schema: "https://example.com/schema.json",
      };
      await writeFileContent(join(testDir, "kilo.jsonc"), JSON.stringify(existingConfig, null, 2));

      const kiloMcp = await KiloMcp.fromInstructions({
        outputRoot: testDir,
        instructions: [".kilo/rules/overview.md"],
      });
      if (kiloMcp === null) throw new Error("expected a registrar result");

      const json = kiloMcp.getJson();
      expect(json.mcp).toEqual(existingConfig.mcp);
      expect(json.tools).toEqual(existingConfig.tools);
      expect((json as any).$schema).toBe("https://example.com/schema.json");
      expect(json.instructions).toEqual([".kilo/rules/overview.md"]);
    });

    it("should own the managed rules entries and preserve user entries verbatim", async () => {
      const existingConfig = {
        // The stale a.md entry (its rule was deleted) must not accumulate;
        // the user's own docs/style.md passes through verbatim.
        instructions: [".kilo/rules/b.md", ".kilo/rules/a.md", "docs/style.md"],
      };
      await writeFileContent(join(testDir, "kilo.jsonc"), JSON.stringify(existingConfig, null, 2));

      const kiloMcp = await KiloMcp.fromInstructions({
        outputRoot: testDir,
        instructions: [".kilo/rules/b.md", ".kilo/rules/c.md"],
      });
      if (kiloMcp === null) throw new Error("expected a registrar result");

      expect(kiloMcp.getJson().instructions).toEqual([
        ".kilo/rules/b.md",
        ".kilo/rules/c.md",
        "docs/style.md",
      ]);
    });

    it("should create kilo.jsonc with instructions when no config exists", async () => {
      const kiloMcp = await KiloMcp.fromInstructions({
        outputRoot: testDir,
        instructions: [".kilo/rules/overview.md"],
      });
      if (kiloMcp === null) throw new Error("expected a registrar result");

      expect(kiloMcp.getRelativeFilePath()).toBe("kilo.jsonc");
      expect(kiloMcp.getJson().instructions).toEqual([".kilo/rules/overview.md"]);
    });
  });

  describe("instructions preservation on MCP write", () => {
    it("should preserve an existing instructions key when writing mcp", async () => {
      const existingConfig = {
        instructions: [".kilo/rules/overview.md"],
      };
      await writeFileContent(join(testDir, "kilo.jsonc"), JSON.stringify(existingConfig, null, 2));

      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            "new-server": { command: "node", args: ["server.js"] },
          },
        }),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      const json = kiloMcp.getJson();
      expect(json.instructions).toEqual([".kilo/rules/overview.md"]);
      expect(json.mcp).toEqual({
        "new-server": {
          type: "local",
          command: ["node", "server.js"],
          enabled: true,
        },
      });
    });

    it("should preserve an existing skills config key when writing mcp", async () => {
      const existingConfig = {
        skills: {
          paths: ["~/my-skills", "relative/skills"],
          urls: ["https://example.com/.well-known/skills/"],
        },
      };
      await writeFileContent(join(testDir, "kilo.jsonc"), JSON.stringify(existingConfig, null, 2));

      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            "new-server": { command: "node", args: ["server.js"] },
          },
        }),
      });

      const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect((kiloMcp.getJson() as { skills?: unknown }).skills).toEqual({
        paths: ["~/my-skills", "relative/skills"],
        urls: ["https://example.com/.well-known/skills/"],
      });
    });
  });

  describe("error handling", () => {
    it("should handle missing files by returning default empty mcp", async () => {
      // When both jsonc and json are missing, should return default mcp
      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
      });

      expect(kiloMcp.getJson().mcp).toEqual({});
    });

    it("should handle missing files in global mode by returning default empty mcp", async () => {
      // When global files don't exist, should return default mcp
      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      expect(kiloMcp.getJson().mcp).toEqual({});
    });

    it("should handle null mcp in existing file", async () => {
      const jsonData = {
        mcp: null,
      };
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(jsonData));

      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
      });

      expect(kiloMcp.getJson().mcp).toEqual({});
    });

    it("should handle undefined mcp in existing file", async () => {
      const jsonData = {
        otherProperty: "value",
      };
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(jsonData));

      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
      });

      expect(kiloMcp.getJson().mcp).toEqual({});
      expect((kiloMcp.getJson() as any).otherProperty).toBe("value");
    });

    it("should read an empty file as an empty config", async () => {
      await writeFileContent(join(testDir, "kilo.json"), "");

      const imported = await KiloMcp.fromFile({ outputRoot: testDir });

      expect(imported.getJson()).toEqual({ mcp: {} });
    });

    it("should read a file with only whitespace as an empty config", async () => {
      await writeFileContent(join(testDir, "kilo.json"), "   \n\t  ");

      const imported = await KiloMcp.fromFile({ outputRoot: testDir });

      expect(imported.getJson()).toEqual({ mcp: {} });
    });

    it("should read kilo.jsonc file with comments", async () => {
      const jsoncContent = `{
  // This is a comment
  "mcp": {
    "exampleServer": {
      "type": "local",
      "command": ["npx", "example"],
      "enabled": true
    }
  }
}`;
      await writeFileContent(join(testDir, "kilo.jsonc"), jsoncContent);

      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
      });

      const exampleServer = kiloMcp.getJson().mcp?.exampleServer;
      expect(exampleServer).toMatchObject({ type: "local", command: ["npx", "example"] });
    });

    it("should prefer kilo.jsonc over kilo.json when both exist", async () => {
      const jsonContent = {
        mcp: {
          fromJson: {
            type: "local",
            command: ["json"],
            enabled: true,
          },
        },
      };
      const jsoncContent = `{
  "mcp": {
    "fromJsonc": {
      "type": "local",
      "command": ["jsonc"],
      "enabled": true
    }
  }
}`;
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(jsonContent));
      await writeFileContent(join(testDir, "kilo.jsonc"), jsoncContent);

      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
      });

      expect(kiloMcp.getJson().mcp?.fromJsonc).toBeDefined();
      expect(kiloMcp.getJson().mcp?.fromJson).toBeUndefined();
    });

    it("should fall back to kilo.json when kilo.jsonc does not exist", async () => {
      const jsonContent = {
        mcp: {
          fromJson: {
            type: "local",
            command: ["json"],
            enabled: true,
          },
        },
      };
      await writeFileContent(join(testDir, "kilo.json"), JSON.stringify(jsonContent));

      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
      });

      expect(kiloMcp.getJson().mcp?.fromJson).toBeDefined();
    });

    it("should read kilo.jsonc in global mode", async () => {
      const jsoncContent = `{
  "mcp": {
    "globalServer": {
      "type": "local",
      "command": ["npx", "global"],
      "enabled": true
    }
  }
}`;
      await writeFileContent(join(testDir, ".config", "kilo", "kilo.jsonc"), jsoncContent);

      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      expect(kiloMcp.getJson().mcp?.globalServer).toBeDefined();
    });

    it("should prefer kilo.jsonc over kilo.json in global mode", async () => {
      const jsonContent = {
        mcp: {
          fromJson: {
            type: "local",
            command: ["json"],
            enabled: true,
          },
        },
      };
      const jsoncContent = `{
  "mcp": {
    "fromJsonc": {
      "type": "local",
      "command": ["jsonc"],
      "enabled": true
    }
  }
}`;
      await writeFileContent(
        join(testDir, ".config", "kilo", "kilo.json"),
        JSON.stringify(jsonContent),
      );
      await writeFileContent(join(testDir, ".config", "kilo", "kilo.jsonc"), jsoncContent);

      const kiloMcp = await KiloMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      expect(kiloMcp.getJson().mcp?.fromJsonc).toBeDefined();
      expect(kiloMcp.getJson().mcp?.fromJson).toBeUndefined();
    });
  });
});

describe("KiloMcp toggle entries", () => {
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

  it("accepts a bare { enabled: false } entry instead of failing the whole run", () => {
    // `kilo.jsonc` is the file the rules feature writes too, so rejecting this
    // documented form aborted every `--targets kilo` run, not just MCP.
    const kiloMcp = new KiloMcp({
      relativeDirPath: ".",
      relativeFilePath: "kilo.jsonc",
      fileContent: JSON.stringify({ mcp: { toggled: { enabled: false } } }),
    });

    const imported = JSON.parse(kiloMcp.toRulesyncMcp().getFileContent());
    // No transport of its own: it names a server another config layer defines,
    // so only its disabled state crosses over, under the Kilo-only block —
    // nothing else can express a server with no transport.
    expect(imported.kilo.mcpServers.toggled).toEqual({ disabled: true });
  });

  it("writes a toggle entry back as a toggle, not a local server that cannot start", async () => {
    // `{type: "local", command: []}` would shadow the definition the other
    // layer holds with one that cannot start, and re-importing it threw.
    const rulesyncMcp = new RulesyncMcp({
      relativeDirPath: ".rulesync",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({
        mcpServers: { toggled: { disabled: true }, on: { disabled: false } },
      }),
    });

    const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
    const written = JSON.parse(kiloMcp.getFileContent()).mcp;

    expect(written).toEqual({ toggled: { enabled: false }, on: { enabled: true } });
  });

  it("refuses to switch on a transport-less server the config never enabled", async () => {
    // A toggle overrides the layer that defines the server, so writing
    // `enabled: true` for a server that states nothing would turn back on what
    // the user switched off in the global config or a marketplace.
    const mockLogger = { warn: vi.fn() } as unknown as Logger;
    const rulesyncMcp = new RulesyncMcp({
      relativeDirPath: ".rulesync",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({ mcpServers: { ghost: {} } }),
    });

    const kiloMcp = await KiloMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      logger: mockLogger,
    });

    expect(JSON.parse(kiloMcp.getFileContent()).mcp).toBeUndefined();
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('skipping "ghost"'));
  });

  it("round-trips a toggle entry through generate and back", async () => {
    const kiloMcp = new KiloMcp({
      relativeDirPath: ".",
      relativeFilePath: "kilo.jsonc",
      fileContent: JSON.stringify({ mcp: { toggled: { enabled: false } } }),
    });

    const roundTripped = await KiloMcp.fromRulesyncMcp({
      outputRoot: testDir,
      // Resolved the way the processor resolves it, so the Kilo-only block is
      // overlaid on the shared servers.
      rulesyncMcp: kiloMcp.toRulesyncMcp().forTarget({ toolTarget: "kilo" }),
    });

    expect(JSON.parse(roundTripped.getFileContent()).mcp).toEqual({
      toggled: { enabled: false },
    });
  });

  it("writes a server carrying only httpUrl as remote, not as an empty local one", async () => {
    // The shape the Gemini CLI adapter imports. Written as a local server with
    // an empty command, Kilo could not start it and this adapter threw reading
    // it back — the same failure the toggle fix was about.
    const rulesyncMcp = new RulesyncMcp({
      relativeDirPath: ".rulesync",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({
        mcpServers: { gemini: { httpUrl: "https://example.com/mcp" } },
      }),
    });

    const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

    expect(JSON.parse(kiloMcp.getFileContent()).mcp.gemini).toEqual({
      type: "remote",
      url: "https://example.com/mcp",
      enabled: true,
    });
  });

  it("still rejects a malformed server that happens to carry enabled", () => {
    // The toggle arm refuses any entry carrying a transport key, so it cannot
    // absorb this: a string `command` would otherwise be read character by
    // character and written back that way.
    expect(
      () =>
        new KiloMcp({
          relativeDirPath: ".",
          relativeFilePath: "kilo.jsonc",
          fileContent: JSON.stringify({
            mcp: { broken: { type: "local", command: "npx -y foo", enabled: true } },
          }),
        }),
    ).toThrow();
  });

  it("imports an enabled toggle as an explicitly enabled server", () => {
    // `disabled: false` rather than nothing: the write side only emits a
    // toggle for a server whose enabled state the config states outright.
    const kiloMcp = new KiloMcp({
      relativeDirPath: ".",
      relativeFilePath: "kilo.jsonc",
      fileContent: JSON.stringify({ mcp: { toggled: { enabled: true } } }),
    });

    const imported = JSON.parse(kiloMcp.toRulesyncMcp().getFileContent());
    expect(imported.kilo.mcpServers.toggled).toEqual({ disabled: false });
  });

  it("warns when a transport-less server carries fields a toggle cannot keep", async () => {
    const mockLogger = { warn: vi.fn() } as unknown as Logger;
    const rulesyncMcp = new RulesyncMcp({
      relativeDirPath: ".rulesync",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({
        mcpServers: { half: { disabled: false, args: ["--port", "1"], env: { TOKEN: "x" } } },
      }),
    });

    const kiloMcp = await KiloMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      logger: mockLogger,
    });

    expect(JSON.parse(kiloMcp.getFileContent()).mcp.half).toEqual({ enabled: true });
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining("args, env"));
  });

  it("accepts a toggle entry carrying a key this adapter does not know", () => {
    // Kilo keeps adding per-server keys, and `kilo.jsonc` is also where the
    // rules feature writes. A toggle arm that rejected unknown keys would abort
    // the whole `--targets kilo` run over one key added upstream.
    const kiloMcp = new KiloMcp({
      relativeDirPath: ".",
      relativeFilePath: "kilo.jsonc",
      fileContent: JSON.stringify({
        mcp: { toggled: { enabled: false, source: "marketplace" } },
      }),
    });

    const imported = JSON.parse(kiloMcp.toRulesyncMcp().getFileContent());
    expect(imported.kilo.mcpServers.toggled).toEqual({ disabled: true });
  });

  it("still rejects a broken remote entry whose only surviving key is a header", () => {
    // No transport key, but `headers` and `oauth` belong to a remote server.
    // Read as a toggle, the next generate would write back `{enabled: true}`
    // and take the Authorization header and the OAuth secrets with it.
    expect(
      () =>
        new KiloMcp({
          relativeDirPath: ".",
          relativeFilePath: "kilo.jsonc",
          fileContent: JSON.stringify({
            mcp: {
              broken: {
                enabled: true,
                headers: { Authorization: "Bearer token" },
                oauth: { clientId: "id" },
              },
            },
          }),
        }),
    ).toThrow();
  });

  it("leaves the toggle already in the file alone when the config states nothing", async () => {
    // Rewriting `mcp` whole means dropping the entry switches the server back
    // on just as surely as writing `enabled: true` would.
    const jsonDir = join(testDir, ".");
    await writeFileContent(
      join(jsonDir, "kilo.jsonc"),
      JSON.stringify({ mcp: { marketplace: { enabled: false } } }),
    );
    const rulesyncMcp = new RulesyncMcp({
      relativeDirPath: ".rulesync",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({ mcpServers: { marketplace: {} } }),
    });

    const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

    expect(JSON.parse(kiloMcp.getFileContent()).mcp).toEqual({ marketplace: { enabled: false } });
  });

  it("keeps a transport-less server out of the map every other tool writes", async () => {
    // Written to .mcp.json or .cursor/mcp.json, an entry with no command and no
    // url is a server none of those tools can start.
    const kiloMcp = new KiloMcp({
      relativeDirPath: ".",
      relativeFilePath: "kilo.jsonc",
      fileContent: JSON.stringify({
        mcp: {
          toggled: { enabled: false },
          real: { type: "local", command: ["npx", "srv"], enabled: true },
        },
        tools: { ghost_delete: false },
      }),
    });

    const imported = JSON.parse(kiloMcp.toRulesyncMcp().getFileContent());

    expect(Object.keys(imported.mcpServers)).toEqual(["real"]);
    expect(imported.kilo.mcpServers).toEqual({
      toggled: { disabled: true },
      ghost: { disabledTools: ["delete"] },
    });
  });

  it("keeps a toggle even when a sibling entry in the file is malformed", async () => {
    // The file is read entry by entry: one server this adapter cannot parse
    // must not decide that every other server stays switched on.
    await writeFileContent(
      join(testDir, "kilo.jsonc"),
      JSON.stringify({
        mcp: {
          marketplace: { enabled: false },
          handwritten: { type: "local", command: "npx -y srv" },
        },
      }),
    );
    const rulesyncMcp = new RulesyncMcp({
      relativeDirPath: ".rulesync",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({ mcpServers: { marketplace: {} } }),
    });

    const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

    expect(JSON.parse(kiloMcp.getFileContent()).mcp).toEqual({ marketplace: { enabled: false } });
  });

  it("does not mistake a server named after an Object.prototype member for a toggle", async () => {
    // `toString` reaches this adapter (only the prototype-pollution keys are
    // stripped upstream), and looking it up on the map of existing entries
    // without an own-property check would answer with a function.
    const mockLogger = { warn: vi.fn() } as unknown as Logger;
    const rulesyncMcp = new RulesyncMcp({
      relativeDirPath: ".rulesync",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({ mcpServers: { toString: {} } }),
    });

    const kiloMcp = await KiloMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      logger: mockLogger,
    });

    expect(JSON.parse(kiloMcp.getFileContent()).mcp).toBeUndefined();
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('skipping "toString"'));
  });

  it("keeps the tool filters of a transport-less server it does not write", async () => {
    // Kilo's MCP tool permission keys are keyed by server name and reach
    // servers `mcp` does not list, so a filter switching off a dangerous tool
    // of a server another layer defines must outlive the entry.
    const rulesyncMcp = new RulesyncMcp({
      relativeDirPath: ".rulesync",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({
        mcpServers: {
          gh: { disabledTools: ["delete_repo"] },
          broken: { type: "stdio", disabledTools: ["wipe"] },
        },
      }),
    });

    const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
    const written = JSON.parse(kiloMcp.getFileContent());

    expect(written.mcp).toBeUndefined();
    // Both survive: the keys are independent of `mcp`, so dropping a filter
    // with the entry would re-enable a tool on whichever layer defines the server.
    expect(written.permission).toEqual({ gh_delete_repo: "deny", broken_wipe: "deny" });
  });

  it("drops an enabled server that older Rulesync versions wrote with no command", async () => {
    const kiloMcp = new KiloMcp({
      relativeDirPath: ".",
      relativeFilePath: "kilo.jsonc",
      fileContent: JSON.stringify({
        mcp: { legacy: { type: "local", command: [], enabled: true } },
      }),
    });

    const roundTripped = await KiloMcp.fromRulesyncMcp({
      outputRoot: testDir,
      // Resolved the way the processor resolves it, so the Kilo-only block is
      // overlaid on the shared servers.
      rulesyncMcp: kiloMcp.toRulesyncMcp().forTarget({ toolTarget: "kilo" }),
    });

    expect(JSON.parse(roundTripped.getFileContent()).mcp).toBeUndefined();
  });

  it("skips a server that names a transport it cannot reach", async () => {
    // `{type: "stdio"}` with no command used to be written as
    // `{type: "local", command: []}`: impossible for Kilo to start, and this adapter
    // threw on reading it back, so generate succeeded and the next import died.
    const mockLogger = { warn: vi.fn() } as unknown as Logger;
    const rulesyncMcp = new RulesyncMcp({
      relativeDirPath: ".rulesync",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({
        mcpServers: {
          headless: { type: "stdio", enabledTools: ["a"] },
          noUrl: { type: "http" },
          // `args[0]` must not become element 0 of Kilo's `command` array.
          argsOnly: { type: "stdio", args: ["-y", "git-mcp"] },
          fine: { command: "npx" },
        },
      }),
    });

    const kiloMcp = await KiloMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      logger: mockLogger,
    });
    const written = JSON.parse(kiloMcp.getFileContent());

    expect(Object.keys(written.mcp)).toEqual(["fine"]);
    // The filters of a skipped server stay: the keys reach servers `mcp` does
    // not list, so they are not this entry's to take away.
    expect(written.permission).toEqual({ headless_a: "allow" });
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('skipping "headless"'));
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('skipping "noUrl"'));
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('skipping "argsOnly"'));
  });
  it("keeps the comments of an existing kilo.jsonc when regenerating", async () => {
    const commented = [
      "{",
      "  // Why this project pins its own server list.",
      '  "mcp": { "stale": { "type": "local", "command": ["node", "old.js"] } }',
      "}",
    ].join("\n");
    await writeFileContent(join(testDir, "kilo.jsonc"), commented);
    const rulesyncMcp = new RulesyncMcp({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({ mcpServers: { fresh: { command: "node" } } }),
    });

    const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

    expect(kiloMcp.getFileContent()).toContain("// Why this project pins its own server list.");
    expect(Object.keys(kiloMcp.getJson().mcp ?? {})).toEqual(["fresh"]);
    expect(kiloMcp.validate().success).toBe(true);
  });
});

describe("KiloMcp env var references", () => {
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

  const rulesyncMcpWithRefs = () =>
    new RulesyncMcp({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({
        mcpServers: {
          local: {
            command: "node",
            args: ["server.js"],
            env: { API_KEY: "${MY_API_KEY}", PAIR: "${A}-${B}", DEBUG: "true" },
          },
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer ${API_TOKEN}" },
          },
          plain: { command: "plain-server" },
        },
      }),
    });

  it("converts ${VAR} to Kilo's {env:VAR} in global mode", async () => {
    const mockLogger = { warn: vi.fn() } as unknown as Logger;
    const kiloMcp = await KiloMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: rulesyncMcpWithRefs(),
      global: true,
      logger: mockLogger,
    });
    const mcp = JSON.parse(kiloMcp.getFileContent()).mcp;

    expect(mcp.local.environment).toEqual({
      API_KEY: "{env:MY_API_KEY}",
      PAIR: "{env:A}-{env:B}",
      DEBUG: "true",
    });
    expect(mcp.remote.headers).toEqual({ Authorization: "Bearer {env:API_TOKEN}" });
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it("does not convert ${VAR} in project mode, keeping it literal with a warning", async () => {
    // Kilo treats a project config as untrusted: any `{env:` makes it drop the
    // whole file, or the server when it is in MCP headers.
    const mockLogger = { warn: vi.fn() } as unknown as Logger;
    const kiloMcp = await KiloMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: rulesyncMcpWithRefs(),
      logger: mockLogger,
    });
    const content = kiloMcp.getFileContent();
    const mcp = JSON.parse(content).mcp;

    expect(content).not.toContain("{env:");
    expect(mcp.local.environment.API_KEY).toBe("${MY_API_KEY}");
    expect(mcp.remote.headers.Authorization).toBe("Bearer ${API_TOKEN}");
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('"local", "remote"'));
    expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining('"plain"'));
  });

  it("skips a server already carrying {env: in project mode instead of breaking the config", async () => {
    // Kilo rejects any `{env:` in a project JSON config, Cursor's `${env:VAR}`
    // included, and would drop the whole shared `kilo.jsonc` with it.
    const mockLogger = { warn: vi.fn() } as unknown as Logger;
    const rulesyncMcp = new RulesyncMcp({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({
        mcpServers: {
          cursorStyle: { command: "node", env: { KEY: "${env:MY_KEY}" } },
          urlRef: { type: "http", url: "https://example.com/{env:TENANT}/mcp" },
          plain: { command: "plain-server" },
        },
      }),
    });

    const kiloMcp = await KiloMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      logger: mockLogger,
    });
    const content = kiloMcp.getFileContent();

    expect(content).not.toContain("{env:");
    expect(Object.keys(JSON.parse(content).mcp)).toEqual(["plain"]);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('skipping "cursorStyle"'));
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('skipping "urlRef"'));
  });

  it("keeps a toggle in project mode even when its dropped fields carry {env:", async () => {
    // A toggle keeps only `enabled`, so the dropped `env` cannot reach the file;
    // skipping it would switch back on a server another layer disabled.
    const rulesyncMcp = new RulesyncMcp({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({
        mcpServers: { toggled: { disabled: true, env: { KEY: "${env:MY_KEY}" } } },
      }),
    });

    const kiloMcp = await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

    expect(JSON.parse(kiloMcp.getFileContent()).mcp).toEqual({ toggled: { enabled: false } });
  });

  it("does not warn in project mode when no server uses env var references", async () => {
    const mockLogger = { warn: vi.fn() } as unknown as Logger;
    const rulesyncMcp = new RulesyncMcp({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({
        mcpServers: { plain: { command: "plain-server", env: { DEBUG: "true" } } },
      }),
    });

    await KiloMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, logger: mockLogger });

    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it("maps Kilo's {env:VAR} back to ${VAR} on import, leaving ${env:VAR} untouched", () => {
    const kiloMcp = new KiloMcp({
      relativeDirPath: join(".config", "kilo"),
      relativeFilePath: "kilo.jsonc",
      fileContent: JSON.stringify({
        mcp: {
          local: {
            type: "local",
            command: ["node", "server.js"],
            environment: { API_KEY: "{env:MY_API_KEY}", CURSOR_STYLE: "${env:MY_KEY}" },
          },
          remote: {
            type: "remote",
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer {env:API_TOKEN}" },
          },
        },
      }),
    });

    const imported = JSON.parse(kiloMcp.toRulesyncMcp().getFileContent());

    expect(imported.mcpServers.local.env).toEqual({
      API_KEY: "${MY_API_KEY}",
      CURSOR_STYLE: "${env:MY_KEY}",
    });
    expect(imported.mcpServers.remote.headers).toEqual({ Authorization: "Bearer ${API_TOKEN}" });
  });
});

describe("KiloMcp retraction (issue #2562)", () => {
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

  it("retracts mcp when no server is left, keeping unrelated keys", async () => {
    await writeFileContent(
      join(testDir, "kilo.json"),
      JSON.stringify({ other: 1, mcp: { old: { type: "local", command: ["old"] } } }),
    );
    const mcp = await KiloMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: new RulesyncMcp({
        relativeDirPath: ".rulesync",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      }),
    });

    expect(JSON.parse(mcp.getFileContent())).toEqual({ other: 1 });
  });
});
