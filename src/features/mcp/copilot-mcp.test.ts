import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_MCP_SCHEMA_URL,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { parseJsonc } from "../../utils/jsonc.js";
import { CopilotMcp } from "./copilot-mcp.js";
import { CopilotcliMcp } from "./copilotcli-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("CopilotMcp", () => {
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

  describe("constructor", () => {
    it("should create instance with default parameters", () => {
      const validJsonContent = JSON.stringify({
        servers: {
          "@anthropic-ai/mcp-server-filesystem": {
            command: "npx",
            args: ["-y", "@anthropic-ai/mcp-server-filesystem", "/workspace"],
          },
        },
      });

      const copilotMcp = new CopilotMcp({
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
        fileContent: validJsonContent,
      });

      expect(copilotMcp).toBeInstanceOf(CopilotMcp);
      expect(copilotMcp.getRelativeDirPath()).toBe(".vscode");
      expect(copilotMcp.getRelativeFilePath()).toBe("mcp.json");
      expect(copilotMcp.getFileContent()).toBe(validJsonContent);
    });

    it("should create instance with custom outputRoot", () => {
      const validJsonContent = JSON.stringify({
        servers: {},
      });

      const copilotMcp = new CopilotMcp({
        outputRoot: "/custom/path",
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
        fileContent: validJsonContent,
      });

      expect(copilotMcp.getFilePath()).toBe("/custom/path/.vscode/mcp.json");
    });

    it("should parse JSON content correctly", () => {
      const jsonData = {
        servers: {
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

      const copilotMcp = new CopilotMcp({
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
        fileContent: validJsonContent,
      });

      expect(copilotMcp.getJson()).toEqual(jsonData);
    });

    it("should handle empty JSON object", () => {
      const emptyJsonContent = JSON.stringify({});

      const copilotMcp = new CopilotMcp({
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
        fileContent: emptyJsonContent,
      });

      expect(copilotMcp.getJson()).toEqual({});
    });

    it("should validate content by default", () => {
      const validJsonContent = JSON.stringify({
        servers: {},
      });

      expect(() => {
        const _instance = new CopilotMcp({
          relativeDirPath: ".vscode",
          relativeFilePath: "mcp.json",
          fileContent: validJsonContent,
        });
      }).not.toThrow();
    });

    it("should skip validation when validate is false", () => {
      const validJsonContent = JSON.stringify({
        servers: {},
      });

      expect(() => {
        const _instance = new CopilotMcp({
          relativeDirPath: ".vscode",
          relativeFilePath: "mcp.json",
          fileContent: validJsonContent,
          validate: false,
        });
      }).not.toThrow();
    });

    it("should throw error for invalid JSON content", () => {
      const invalidJsonContent = "{ invalid json }";

      expect(() => {
        const _instance = new CopilotMcp({
          relativeDirPath: ".vscode",
          relativeFilePath: "mcp.json",
          fileContent: invalidJsonContent,
        });
      }).toThrow();
    });
  });

  describe("fromFile", () => {
    it("should create instance from file with default parameters", async () => {
      const vscodeDir = join(testDir, ".vscode");
      await ensureDir(vscodeDir);

      const jsonData = {
        servers: {
          filesystem: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", testDir],
          },
        },
      };
      await writeFileContent(join(vscodeDir, "mcp.json"), JSON.stringify(jsonData, null, 2));

      const copilotMcp = await CopilotMcp.fromFile({
        outputRoot: testDir,
      });

      expect(copilotMcp).toBeInstanceOf(CopilotMcp);
      expect(copilotMcp.getJson()).toEqual(jsonData);
      expect(copilotMcp.getFilePath()).toBe(join(testDir, ".vscode/mcp.json"));
    });

    it("should create instance from file with custom outputRoot", async () => {
      const customDir = join(testDir, "custom");
      const vscodeDir = join(customDir, ".vscode");
      await ensureDir(vscodeDir);

      const jsonData = {
        servers: {
          git: {
            command: "node",
            args: ["git-server.js"],
          },
        },
      };
      await writeFileContent(join(vscodeDir, "mcp.json"), JSON.stringify(jsonData));

      const copilotMcp = await CopilotMcp.fromFile({
        outputRoot: customDir,
      });

      expect(copilotMcp.getFilePath()).toBe(join(customDir, ".vscode/mcp.json"));
      expect(copilotMcp.getJson()).toEqual(jsonData);
    });

    it("should handle validation when validate is true", async () => {
      const vscodeDir = join(testDir, ".vscode");
      await ensureDir(vscodeDir);

      const jsonData = {
        servers: {
          "valid-server": {
            command: "node",
            args: ["server.js"],
          },
        },
      };
      await writeFileContent(join(vscodeDir, "mcp.json"), JSON.stringify(jsonData));

      const copilotMcp = await CopilotMcp.fromFile({
        outputRoot: testDir,
        validate: true,
      });

      expect(copilotMcp.getJson()).toEqual(jsonData);
    });

    it("should skip validation when validate is false", async () => {
      const vscodeDir = join(testDir, ".vscode");
      await ensureDir(vscodeDir);

      const jsonData = {
        servers: {},
      };
      await writeFileContent(join(vscodeDir, "mcp.json"), JSON.stringify(jsonData));

      const copilotMcp = await CopilotMcp.fromFile({
        outputRoot: testDir,
        validate: false,
      });

      expect(copilotMcp.getJson()).toEqual(jsonData);
    });

    it("should throw error if file does not exist", async () => {
      await expect(
        CopilotMcp.fromFile({
          outputRoot: testDir,
        }),
      ).rejects.toThrow();
    });
  });

  describe("fromRulesyncMcp", () => {
    it("should convert mcpServers key to servers key", async () => {
      const inputMcpServers = {
        "test-server": {
          command: "node",
          args: ["test-server.js"],
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({
        rulesyncMcp,
      });

      expect(copilotMcp).toBeInstanceOf(CopilotMcp);
      // Output should have servers key, not mcpServers
      expect(copilotMcp.getJson()).toEqual({ servers: inputMcpServers });
      expect(copilotMcp.getJson()).not.toHaveProperty("mcpServers");
      expect(copilotMcp.getRelativeDirPath()).toBe(".vscode");
      expect(copilotMcp.getRelativeFilePath()).toBe("mcp.json");
    });

    it("should create instance from RulesyncMcp with custom outputRoot", async () => {
      const inputMcpServers = {
        "custom-server": {
          command: "python",
          args: ["server.py"],
          env: {
            PYTHONPATH: "/custom/path",
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: "/custom/base",
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({
        outputRoot: "/target/dir",
        rulesyncMcp,
      });

      expect(copilotMcp.getFilePath()).toBe("/target/dir/.vscode/mcp.json");
      // Output should have servers key
      expect(copilotMcp.getJson()).toEqual({ servers: inputMcpServers });
    });

    it("should handle validation when validate is true", async () => {
      const inputMcpServers = {
        "validated-server": {
          command: "node",
          args: ["validated-server.js"],
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({
        rulesyncMcp,
        validate: true,
      });

      expect(copilotMcp.getJson()).toEqual({ servers: inputMcpServers });
    });

    it("should skip validation when validate is false", async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({
        rulesyncMcp,
        validate: false,
      });

      expect(copilotMcp.getJson()).toEqual({});
    });

    it("should handle empty mcpServers object", async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({
        rulesyncMcp,
      });

      expect(copilotMcp.getJson()).toEqual({});
    });
  });

  describe("preserving the rest of mcp.json", () => {
    it("keeps the inputs and sandbox sections and any unknown top-level key", async () => {
      await writeFileContent(
        join(testDir, ".vscode", "mcp.json"),
        JSON.stringify({
          inputs: [{ id: "api-key", type: "promptString", password: true }],
          sandbox: { filesystem: { read: ["${workspaceFolder}"] } },
          servers: { stale: { command: "gone" } },
          unknownFutureSection: { keep: true },
        }),
      );

      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: { fresh: { command: "node" } } }),
      });

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
      const json = JSON.parse(copilotMcp.getFileContent());

      expect(json.inputs).toEqual([{ id: "api-key", type: "promptString", password: true }]);
      expect(json.sandbox).toEqual({ filesystem: { read: ["${workspaceFolder}"] } });
      expect(json.unknownFutureSection).toEqual({ keep: true });
      // `servers` is the only section rulesync owns, so it is replaced.
      expect(json.servers).toEqual({ fresh: { command: "node" } });
    });

    it("retracts servers when no managed server is left, keeping inputs and sandbox", async () => {
      await writeFileContent(
        join(testDir, ".vscode", "mcp.json"),
        JSON.stringify({
          inputs: [{ id: "api-key", type: "promptString", password: true }],
          sandbox: { filesystem: { read: ["${workspaceFolder}"] } },
          servers: { stale: { command: "gone" } },
        }),
      );

      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(JSON.parse(copilotMcp.getFileContent())).toEqual({
        inputs: [{ id: "api-key", type: "promptString", password: true }],
        sandbox: { filesystem: { read: ["${workspaceFolder}"] } },
      });
    });

    it("refuses to overwrite an mcp.json it could not parse", async () => {
      await writeFileContent(join(testDir, ".vscode", "mcp.json"), "{ not json");

      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      await expect(
        CopilotMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp }),
      ).rejects.toThrow("Failed to parse shared config");
    });

    it("reads the JSONC form VS Code's own scaffold writes", async () => {
      await writeFileContent(
        join(testDir, ".vscode", "mcp.json"),
        [
          "// For more info, visit https://aka.ms/vscode-add-mcp",
          "{",
          '  "inputs": [{ "id": "api-key", "type": "promptString" }],',
          '  "servers": {},',
          "}",
        ].join("\n"),
      );

      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: { fresh: { command: "node" } } }),
      });

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
      const content = copilotMcp.getFileContent();
      const json = parseJsonc(content) as Record<string, unknown>;

      expect(json.inputs).toEqual([{ id: "api-key", type: "promptString" }]);
      expect(json.servers).toEqual({ fresh: { command: "node" } });
      // The scaffold's comment survives the write-back — the file stays JSONC.
      expect(content).toContain("// For more info, visit https://aka.ms/vscode-add-mcp");
    });
  });

  describe("toRulesyncMcp", () => {
    it("should convert servers key to mcpServers key", () => {
      const inputServers = {
        filesystem: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        },
      };
      const copilotMcp = new CopilotMcp({
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ servers: inputServers }),
      });

      const rulesyncMcp = copilotMcp.toRulesyncMcp();

      expect(rulesyncMcp).toBeInstanceOf(RulesyncMcp);
      // Output should have mcpServers key, not servers
      expect(rulesyncMcp.getJson()).toEqual({
        mcpServers: inputServers,
        $schema: RULESYNC_MCP_SCHEMA_URL,
      });
      expect(rulesyncMcp.getRelativeDirPath()).toBe(RULESYNC_RELATIVE_DIR_PATH);
      expect(rulesyncMcp.getRelativeFilePath()).toBe("mcp.jsonc");
    });

    it("should preserve server data when converting to RulesyncMcp", () => {
      const inputServers = {
        "complex-server": {
          command: "node",
          args: ["complex-server.js", "--port", "3000"],
          env: {
            NODE_ENV: "production",
            DEBUG: "mcp:*",
          },
        },
        "another-server": {
          command: "python",
          args: ["another-server.py"],
        },
      };
      const copilotMcp = new CopilotMcp({
        outputRoot: "/test/dir",
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ servers: inputServers }),
      });

      const rulesyncMcp = copilotMcp.toRulesyncMcp();

      expect(rulesyncMcp.getOutputRoot()).toBe("/test/dir");
      expect(rulesyncMcp.getJson()).toEqual({
        mcpServers: inputServers,
        $schema: RULESYNC_MCP_SCHEMA_URL,
      });
    });

    it("should handle empty servers object when converting", () => {
      const copilotMcp = new CopilotMcp({
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ servers: {} }),
      });

      const rulesyncMcp = copilotMcp.toRulesyncMcp();

      expect(rulesyncMcp.getJson()).toEqual({
        mcpServers: {},
        $schema: RULESYNC_MCP_SCHEMA_URL,
      });
    });

    it("should handle missing servers key", () => {
      const copilotMcp = new CopilotMcp({
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({}),
      });

      const rulesyncMcp = copilotMcp.toRulesyncMcp();

      expect(rulesyncMcp.getJson()).toEqual({
        mcpServers: {},
        $schema: RULESYNC_MCP_SCHEMA_URL,
      });
    });
  });

  describe("environment variable references", () => {
    it("should write canonical ${VAR} as ${env:VAR} in env and headers", async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            local: {
              command: "node",
              args: ["server.js"],
              env: { API_KEY: "${SERVICE_API_KEY}", URL: "https://${HOST}:${PORT}", DEBUG: "true" },
            },
            remote: {
              type: "http",
              url: "https://example.com/mcp",
              headers: { Authorization: "Bearer ${SERVICE_API_KEY}" },
            },
          },
        }),
      });

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
      const servers = copilotMcp.getJson().servers;

      expect(servers?.local?.env).toEqual({
        API_KEY: "${env:SERVICE_API_KEY}",
        URL: "https://${env:HOST}:${env:PORT}",
        DEBUG: "true",
      });
      expect(servers?.remote?.headers).toEqual({
        Authorization: "Bearer ${env:SERVICE_API_KEY}",
      });
    });

    it("should leave ${env:VAR}, ${input:id} and ${VAR:-default} untouched when writing", async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            local: {
              command: "node",
              env: { A: "${env:ALREADY}", B: "${input:api-key}", C: "${WITH:-fallback}" },
            },
          },
        }),
      });

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(copilotMcp.getJson().servers?.local?.env).toEqual({
        A: "${env:ALREADY}",
        B: "${input:api-key}",
        C: "${WITH:-fallback}",
      });
    });

    it("should warn about ${VAR:-default} references when writing", async () => {
      const logger = createMockLogger();
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            withDefault: { command: "node", env: { LEVEL: "${LOG_LEVEL:-info}" } },
            plain: { command: "node", env: { KEY: "${KEY}" } },
          },
        }),
      });

      await CopilotMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, logger });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("withDefault"));
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("plain"));
    });

    it("should import number and null env values without throwing", () => {
      // VS Code documents env values as strings, numbers, or null.
      const copilotMcp = new CopilotMcp({
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          servers: {
            local: { command: "node", env: { PORT: 8080, UNSET: null, KEY: "${env:KEY}" } },
          },
        }),
      });

      const json = copilotMcp.toRulesyncMcp().getJson() as {
        mcpServers: Record<string, { env?: Record<string, unknown> }>;
      };

      expect(json.mcpServers.local?.env).toEqual({ PORT: 8080, UNSET: null, KEY: "${KEY}" });
    });

    it("should map ${env:VAR} back to canonical ${VAR} on import", () => {
      const copilotMcp = new CopilotMcp({
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          servers: {
            local: {
              command: "node",
              env: { API_KEY: "${env:SERVICE_API_KEY}", PROMPTED: "${input:api-key}" },
            },
            remote: {
              type: "http",
              url: "https://example.com/mcp",
              headers: { Authorization: "Bearer ${env:SERVICE_API_KEY}" },
            },
          },
        }),
      });

      const json = copilotMcp.toRulesyncMcp().getJson() as {
        mcpServers: Record<
          string,
          { env?: Record<string, string>; headers?: Record<string, string> }
        >;
      };

      expect(json.mcpServers.local?.env).toEqual({
        API_KEY: "${SERVICE_API_KEY}",
        PROMPTED: "${input:api-key}",
      });
      expect(json.mcpServers.remote?.headers).toEqual({
        Authorization: "Bearer ${SERVICE_API_KEY}",
      });
    });
  });

  describe("global scope (~/.copilot/mcp-config.json)", () => {
    const rulesyncMcpOf = (mcpServers: Record<string, unknown>) =>
      new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers }),
      });

    it("uses the portable user file shared with copilotcli", () => {
      expect(CopilotMcp.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
      });
      expect(CopilotMcp.getSettablePaths({ global: true })).toEqual(
        CopilotcliMcp.getSettablePaths({ global: true }),
      );
      expect(CopilotMcp.getSettablePaths()).toEqual({
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
      });
    });

    it("writes the same mcpServers content as copilotcli, keeping ${VAR} and enabledTools", async () => {
      const mcpServers = {
        github: {
          command: "gh-mcp",
          env: { TOKEN: "${GH_TOKEN}", MODE: "${MODE:-ro}" },
          enabledTools: ["create_issue"],
        },
        remote: { url: "https://mcp.example.com/mcp" },
      };
      const logger = createMockLogger();

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf(mcpServers),
        global: true,
        logger,
      });
      const copilotcliMcp = await CopilotcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf(mcpServers),
        global: true,
      });

      expect(copilotMcp.getFileContent()).toBe(copilotcliMcp.getFileContent());
      expect(JSON.parse(copilotMcp.getFileContent())).toEqual({
        mcpServers: {
          github: {
            type: "stdio",
            command: "gh-mcp",
            env: { TOKEN: "${GH_TOKEN}", MODE: "${MODE:-ro}" },
            tools: ["create_issue"],
          },
          remote: { type: "http", url: "https://mcp.example.com/mcp" },
        },
      });
      expect(copilotMcp.getRelativeDirPath()).toBe(".copilot");
      expect(copilotMcp.getRelativeFilePath()).toBe("mcp-config.json");
      // The portable file supports `${VAR:-default}`, so nothing to warn about.
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("keeps the other top-level keys of an existing mcp-config.json", async () => {
      await ensureDir(join(testDir, ".copilot"));
      await writeFileContent(
        join(testDir, ".copilot", "mcp-config.json"),
        JSON.stringify({ mcpServers: { old: { command: "old" } }, custom: { keep: true } }),
      );

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf({ fresh: { command: "fresh" } }),
        global: true,
      });

      expect(JSON.parse(copilotMcp.getFileContent())).toEqual({
        mcpServers: { fresh: { type: "stdio", command: "fresh" } },
        custom: { keep: true },
      });
    });

    it("warns about servers in the existing file that the canonical config does not declare", async () => {
      await ensureDir(join(testDir, ".copilot"));
      await writeFileContent(
        join(testDir, ".copilot", "mcp-config.json"),
        JSON.stringify({
          mcpServers: { handAdded: { command: "hand" }, kept: { command: "old" } },
        }),
      );
      const logger = createMockLogger();

      await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf({ kept: { command: "new" } }),
        global: true,
        logger,
      });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('the sources do not declare: "handAdded".'),
      );
    });

    it("keeps undeclared servers, without a warning, under preserveUnownedMcpServers", async () => {
      await ensureDir(join(testDir, ".copilot"));
      await writeFileContent(
        join(testDir, ".copilot", "mcp-config.json"),
        JSON.stringify({
          mcpServers: { handAdded: { command: "hand" }, kept: { command: "old" } },
        }),
      );
      const logger = createMockLogger();

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf({ kept: { command: "new" } }),
        global: true,
        logger,
        preserveUnowned: true,
      });

      // The declared server wins over the file's copy; the undeclared one stays.
      expect(JSON.parse(copilotMcp.getFileContent()).mcpServers).toEqual({
        handAdded: { command: "hand" },
        kept: { type: "stdio", command: "new" },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("never keeps the file's copy of a declared server it skips under preserveUnownedMcpServers", async () => {
      await ensureDir(join(testDir, ".copilot"));
      await writeFileContent(
        join(testDir, ".copilot", "mcp-config.json"),
        JSON.stringify({ mcpServers: { off: { type: "stdio", command: "off" } } }),
      );
      // An unparsable settings file blocks the off switch, so the disabled
      // server is skipped; its runnable copy on disk must not survive.
      await writeFileContent(join(testDir, ".copilot", "settings.json"), "{ not json");

      const copilotMcp = await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf({ off: { command: "off", disabled: true } }),
        global: true,
        logger: createMockLogger(),
        preserveUnowned: true,
      });

      expect(JSON.parse(copilotMcp.getFileContent()).mcpServers).toEqual({});
    });

    it("does not warn when every existing server is still declared", async () => {
      await ensureDir(join(testDir, ".copilot"));
      await writeFileContent(
        join(testDir, ".copilot", "mcp-config.json"),
        JSON.stringify({ mcpServers: { kept: { command: "old" } } }),
      );
      const logger = createMockLogger();

      await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf({ kept: { command: "new" } }),
        global: true,
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("is never deletable at global scope", () => {
      const global = CopilotMcp.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        global: true,
      });
      const project = CopilotMcp.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
      });

      expect(global.isDeletable()).toBe(false);
      expect(project.isDeletable()).toBe(true);
    });

    it("switches a disabled server off through ~/.copilot/settings.json", async () => {
      const files = await CopilotMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: rulesyncMcpOf({ off: { command: "off", disabled: true } }),
      });

      expect(files).toHaveLength(1);
      expect(files[0]?.getRelativeDirPath()).toBe(".copilot");
      expect(files[0]?.getRelativeFilePath()).toBe("settings.json");
      expect(JSON.parse(files[0]!.getFileContent())).toEqual({ disabledMcpServers: ["off"] });
      expect(files[0]?.isDeletable()).toBe(false);
    });

    it("writes no auxiliary file at project scope", async () => {
      const files = await CopilotMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf({ off: { command: "off", disabled: true } }),
      });

      expect(files).toEqual([]);
    });

    it("declares the settings file as an extra shared write path at global scope only", () => {
      expect(CopilotMcp.getExtraSharedWritePaths({ global: true })).toEqual([
        { relativeDirPath: ".copilot", relativeFilePath: "settings.json" },
      ]);
      expect(CopilotMcp.getExtraSharedWritePaths()).toEqual([]);
    });

    it("imports the file, overlaying the disabled toggle and mapping tools back", async () => {
      await ensureDir(join(testDir, ".copilot"));
      await writeFileContent(
        join(testDir, ".copilot", "mcp-config.json"),
        JSON.stringify({
          mcpServers: {
            github: { type: "stdio", command: "gh-mcp", tools: ["create_issue"] },
            off: { type: "stdio", command: "off" },
          },
        }),
      );
      await writeFileContent(
        join(testDir, ".copilot", "settings.json"),
        JSON.stringify({ disabledMcpServers: ["off"] }),
      );

      const copilotMcp = await CopilotMcp.fromFile({ outputRoot: testDir, global: true });
      const imported = JSON.parse(copilotMcp.toRulesyncMcp().getFileContent());

      expect(copilotMcp.getRelativeDirPath()).toBe(".copilot");
      expect(imported.mcpServers).toEqual({
        github: { command: "gh-mcp", enabledTools: ["create_issue"] },
        off: { command: "off", disabled: true },
      });
    });
  });

  describe("validate", () => {
    it("should return successful validation result", () => {
      const jsonData = {
        servers: {
          "test-server": {
            command: "node",
            args: ["server.js"],
          },
        },
      };
      const copilotMcp = new CopilotMcp({
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify(jsonData),
        validate: false, // Skip validation in constructor to test method directly
      });

      const result = copilotMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should always return success (no validation logic implemented)", () => {
      const jsonData = {
        servers: {},
      };
      const copilotMcp = new CopilotMcp({
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify(jsonData),
        validate: false,
      });

      const result = copilotMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should return success for complex MCP configuration", () => {
      const jsonData = {
        servers: {
          filesystem: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
            env: {
              NODE_ENV: "development",
            },
          },
          git: {
            command: "node",
            args: ["git-server.js"],
          },
          sqlite: {
            command: "python",
            args: ["sqlite-server.py", "--database", "/path/to/db.sqlite"],
            env: {
              PYTHONPATH: "/custom/path",
              DEBUG: "true",
            },
          },
        },
        globalSettings: {
          timeout: 30000,
          retries: 3,
        },
      };
      const copilotMcp = new CopilotMcp({
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify(jsonData),
        validate: false,
      });

      const result = copilotMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });
  });

  describe("integration", () => {
    it("should handle complete workflow: fromFile -> toRulesyncMcp -> fromRulesyncMcp", async () => {
      const vscodeDir = join(testDir, ".vscode");
      await ensureDir(vscodeDir);

      const originalServers = {
        "workflow-server": {
          command: "node",
          args: ["workflow-server.js", "--config", "config.json"],
          env: {
            NODE_ENV: "test",
          },
        },
      };
      await writeFileContent(
        join(vscodeDir, "mcp.json"),
        JSON.stringify({ servers: originalServers }, null, 2),
      );

      // Step 1: Load from file (has servers key)
      const originalCopilotMcp = await CopilotMcp.fromFile({
        outputRoot: testDir,
      });
      expect(originalCopilotMcp.getJson()).toEqual({ servers: originalServers });

      // Step 2: Convert to RulesyncMcp (should have mcpServers key)
      const rulesyncMcp = originalCopilotMcp.toRulesyncMcp();
      expect(rulesyncMcp.getJson()).toEqual({
        mcpServers: originalServers,
        $schema: RULESYNC_MCP_SCHEMA_URL,
      });

      // Step 3: Create new CopilotMcp from RulesyncMcp (should have servers key again)
      const newCopilotMcp = await CopilotMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // Verify data integrity - servers key is preserved through round-trip
      expect(newCopilotMcp.getJson()).toEqual({ servers: originalServers });
      expect(newCopilotMcp.getFilePath()).toBe(join(testDir, ".vscode/mcp.json"));
    });

    it("should maintain data consistency across transformations", async () => {
      const originalServers = {
        "primary-server": {
          command: "node",
          args: ["primary.js", "--mode", "production"],
          env: {
            NODE_ENV: "production",
            LOG_LEVEL: "info",
            API_KEY: "secret",
          },
        },
        "secondary-server": {
          command: "python",
          args: ["secondary.py", "--workers", "4"],
          env: {
            PYTHONPATH: "/app/lib",
          },
        },
      };

      // Create CopilotMcp with servers key
      const copilotMcp = new CopilotMcp({
        outputRoot: "/project",
        relativeDirPath: ".vscode",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ servers: originalServers }),
      });

      // Convert to RulesyncMcp and back
      const rulesyncMcp = copilotMcp.toRulesyncMcp();
      // RulesyncMcp should have mcpServers key
      expect(rulesyncMcp.getJson()).toEqual({
        mcpServers: originalServers,
        $schema: RULESYNC_MCP_SCHEMA_URL,
      });

      const newCopilotMcp = await CopilotMcp.fromRulesyncMcp({
        outputRoot: "/project",
        rulesyncMcp,
      });

      // Verify all data is preserved with servers key
      expect(newCopilotMcp.getJson()).toEqual({ servers: originalServers });
      expect(newCopilotMcp.getFilePath()).toBe("/project/.vscode/mcp.json");
    });
  });
});
