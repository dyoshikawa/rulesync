import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_MCP_FILE_NAME,
  RULESYNC_MCP_SCHEMA_URL,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, removeFile, writeFileContent } from "../../utils/file.js";
import { fallbackLogger, type Logger } from "../../utils/logger.js";
import { ClaudecodeMcp } from "./claudecode-mcp.js";
import {
  CopilotcliMcp,
  CopilotcliMcpSettings,
  dropOidcImportedFromOtherTools,
  warnCopilotcliOidcNotWritten,
  warnIfCopilotcliMcpShadowed,
} from "./copilotcli-mcp.js";
import { McpProcessor } from "./mcp-processor.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("CopilotcliMcp", () => {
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
        mcpServers: {
          filesystem: {
            type: "stdio",
            command: "npx",
            args: ["-y", "@anthropic-ai/mcp-server-filesystem", join(testDir, "workspace")],
          },
        },
      });

      const copilotCliMcp = new CopilotcliMcp({
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        fileContent: validJsonContent,
      });

      expect(copilotCliMcp).toBeInstanceOf(CopilotcliMcp);
      expect(copilotCliMcp.getRelativeDirPath()).toBe(".copilot");
      expect(copilotCliMcp.getRelativeFilePath()).toBe("mcp-config.json");
      expect(copilotCliMcp.getFileContent()).toBe(validJsonContent);
    });

    it("should create instance with custom outputRoot", () => {
      const validJsonContent = JSON.stringify({
        mcpServers: {},
      });

      const copilotCliMcp = new CopilotcliMcp({
        outputRoot: join(testDir, "custom"),
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        fileContent: validJsonContent,
      });

      // Use path.join for cross-platform compatibility
      expect(copilotCliMcp.getFilePath()).toContain("custom");
      expect(copilotCliMcp.getFilePath()).toContain(".copilot");
      expect(copilotCliMcp.getFilePath()).toContain("mcp-config.json");
    });

    it("should parse JSON content correctly", () => {
      const jsonData = {
        mcpServers: {
          "test-server": {
            type: "stdio" as const,
            command: "node",
            args: ["server.js"],
            env: {
              NODE_ENV: "development",
            },
          },
        },
      };
      const validJsonContent = JSON.stringify(jsonData);

      const copilotCliMcp = new CopilotcliMcp({
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        fileContent: validJsonContent,
      });

      expect(copilotCliMcp.getJson()).toEqual(jsonData);
    });

    it("should handle empty JSON object", () => {
      const emptyJsonContent = JSON.stringify({});

      const copilotCliMcp = new CopilotcliMcp({
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        fileContent: emptyJsonContent,
      });

      expect(copilotCliMcp.getJson()).toEqual({});
    });

    it("should throw error for invalid JSON content", () => {
      const invalidJsonContent = "{ invalid json }";

      expect(() => {
        const _instance = new CopilotcliMcp({
          relativeDirPath: ".copilot",
          relativeFilePath: "mcp-config.json",
          fileContent: invalidJsonContent,
        });
      }).toThrow();
    });
  });

  describe("getSettablePaths", () => {
    it("should return the project workspace MCP path for project mode", () => {
      const paths = CopilotcliMcp.getSettablePaths({ global: false });

      expect(paths.relativeDirPath).toBe(".github");
      expect(paths.relativeFilePath).toBe("mcp.json");
    });

    it("should return correct paths for global mode", () => {
      const paths = CopilotcliMcp.getSettablePaths({ global: true });

      expect(paths.relativeDirPath).toBe(".copilot");
      expect(paths.relativeFilePath).toBe("mcp-config.json");
    });

    it("should default to project workspace MCP path when global is not specified", () => {
      const paths = CopilotcliMcp.getSettablePaths();

      expect(paths.relativeDirPath).toBe(".github");
      expect(paths.relativeFilePath).toBe("mcp.json");
    });
  });

  describe("fromFile", () => {
    it("should create instance from the project workspace file with default parameters", async () => {
      const githubDir = join(testDir, ".github");
      await ensureDir(githubDir);

      const jsonData = {
        mcpServers: {
          filesystem: {
            type: "stdio" as const,
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", testDir],
          },
        },
      };
      await writeFileContent(join(githubDir, "mcp.json"), JSON.stringify(jsonData, null, 2));

      const copilotCliMcp = await CopilotcliMcp.fromFile({
        outputRoot: testDir,
      });

      expect(copilotCliMcp).toBeInstanceOf(CopilotcliMcp);
      expect(copilotCliMcp.getJson()).toEqual(jsonData);
      expect(copilotCliMcp.getFilePath()).toBe(join(testDir, ".github/mcp.json"));
    });

    it("should create instance from file with custom outputRoot", async () => {
      const customDir = join(testDir, "custom");
      const githubDir = join(customDir, ".github");
      await ensureDir(githubDir);

      const jsonData = {
        mcpServers: {
          git: {
            type: "stdio" as const,
            command: "node",
            args: ["git-server.js"],
          },
        },
      };
      await writeFileContent(join(githubDir, "mcp.json"), JSON.stringify(jsonData));

      const copilotCliMcp = await CopilotcliMcp.fromFile({
        outputRoot: customDir,
      });

      expect(copilotCliMcp.getFilePath()).toBe(join(customDir, ".github/mcp.json"));
      expect(copilotCliMcp.getJson()).toEqual(jsonData);
    });

    it("should return default empty config if file does not exist", async () => {
      const copilotCliMcp = await CopilotcliMcp.fromFile({
        outputRoot: testDir,
      });

      expect(copilotCliMcp.getJson()).toEqual({ mcpServers: {} });
    });

    it("should handle global mode", async () => {
      const copilotDir = join(testDir, ".copilot");
      await ensureDir(copilotDir);

      const jsonData = {
        mcpServers: {
          "global-server": {
            type: "stdio" as const,
            command: "npx",
            args: ["global-server"],
          },
        },
      };
      await writeFileContent(
        join(copilotDir, "mcp-config.json"),
        JSON.stringify(jsonData, null, 2),
      );

      const copilotCliMcp = await CopilotcliMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      expect(copilotCliMcp.getJson()).toEqual(jsonData);
      // Verify global mode via isDeletable (returns false for global mode)
      expect(copilotCliMcp.isDeletable()).toBe(false);
    });
  });

  describe("fromRulesyncMcp", () => {
    describe("preserveUnownedMcpServers", () => {
      const seed = async (dir: string, file: string) => {
        await ensureDir(join(testDir, dir));
        await writeFileContent(
          join(testDir, dir, file),
          JSON.stringify({ mcpServers: { handAdded: { type: "stdio", command: "hand" } } }),
        );
      };
      const rulesyncMcp = () =>
        new RulesyncMcp({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "mcp.json",
          fileContent: JSON.stringify({ mcpServers: { managed: { command: "m" } } }),
        });

      it("keeps undeclared servers of the global mcp-config.json", async () => {
        await seed(".copilot", "mcp-config.json");

        const mcp = await CopilotcliMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: rulesyncMcp(),
          global: true,
          preserveUnowned: true,
        });

        expect(Object.keys(JSON.parse(mcp.getFileContent()).mcpServers)).toEqual([
          "handAdded",
          "managed",
        ]);
      });

      it("still replaces the whole map without the option", async () => {
        await seed(".copilot", "mcp-config.json");

        const mcp = await CopilotcliMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: rulesyncMcp(),
          global: true,
        });

        expect(Object.keys(JSON.parse(mcp.getFileContent()).mcpServers)).toEqual(["managed"]);
      });

      it("does not apply to the rulesync-managed project .github/mcp.json", async () => {
        await seed(".github", "mcp.json");

        const mcp = await CopilotcliMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: rulesyncMcp(),
          preserveUnowned: true,
        });

        expect(Object.keys(JSON.parse(mcp.getFileContent()).mcpServers)).toEqual(["managed"]);
      });
    });

    it("should convert mcpServers key and add type field", async () => {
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

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        rulesyncMcp,
      });

      expect(copilotCliMcp).toBeInstanceOf(CopilotcliMcp);
      // Output should have mcpServers key with type field added
      expect(copilotCliMcp.getJson()).toEqual({
        mcpServers: {
          "test-server": {
            type: "stdio",
            command: "node",
            args: ["test-server.js"],
          },
        },
      });
      expect(copilotCliMcp.getRelativeDirPath()).toBe(".github");
      expect(copilotCliMcp.getRelativeFilePath()).toBe("mcp.json");
    });

    it("should write the global config to .copilot/mcp-config.json in global mode", async () => {
      const inputMcpServers = {
        "global-server": {
          command: "npx",
          args: ["global-mcp-server"],
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      expect(copilotCliMcp.getFilePath()).toBe(join(testDir, ".copilot/mcp-config.json"));
    });

    it("should write the project workspace config to .github/mcp.json in project mode", async () => {
      const inputMcpServers = {
        "project-server": {
          command: "npx",
          args: ["project-mcp-server"],
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(copilotCliMcp.getFilePath()).toBe(join(testDir, ".github/mcp.json"));
      expect(copilotCliMcp.getJson()).toEqual({
        mcpServers: {
          "project-server": {
            type: "stdio",
            command: "npx",
            args: ["project-mcp-server"],
          },
        },
      });
    });

    it("should preserve env field when converting", async () => {
      const inputMcpServers = {
        "custom-server": {
          command: "python",
          args: ["server.py"],
          env: {
            PYTHONPATH: join(testDir, "custom"),
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const targetDir = join(testDir, "target");
      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        outputRoot: targetDir,
        rulesyncMcp,
      });

      expect(copilotCliMcp.getFilePath()).toContain("target");
      expect(copilotCliMcp.getJson()).toEqual({
        mcpServers: {
          "custom-server": {
            type: "stdio",
            command: "python",
            args: ["server.py"],
            env: {
              PYTHONPATH: join(testDir, "custom"),
            },
          },
        },
      });
    });

    it("should handle empty mcpServers object", async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        rulesyncMcp,
      });

      expect(copilotCliMcp.getJson()).toEqual({ mcpServers: {} });
    });

    it("should handle global mode", async () => {
      const inputMcpServers = {
        "global-server": {
          command: "npx",
          args: ["global-mcp-server"],
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      // Verify global mode via isDeletable (returns false for global mode)
      expect(copilotCliMcp.isDeletable()).toBe(false);
      expect(copilotCliMcp.getJson()).toEqual({
        mcpServers: {
          "global-server": {
            type: "stdio",
            command: "npx",
            args: ["global-mcp-server"],
          },
        },
      });
    });

    it("should skip a server that declares no transport instead of failing the run", async () => {
      // The shape a Kilo `{"enabled": false}` toggle imports as. Copilot CLI
      // cannot express a server it does not define, and throwing here would
      // abort every other target of the same `generate`.
      const mockLogger = { warn: vi.fn() } as unknown as Logger;
      const inputMcpServers = {
        "no-transport-server": {
          disabled: true,
        },
        "real-server": {
          command: "npx",
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        rulesyncMcp,
        logger: mockLogger,
      });

      expect(Object.keys(copilotCliMcp.getJson().mcpServers ?? {})).toEqual(["real-server"]);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('skipping "no-transport-server"'),
      );
    });

    it("should write a server that states only a url as an http server", async () => {
      // It used to resolve to stdio and be rejected for missing a command,
      // which is not what an entry carrying a url and headers is.
      const inputMcpServers = {
        "url-only": {
          url: "http://localhost:3000/mcp",
          headers: {
            Authorization: "Bearer test-token",
          },
          unknown_field: "value",
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({ rulesyncMcp });

      expect(copilotCliMcp.getJson().mcpServers!["url-only"]).toEqual({
        ...inputMcpServers["url-only"],
        type: "http",
      });
    });

    it("should handle command as array and merge remaining elements into args", async () => {
      const inputMcpServers = {
        "array-command-server": {
          command: ["npx", "-y", "@anthropic-ai/mcp-server-filesystem"],
          args: [join(testDir, "workspace")],
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        rulesyncMcp,
      });

      expect(copilotCliMcp.getJson()).toEqual({
        mcpServers: {
          "array-command-server": {
            type: "stdio",
            command: "npx",
            args: ["-y", "@anthropic-ai/mcp-server-filesystem", join(testDir, "workspace")],
          },
        },
      });
    });

    it("should preserve http and sse servers without requiring command", async () => {
      const inputMcpServers = {
        "http-server": {
          type: "http" as const,
          url: "http://localhost:3000/mcp",
          headers: {
            Authorization: "Bearer token",
          },
          tools: ["search"],
        },
        "sse-server": {
          type: "sse" as const,
          url: "http://localhost:4000/sse",
          headers: {
            "X-Test": "true",
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        rulesyncMcp,
      });

      expect(copilotCliMcp.getJson()).toEqual({
        mcpServers: inputMcpServers,
      });
    });

    it("should preserve transport-based remote servers and add type field", async () => {
      const inputMcpServers = {
        "http-server": {
          transport: "http" as const,
          url: "http://localhost:3000/mcp",
          headers: {
            Authorization: "Bearer token",
          },
        },
        "sse-server": {
          transport: "sse" as const,
          url: "http://localhost:4000/sse",
          headers: {
            "X-Test": "true",
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        rulesyncMcp,
      });

      expect(copilotCliMcp.getJson()).toEqual({
        mcpServers: {
          "http-server": {
            type: "http",
            ...inputMcpServers["http-server"],
          },
          "sse-server": {
            type: "sse",
            ...inputMcpServers["sse-server"],
          },
        },
      });
    });

    it("should skip a remote server that has no url or httpUrl", async () => {
      // One entry with nothing to connect to must not take the whole generate
      // run — every other target and feature of it — down with it.
      const mockLogger = { warn: vi.fn() } as unknown as Logger;
      const inputMcpServers = {
        "remote-server": {
          type: "http" as const,
          headers: {
            Authorization: "Bearer token",
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        rulesyncMcp,
        logger: mockLogger,
      });

      expect(copilotCliMcp.getJson().mcpServers).toEqual({});
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('skipping "remote-server"'),
      );
    });

    it("should normalize httpUrl to url and resolve streamable-http to http", async () => {
      // Copilot CLI reads `url`; `httpUrl` is a canonical-only alias, so a
      // server carrying just that used to resolve to stdio and be rejected for
      // having no command.
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            "httpurl-only": { httpUrl: "https://example.com/mcp" },
            streamable: { type: "streamable-http", url: "https://example.com/s" },
          },
        }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({ rulesyncMcp });

      expect(copilotCliMcp.getJson().mcpServers).toEqual({
        "httpurl-only": { type: "http", url: "https://example.com/mcp" },
        streamable: { type: "http", url: "https://example.com/s" },
      });
    });

    it("should skip a wss:// server that names no transport, in any letter case", async () => {
      const mockLogger = { warn: vi.fn() } as unknown as Logger;
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            bare: { url: "wss://example.com/mcp" },
            upperCase: { httpUrl: "WSS://example.com/mcp" },
          },
        }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        rulesyncMcp,
        logger: mockLogger,
      });

      // Written as `http`, the url scheme would sit under a transport Copilot
      // CLI speaks HTTP to.
      expect(copilotCliMcp.getJson().mcpServers).toEqual({});
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('skipping "bare"'));
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('skipping "upperCase"'));
    });

    it("should keep the httpUrl alias out of a stdio server too", async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { odd: { type: "stdio", command: "node", httpUrl: "https://example.com" } },
        }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({ rulesyncMcp });

      expect(copilotCliMcp.getJson().mcpServers!.odd).toEqual({
        type: "stdio",
        command: "node",
      });
    });

    it("should skip a WebSocket server, which Copilot CLI has no transport for", async () => {
      const mockLogger = { warn: vi.fn() } as unknown as Logger;
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { socket: { type: "ws", url: "wss://example.com/mcp" } },
        }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        rulesyncMcp,
        logger: mockLogger,
      });

      expect(copilotCliMcp.getJson().mcpServers).toEqual({});
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('skipping "socket"'));
    });

    it("should skip a local server that has no command", async () => {
      const mockLogger = { warn: vi.fn() } as unknown as Logger;
      const inputMcpServers = {
        "local-server": {
          type: "local" as const,
          cwd: testDir,
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        rulesyncMcp,
        logger: mockLogger,
      });

      expect(copilotCliMcp.getJson().mcpServers).toEqual({});
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('skipping "local-server"'),
      );
    });

    it("should skip a local server that carries only args instead of promoting args[0]", async () => {
      const mockLogger = { warn: vi.fn() } as unknown as Logger;
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { "args-only": { type: "local", args: ["-y", "git-mcp"] } },
        }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        rulesyncMcp,
        logger: mockLogger,
      });

      expect(copilotCliMcp.getJson().mcpServers).toEqual({});
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('skipping "args-only"'));
    });

    it("should preserve existing non-stdio type when converting", async () => {
      const inputMcpServers = {
        "typed-server": {
          type: "http" as const,
          command: "node",
          args: ["server.js"],
          url: "http://localhost:3000/mcp",
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        rulesyncMcp,
      });

      expect(copilotCliMcp.getJson()).toEqual({
        mcpServers: inputMcpServers,
      });
    });
  });

  describe("toRulesyncMcp", () => {
    it("should convert mcpServers key and remove type field", () => {
      const inputMcpServers = {
        filesystem: {
          type: "stdio" as const,
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", join(testDir, "tmp")],
        },
      };
      const copilotCliMcp = new CopilotcliMcp({
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const rulesyncMcp = copilotCliMcp.toRulesyncMcp();

      expect(rulesyncMcp).toBeInstanceOf(RulesyncMcp);
      // Output should have mcpServers key without type field
      expect(rulesyncMcp.getJson()).toEqual({
        mcpServers: {
          filesystem: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", join(testDir, "tmp")],
          },
        },
        $schema: RULESYNC_MCP_SCHEMA_URL,
      });
      expect(rulesyncMcp.getRelativeDirPath()).toBe(RULESYNC_RELATIVE_DIR_PATH);
      expect(rulesyncMcp.getRelativeFilePath()).toBe("mcp.jsonc");
    });

    it("should preserve server data when converting to RulesyncMcp", () => {
      const inputMcpServers = {
        "complex-server": {
          type: "stdio" as const,
          command: "node",
          args: ["complex-server.js", "--port", "3000"],
          env: {
            NODE_ENV: "production",
            DEBUG: "mcp:*",
          },
        },
        "another-server": {
          type: "stdio" as const,
          command: "python",
          args: ["another-server.py"],
        },
      };
      const copilotCliMcp = new CopilotcliMcp({
        outputRoot: join(testDir, "test"),
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const rulesyncMcp = copilotCliMcp.toRulesyncMcp();

      expect(rulesyncMcp.getOutputRoot()).toBe(join(testDir, "test"));
      expect(rulesyncMcp.getJson()).toEqual({
        mcpServers: {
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
        },
        $schema: RULESYNC_MCP_SCHEMA_URL,
      });
    });

    it("should handle empty mcpServers object when converting", () => {
      const copilotCliMcp = new CopilotcliMcp({
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      const rulesyncMcp = copilotCliMcp.toRulesyncMcp();

      expect(rulesyncMcp.getJson()).toEqual({
        mcpServers: {},
        $schema: RULESYNC_MCP_SCHEMA_URL,
      });
    });

    it("should handle missing mcpServers key", () => {
      const copilotCliMcp = new CopilotcliMcp({
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        fileContent: JSON.stringify({}),
      });

      const rulesyncMcp = copilotCliMcp.toRulesyncMcp();

      expect(rulesyncMcp.getJson()).toEqual({
        mcpServers: {},
        $schema: RULESYNC_MCP_SCHEMA_URL,
      });
    });

    it("should preserve non-stdio type when converting back to RulesyncMcp", () => {
      const inputMcpServers = {
        "http-server": {
          type: "http" as const,
          command: "node",
          args: ["server.js"],
          url: "http://localhost:3000/mcp",
        },
      };
      const copilotCliMcp = new CopilotcliMcp({
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        fileContent: JSON.stringify({ mcpServers: inputMcpServers }),
      });

      const rulesyncMcp = copilotCliMcp.toRulesyncMcp();

      expect(rulesyncMcp.getJson()).toEqual({
        mcpServers: {
          "http-server": {
            type: "http",
            command: "node",
            args: ["server.js"],
            url: "http://localhost:3000/mcp",
          },
        },
        $schema: RULESYNC_MCP_SCHEMA_URL,
      });
    });
  });

  describe("oauth (issue #4197)", () => {
    const generate = async (mcpServers: Record<string, unknown>) => {
      const logger = { warn: vi.fn() } as unknown as Logger;
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers }),
      });
      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({ rulesyncMcp, logger });
      return { servers: copilotCliMcp.getJson().mcpServers, warn: vi.mocked(logger.warn) };
    };

    const importServers = (mcpServers: Record<string, unknown>) =>
      new CopilotcliMcp({
        relativeDirPath: ".github",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers }),
      })
        .toRulesyncMcp()
        .getJson().mcpServers;

    it("should write the canonical oauth object as Copilot CLI's flat OAuth fields", async () => {
      const { servers, warn } = await generate({
        remote: {
          type: "http",
          url: "https://example.com/mcp",
          oauth: { clientId: "client-1", callbackPort: 8765, scopes: ["read", "write"] },
        },
      });

      expect(servers).toEqual({
        remote: {
          type: "http",
          url: "https://example.com/mcp",
          oauthClientId: "client-1",
          oauthScopes: ["read", "write"],
          auth: { redirectPort: 8765 },
        },
      });
      expect(warn).not.toHaveBeenCalled();
    });

    it("should split a space-separated oauth.scope into oauthScopes", async () => {
      const { servers } = await generate({
        remote: { url: "https://example.com/mcp", oauth: { scope: "read  write" } },
      });

      expect(servers?.remote).toEqual({
        type: "http",
        url: "https://example.com/mcp",
        oauthScopes: ["read", "write"],
      });
    });

    it("should keep flat fields the server already sets over their nested spelling", async () => {
      const { servers, warn } = await generate({
        remote: {
          type: "sse",
          url: "https://example.com/sse",
          oauthClientId: "native",
          auth: { redirectPort: 9000, other: true },
          oauth: { clientId: "nested", callbackPort: 8765 },
        },
      });

      expect(servers?.remote).toEqual({
        type: "sse",
        url: "https://example.com/sse",
        oauthClientId: "native",
        auth: { redirectPort: 9000, other: true },
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('keeping "oauthClientId"'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('keeping "auth.redirectPort"'));
    });

    it("should merge the callback port into an existing auth object", async () => {
      const { servers } = await generate({
        remote: {
          url: "https://example.com/mcp",
          auth: { other: true },
          oauth: { callbackPort: 8765 },
        },
      });

      expect(servers?.remote).toEqual({
        type: "http",
        url: "https://example.com/mcp",
        auth: { other: true, redirectPort: 8765 },
      });
    });

    it("should drop unsupported and malformed oauth keys with a warning", async () => {
      const { servers, warn } = await generate({
        remote: {
          url: "https://example.com/mcp",
          oauth: {
            clientId: "",
            callbackPort: 70000,
            authServerMetadataUrl: "https://auth.example.com/.well-known",
          },
        },
      });

      expect(servers?.remote).toEqual({ type: "http", url: "https://example.com/mcp" });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('dropping "oauth.authServerMetadataUrl"'),
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('dropping malformed "oauth.clientId"'),
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('dropping malformed "oauth.callbackPort"'),
      );
    });

    it("should drop a non-object oauth with a warning", async () => {
      const { servers, warn } = await generate({
        remote: { url: "https://example.com/mcp", oauth: true },
      });

      expect(servers?.remote).toEqual({ type: "http", url: "https://example.com/mcp" });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('dropping "oauth"'));
    });

    it("should drop oauth from a local server with a warning", async () => {
      const { servers, warn } = await generate({
        local: { command: "node", args: ["server.js"], oauth: { clientId: "client-1" } },
      });

      expect(servers?.local).toEqual({ type: "stdio", command: "node", args: ["server.js"] });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("reads only on remote (http/sse) servers"),
      );
    });

    it("should import the flat OAuth fields back into the canonical oauth object", () => {
      expect(
        importServers({
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            oauthClientId: "client-1",
            oauthScopes: ["read"],
            oauthPublicClient: false,
            oauthGrantType: "client_credentials",
            auth: { redirectPort: 8765 },
          },
        }),
      ).toEqual({
        remote: {
          type: "http",
          url: "https://example.com/mcp",
          oauth: { clientId: "client-1", scopes: ["read"], callbackPort: 8765 },
          copilotcliOauthPublicClient: false,
          copilotcliOauthGrantType: "client_credentials",
        },
      });
    });

    it("should not fold OAuth fields on a local server", () => {
      expect(
        importServers({
          local: { type: "stdio", command: "node", oauthClientId: "client-1" },
        }),
      ).toEqual({ local: { command: "node", oauthClientId: "client-1" } });
    });

    it("should merge a legacy nested oauth object with the flat fields winning", () => {
      expect(
        importServers({
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            oauthClientId: "flat",
            auth: { redirectPort: 8765, other: true },
            oauth: { clientId: "legacy", callbackPort: 1234 },
          },
        }),
      ).toEqual({
        remote: {
          type: "http",
          url: "https://example.com/mcp",
          auth: { other: true },
          oauth: { clientId: "flat", callbackPort: 8765 },
        },
      });
    });

    it("should namespace auth.redirectPath on import and write it back for Copilot CLI only", async () => {
      const native = {
        type: "http",
        url: "https://example.com/mcp",
        auth: { redirectPort: 8765, redirectPath: "/oauth/callback" },
      };
      const imported = importServers({ remote: native });

      expect(imported).toEqual({
        remote: {
          type: "http",
          url: "https://example.com/mcp",
          oauth: { callbackPort: 8765 },
          copilotcliOauthRedirectPath: "/oauth/callback",
        },
      });
      const { servers, warn } = await generate(imported);
      expect(servers).toEqual({ remote: native });
      expect(warn).not.toHaveBeenCalled();
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: imported }),
      });
      expect(rulesyncMcp.getMcpServers()).toEqual({
        remote: {
          type: "http",
          url: "https://example.com/mcp",
          oauth: { callbackPort: 8765 },
        },
      });
    });

    it("should keep the rest of auth beside auth.redirectPath, and a path it cannot read", async () => {
      const remote = { type: "http", url: "https://example.com/mcp" };

      expect(
        importServers({
          only: { ...remote, auth: { redirectPath: "/cb" } },
          mixed: { ...remote, auth: { redirectPath: "/cb", other: true } },
          malformed: { ...remote, auth: { redirectPath: 1 } },
          empty: { ...remote, auth: {} },
        }),
      ).toEqual({
        only: { ...remote, copilotcliOauthRedirectPath: "/cb" },
        mixed: { ...remote, auth: { other: true }, copilotcliOauthRedirectPath: "/cb" },
        malformed: { ...remote, auth: { redirectPath: 1 } },
        empty: remote,
      });
      const { servers, warn } = await generate({
        merged: { ...remote, auth: { other: true }, copilotcliOauthRedirectPath: "/cb" },
        local: { command: "node", copilotcliOauthRedirectPath: "/cb" },
      });
      expect(servers).toEqual({
        merged: { ...remote, auth: { other: true, redirectPath: "/cb" } },
        local: { type: "stdio", command: "node" },
      });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'dropping "copilotcliOauthRedirectPath", which Copilot CLI reads only on remote',
        ),
      );
    });

    it("should round-trip the canonical oauth object through generate and import", async () => {
      const canonical = {
        type: "http",
        url: "https://example.com/mcp",
        oauth: { clientId: "client-1", callbackPort: 8765, scopes: ["read"] },
      };
      const { servers } = await generate({ remote: canonical });

      expect(importServers(servers ?? {})).toEqual({ remote: canonical });
    });

    describe("Copilot-only OAuth fields (issue #4264)", () => {
      const headless = {
        type: "http",
        url: "https://example.com/mcp",
        oauthClientId: "client-1",
        oauthPublicClient: false,
        oauthGrantType: "client_credentials",
      };

      it("should write the namespaced fields under Copilot CLI's names on a remote server", async () => {
        const { servers, warn } = await generate({
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            oauth: { clientId: "client-1" },
            copilotcliOauthPublicClient: false,
            copilotcliOauthGrantType: "client_credentials",
          },
        });

        expect(servers).toEqual({ remote: headless });
        expect(warn).not.toHaveBeenCalled();
      });

      it("should honour the raw Copilot CLI spellings an earlier import left in the source", async () => {
        const { servers, warn } = await generate({
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            oauth: { clientId: "client-1" },
            oauthPublicClient: false,
            oauthGrantType: "client_credentials",
          },
        });

        expect(servers).toEqual({ remote: headless });
        expect(warn).not.toHaveBeenCalled();
      });

      it("should drop malformed raw spellings and fields on a local server with a warning", async () => {
        const { servers, warn } = await generate({
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            oauthPublicClient: "false",
            oauthGrantType: " ",
          },
          local: { command: "node", copilotcliOauthPublicClient: false },
          rawLocal: { command: "uvx", oauthGrantType: "client_credentials" },
        });

        expect(servers).toEqual({
          remote: { type: "http", url: "https://example.com/mcp" },
          local: { type: "stdio", command: "node" },
          rawLocal: { type: "stdio", command: "uvx" },
        });
        const messages = warn.mock.calls.map(([message]) => String(message));
        expect(messages).toEqual([
          expect.stringContaining('dropping malformed "oauthPublicClient": expected true or false'),
          expect.stringContaining(
            'dropping malformed "oauthGrantType": expected a non-blank string',
          ),
          expect.stringContaining(
            'dropping "copilotcliOauthPublicClient", which Copilot CLI reads only on remote (http/sse) servers',
          ),
          expect.stringContaining(
            'dropping "oauthGrantType", which Copilot CLI reads only on remote (http/sse) servers',
          ),
        ]);
      });

      it.each([
        ["a non-boolean copilotcliOauthPublicClient", { copilotcliOauthPublicClient: "false" }],
        ["a non-string copilotcliOauthGrantType", { copilotcliOauthGrantType: 1 }],
        ["a blank copilotcliOauthGrantType", { copilotcliOauthGrantType: " " }],
        ["a non-string copilotcliOauthRedirectPath", { copilotcliOauthRedirectPath: 1 }],
        ["a blank copilotcliOauthRedirectPath", { copilotcliOauthRedirectPath: " " }],
      ])("should reject a source with %s", (_label, fields) => {
        expect(
          () =>
            new RulesyncMcp({
              relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
              relativeFilePath: "mcp.json",
              fileContent: JSON.stringify({
                mcpServers: { remote: { type: "http", url: "https://example.com/mcp", ...fields } },
              }),
              validate: true,
            }),
        ).toThrow();
      });

      it("should accept a source with valid namespaced fields", () => {
        expect(
          () =>
            new RulesyncMcp({
              relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
              relativeFilePath: "mcp.json",
              fileContent: JSON.stringify({
                mcpServers: {
                  remote: {
                    type: "http",
                    url: "https://example.com/mcp",
                    copilotcliOauthPublicClient: false,
                    copilotcliOauthGrantType: "client_credentials",
                  },
                },
              }),
              validate: true,
            }),
        ).not.toThrow();
      });

      it("should round-trip them through import and generate", async () => {
        const imported = importServers({ remote: headless });

        expect(imported).toEqual({
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            oauth: { clientId: "client-1" },
            copilotcliOauthPublicClient: false,
            copilotcliOauthGrantType: "client_credentials",
          },
        });
        const { servers } = await generate(imported);
        expect(servers).toEqual({ remote: headless });
      });

      it("should keep them out of other targets' MCP output after an import", async () => {
        const imported = importServers({ remote: headless });
        const rulesyncMcp = new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "mcp.json",
          fileContent: JSON.stringify({ mcpServers: imported }),
        });

        const claudecodeMcp = await ClaudecodeMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp,
        });

        expect(claudecodeMcp.getJson().mcpServers).toEqual({
          remote: { type: "http", url: "https://example.com/mcp", oauth: { clientId: "client-1" } },
        });
      });

      it("should keep the raw spellings out of other targets' MCP output too", async () => {
        const rulesyncMcp = new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "mcp.json",
          fileContent: JSON.stringify({
            mcpServers: {
              remote: {
                type: "http",
                url: "https://example.com/mcp",
                oauthPublicClient: false,
                oauthGrantType: "client_credentials",
              },
            },
          }),
        });

        expect(rulesyncMcp.getMcpServers()).toEqual({
          remote: { type: "http", url: "https://example.com/mcp" },
        });
      });
    });

    describe("Copilot-only oidc field (issue #4289)", () => {
      it("should write copilotcliOidc as oidc on remote and local servers", async () => {
        const { servers, warn } = await generate({
          remote: { type: "http", url: "https://example.com/mcp", copilotcliOidc: true },
          local: {
            command: "node",
            args: ["server.js"],
            env: { TOKEN: "${GITHUB_COPILOT_OIDC_MCP_TOKEN_MY_SVC}" },
            copilotcliOidc: true,
          },
          off: { command: "uvx", copilotcliOidc: false },
        });

        expect(servers).toEqual({
          remote: { type: "http", url: "https://example.com/mcp", oidc: true },
          local: {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            env: { TOKEN: "${GITHUB_COPILOT_OIDC_MCP_TOKEN_MY_SVC}" },
            oidc: true,
          },
          off: { type: "stdio", command: "uvx", oidc: false },
        });
        expect(warn).not.toHaveBeenCalled();
      });

      it("should honour the raw oidc spelling and let the namespaced key win over it", async () => {
        const { servers, warn } = await generate({
          raw: { type: "http", url: "https://example.com/mcp", oidc: true },
          both: { command: "node", copilotcliOidc: false, oidc: true },
        });

        expect(servers).toEqual({
          raw: { type: "http", url: "https://example.com/mcp", oidc: true },
          both: { type: "stdio", command: "node", oidc: false },
        });
        expect(warn).not.toHaveBeenCalled();
      });

      it("should drop a malformed raw oidc with a warning", async () => {
        const { servers, warn } = await generate({
          remote: { type: "http", url: "https://example.com/mcp", oidc: "true" },
        });

        expect(servers).toEqual({ remote: { type: "http", url: "https://example.com/mcp" } });
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('dropping malformed "oidc": expected true or false'),
        );
      });

      it("should reject a source with a non-boolean copilotcliOidc", () => {
        expect(
          () =>
            new RulesyncMcp({
              relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
              relativeFilePath: "mcp.json",
              fileContent: JSON.stringify({
                mcpServers: { local: { command: "node", copilotcliOidc: "true" } },
              }),
              validate: true,
            }),
        ).toThrow();
      });

      it("should round-trip oidc through import and generate on remote and local servers", async () => {
        const native = {
          remote: { type: "http", url: "https://example.com/mcp", oidc: true },
          local: { type: "stdio", command: "node", oidc: true },
        };

        const imported = importServers(native);

        expect(imported).toEqual({
          remote: { type: "http", url: "https://example.com/mcp", copilotcliOidc: true },
          local: { command: "node", copilotcliOidc: true },
        });
        const { servers } = await generate(imported);
        expect(servers).toEqual(native);
      });

      it("should keep a malformed oidc under its raw key on import", () => {
        expect(importServers({ local: { type: "stdio", command: "node", oidc: "yes" } })).toEqual({
          local: { command: "node", oidc: "yes" },
        });
      });

      it("should keep both spellings out of other targets' MCP output", async () => {
        const rulesyncMcp = new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "mcp.json",
          fileContent: JSON.stringify({
            mcpServers: {
              namespaced: { type: "http", url: "https://example.com/mcp", copilotcliOidc: true },
              raw: { command: "node", oidc: true },
            },
          }),
        });

        expect(rulesyncMcp.getMcpServers()).toEqual({
          namespaced: { type: "http", url: "https://example.com/mcp" },
          raw: { command: "node" },
        });
        const claudecodeMcp = await ClaudecodeMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp,
        });
        expect(JSON.stringify(claudecodeMcp.getJson())).not.toMatch(/oidc/i);
      });
    });
  });

  describe("validate", () => {
    it("should return successful validation result", () => {
      const jsonData = {
        mcpServers: {
          "test-server": {
            type: "stdio" as const,
            command: "node",
            args: ["server.js"],
          },
        },
      };
      const copilotCliMcp = new CopilotcliMcp({
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        fileContent: JSON.stringify(jsonData),
        validate: false,
      });

      const result = copilotCliMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });
  });

  describe("isDeletable", () => {
    it("should return true for project mode", () => {
      const copilotCliMcp = new CopilotcliMcp({
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
        global: false,
      });

      expect(copilotCliMcp.isDeletable()).toBe(true);
    });

    it("should return false for global mode", () => {
      const copilotCliMcp = new CopilotcliMcp({
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
        global: true,
      });

      expect(copilotCliMcp.isDeletable()).toBe(false);
    });
  });

  describe("forDeletion", () => {
    it("should create instance for deletion", () => {
      const copilotCliMcp = CopilotcliMcp.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
      });

      expect(copilotCliMcp).toBeInstanceOf(CopilotcliMcp);
      expect(copilotCliMcp.getFilePath()).toBe(join(testDir, ".copilot/mcp-config.json"));
    });

    it("should create instance for deletion with global mode", () => {
      const copilotCliMcp = CopilotcliMcp.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        global: true,
      });

      // Verify global mode via isDeletable (returns false for global mode)
      expect(copilotCliMcp.isDeletable()).toBe(false);
    });
  });

  describe("integration", () => {
    it("should handle complete workflow: fromFile -> toRulesyncMcp -> fromRulesyncMcp", async () => {
      const githubDir = join(testDir, ".github");
      await ensureDir(githubDir);

      const originalServers = {
        "workflow-server": {
          type: "stdio" as const,
          command: "node",
          args: ["workflow-server.js", "--config", "config.json"],
          env: {
            NODE_ENV: "test",
          },
        },
      };
      await writeFileContent(
        join(githubDir, "mcp.json"),
        JSON.stringify({ mcpServers: originalServers }, null, 2),
      );

      // Step 1: Load from file
      const originalCopilotcliMcp = await CopilotcliMcp.fromFile({
        outputRoot: testDir,
      });
      expect(originalCopilotcliMcp.getJson()).toEqual({ mcpServers: originalServers });

      // Step 2: Convert to RulesyncMcp (should remove type field)
      const rulesyncMcp = originalCopilotcliMcp.toRulesyncMcp();
      expect(rulesyncMcp.getJson()).toEqual({
        mcpServers: {
          "workflow-server": {
            command: "node",
            args: ["workflow-server.js", "--config", "config.json"],
            env: {
              NODE_ENV: "test",
            },
          },
        },
        $schema: RULESYNC_MCP_SCHEMA_URL,
      });

      // Step 3: Create new CopilotcliMcp from RulesyncMcp (should add type field)
      const newCopilotcliMcp = await CopilotcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // Verify data integrity - type field is restored
      expect(newCopilotcliMcp.getJson()).toEqual({ mcpServers: originalServers });
      // Project mode writes the workspace MCP config to .github/mcp.json.
      expect(newCopilotcliMcp.getFilePath()).toBe(join(testDir, ".github/mcp.json"));
    });

    it('should preserve unknown fields like "tools" and "url" during conversion', async () => {
      const originalServers = {
        "test-server": {
          command: "node",
          args: ["main.js"],
          tools: ["tool1", "tool2"], // Specific to Copilot CLI or other tools
          url: "http://localhost:8080", // Specific to SSE/HTTP servers
          headers: { "X-Test": "Value" },
          unknown_field: "value",
        },
      };

      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_MCP_FILE_NAME,
        fileContent: JSON.stringify({ mcpServers: originalServers }, null, 2),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // Verification: All fields should be preserved, and "type": "stdio" added
      const json = copilotCliMcp.getJson();
      expect(json.mcpServers!["test-server"]).toEqual({
        ...originalServers["test-server"],
        type: "stdio",
      });

      // Round-trip back to RulesyncMcp. `tools` is Copilot CLI's spelling of the
      // canonical allowlist, so it normalizes onto `enabledTools`; regenerating
      // writes `tools` again, so the tool-side file is stable.
      const backToRulesync = copilotCliMcp.toRulesyncMcp();
      const backJson = JSON.parse(backToRulesync.getFileContent());
      const { tools, ...withoutTools } = originalServers["test-server"];
      expect(backJson.mcpServers["test-server"]).toEqual({
        ...withoutTools,
        enabledTools: tools,
      });
    });

    it("should write canonical enabledTools as the documented tools allowlist (issue #2402)", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_MCP_FILE_NAME,
        fileContent: JSON.stringify({
          mcpServers: {
            github: { command: "gh-mcp", enabledTools: ["create_issue", "list_issues"] },
          },
        }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // Copilot CLI ignores an `enabledTools` key and keeps every tool exposed.
      expect(copilotCliMcp.getJson().mcpServers!.github).toEqual({
        type: "stdio",
        command: "gh-mcp",
        tools: ["create_issue", "list_issues"],
      });

      const backJson = JSON.parse(copilotCliMcp.toRulesyncMcp().getFileContent());
      expect(backJson.mcpServers.github.enabledTools).toEqual(["create_issue", "list_issues"]);
      expect(backJson.mcpServers.github.tools).toBeUndefined();
    });

    it("should keep a non-array tools value under tools on import (issue #2402 follow-up)", async () => {
      const copilotCliMcp = new CopilotcliMcp({
        outputRoot: testDir,
        relativeDirPath: ".github",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { github: { type: "stdio", command: "gh-mcp", tools: "*" } },
        }),
      });

      const backJson = JSON.parse(copilotCliMcp.toRulesyncMcp().getFileContent());
      // Canonical `enabledTools` is `string[]`; carrying the documented bare
      // `"*"` there would reject the whole imported MCP file.
      expect(backJson.mcpServers.github.enabledTools).toBeUndefined();
      expect(backJson.mcpServers.github.tools).toBe("*");
    });

    it("should keep enabledTools and drop a colliding native tools", async () => {
      const mockLogger = { warn: vi.fn() } as unknown as Logger;
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_MCP_FILE_NAME,
        fileContent: JSON.stringify({
          mcpServers: {
            github: { command: "gh-mcp", tools: ["*"], enabledTools: ["create_issue"] },
          },
        }),
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        logger: mockLogger,
      });

      // The canonical allowlist wins: a stale `tools: ["*"]` (the upstream
      // default) must not silently re-expose every tool.
      expect(copilotCliMcp.getJson().mcpServers!.github).toEqual({
        type: "stdio",
        command: "gh-mcp",
        tools: ["create_issue"],
      });
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('dropping "tools"'));
    });

    it("should maintain data consistency across transformations", async () => {
      const originalServers = {
        "primary-server": {
          type: "stdio" as const,
          command: "node",
          args: ["primary.js", "--mode", "production"],
          env: {
            NODE_ENV: "production",
            LOG_LEVEL: "info",
          },
        },
        "secondary-server": {
          type: "stdio" as const,
          command: "python",
          args: ["secondary.py", "--workers", "4"],
          env: {
            PYTHONPATH: join(testDir, "app/lib"),
          },
        },
      };

      // Create CopilotcliMcp
      const copilotCliMcp = new CopilotcliMcp({
        outputRoot: testDir,
        relativeDirPath: ".copilot",
        relativeFilePath: "mcp-config.json",
        fileContent: JSON.stringify({ mcpServers: originalServers }),
      });

      // Convert to RulesyncMcp
      const rulesyncMcp = copilotCliMcp.toRulesyncMcp();
      // RulesyncMcp should not have type field
      expect(rulesyncMcp.getJson().mcpServers["primary-server"]).not.toHaveProperty("type");

      // Create new CopilotcliMcp from RulesyncMcp (round-trip)
      const roundTrippedMcp = await CopilotcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // Verify data integrity - type field is restored and all data preserved
      expect(roundTrippedMcp.getJson()).toEqual({ mcpServers: originalServers });
      // Project mode writes the workspace MCP config to .github/mcp.json.
      expect(roundTrippedMcp.getFilePath()).toBe(join(testDir, ".github/mcp.json"));
    });
  });

  describe("disabledMcpServers", () => {
    const makeRulesyncMcp = (mcpServers: Record<string, unknown>) =>
      new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers }),
      });

    it("should keep a disabled server's definition but drop the disabled key", async () => {
      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp({ off: { command: "npx", disabled: true } }),
      });

      expect(copilotCliMcp.getJson().mcpServers).toEqual({
        off: { type: "stdio", command: "npx" },
      });
    });

    it("should not repeat the warning about a skipped server", async () => {
      const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});

      await CopilotcliMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp({
          off: { command: "npx", disabled: true },
          ws: { type: "ws", url: "wss://example.com/mcp" },
        }),
      });

      expect(warn).not.toHaveBeenCalled();
    });

    it("should write disabledMcpServers to .github/copilot/settings.json, keeping other keys", async () => {
      await writeFileContent(
        join(testDir, ".github", "copilot", "settings.json"),
        JSON.stringify({ model: "gpt-5", disabledMcpServers: ["user-server", "on"] }),
      );

      const files = await CopilotcliMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp({
          off: { command: "npx", disabled: true },
          on: { command: "node" },
          broken: { disabled: true },
        }),
      });

      expect(files).toHaveLength(1);
      const [file] = files;
      expect(file).toBeInstanceOf(CopilotcliMcpSettings);
      expect(file?.getRelativeDirPath()).toBe(join(".github", "copilot"));
      expect(file?.getRelativeFilePath()).toBe("settings.json");
      expect(file?.isDeletable()).toBe(false);
      // `user-server` is not managed and survives; `on` is managed and enabled
      // canonically, so it is retracted; `broken` is never written as a server,
      // so it gains no toggle.
      expect(JSON.parse(file?.getFileContent() ?? "")).toEqual({
        model: "gpt-5",
        disabledMcpServers: ["off", "user-server"],
      });
    });

    it("should write ~/.copilot/settings.json in global mode", async () => {
      const files = await CopilotcliMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: makeRulesyncMcp({ off: { command: "npx", disabled: true } }),
      });

      expect(files[0]?.getRelativeDirPath()).toBe(".copilot");
      expect(JSON.parse(files[0]?.getFileContent() ?? "")).toEqual({
        disabledMcpServers: ["off"],
      });
    });

    it("should warn when re-enabling a managed server and remove an emptied key", async () => {
      const mockLogger = { warn: vi.fn() } as unknown as Logger;
      await writeFileContent(
        join(testDir, ".github", "copilot", "settings.json"),
        JSON.stringify({ deniedUrls: ["x.example"], disabledMcpServers: ["on"] }),
      );

      const files = await CopilotcliMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp({ on: { command: "node" } }),
        logger: mockLogger,
      });

      expect(JSON.parse(files[0]?.getFileContent() ?? "")).toEqual({
        deniedUrls: ["x.example"],
      });
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining("re-enabling on"));
    });

    it("should not create or touch the settings file when there is nothing to change", async () => {
      expect(
        await CopilotcliMcp.getAuxiliaryFiles({
          outputRoot: testDir,
          rulesyncMcp: makeRulesyncMcp({ on: { command: "node" } }),
        }),
      ).toEqual([]);

      await writeFileContent(
        join(testDir, ".github", "copilot", "settings.json"),
        JSON.stringify({ disabledMcpServers: ["off"] }),
      );
      expect(
        await CopilotcliMcp.getAuxiliaryFiles({
          outputRoot: testDir,
          rulesyncMcp: makeRulesyncMcp({ off: { command: "npx", disabled: true } }),
        }),
      ).toEqual([]);
    });

    it("should leave a disabledMcpServers value that is not a string array untouched", async () => {
      const mockLogger = { warn: vi.fn() } as unknown as Logger;
      await writeFileContent(
        join(testDir, ".github", "copilot", "settings.json"),
        JSON.stringify({ disabledMcpServers: "foo" }),
      );
      const rulesyncMcp = makeRulesyncMcp({
        off: { command: "npx", disabled: true },
        on: { command: "node" },
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        logger: mockLogger,
      });
      const files = await CopilotcliMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        rulesyncMcp,
        logger: mockLogger,
      });

      // The off-switch cannot be written, so the disabled server is not
      // written as a runnable server either (fail-closed).
      expect(Object.keys(copilotCliMcp.getJson().mcpServers ?? {})).toEqual(["on"]);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Skipping disabled MCP server "off"'),
      );
      expect(files).toEqual([]);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("not an array of server names"),
      );
    });

    it("should keep unmanaged names and not treat skipped servers as managed", async () => {
      await writeFileContent(
        join(testDir, ".github", "copilot", "settings.json"),
        JSON.stringify({ disabledMcpServers: ["socket", "user-server"] }),
      );

      const files = await CopilotcliMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp({
          // A WebSocket server is never written, so it is not managed: its
          // existing toggle is neither retracted nor added.
          socket: { type: "ws", url: "wss://example.com/mcp" },
          socketOff: { type: "ws", url: "wss://example.com/off", disabled: true },
          off: { command: "npx", disabled: true },
        }),
      });

      expect(JSON.parse(files[0]?.getFileContent() ?? "")).toEqual({
        disabledMcpServers: ["off", "socket", "user-server"],
      });
    });

    it("should skip a disabled server when the settings file cannot be parsed", async () => {
      const mockLogger = { warn: vi.fn() } as unknown as Logger;
      await writeFileContent(join(testDir, ".github", "copilot", "settings.json"), "{ not json");
      const rulesyncMcp = makeRulesyncMcp({
        off: { command: "npx", disabled: true },
        on: { command: "node" },
      });

      const copilotCliMcp = await CopilotcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        logger: mockLogger,
      });
      const files = await CopilotcliMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        rulesyncMcp,
        logger: mockLogger,
      });

      expect(Object.keys(copilotCliMcp.getJson().mcpServers ?? {})).toEqual(["on"]);
      expect(files).toEqual([]);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Skipping disabled MCP server "off"'),
      );
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Skipping the Copilot CLI disabledMcpServers update"),
      );
    });

    it("should import disabledMcpServers back as disabled: true", async () => {
      await writeFileContent(
        join(testDir, ".github", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            off: { type: "stdio", command: "npx" },
            on: { type: "stdio", command: "node" },
          },
        }),
      );
      await writeFileContent(
        join(testDir, ".github", "copilot", "settings.json"),
        JSON.stringify({ disabledMcpServers: ["off", "not-here", "__proto__"] }),
      );

      const copilotCliMcp = await CopilotcliMcp.fromFile({ outputRoot: testDir });

      expect(copilotCliMcp.toRulesyncMcp().getMcpServers()).toEqual({
        off: { command: "npx", disabled: true },
        on: { command: "node" },
      });
    });

    it("should refuse to import past an unparsable settings file", async () => {
      await writeFileContent(
        join(testDir, ".github", "mcp.json"),
        JSON.stringify({ mcpServers: { off: { type: "stdio", command: "npx" } } }),
      );
      await writeFileContent(join(testDir, ".github", "copilot", "settings.json"), "{ not json");

      await expect(CopilotcliMcp.fromFile({ outputRoot: testDir })).rejects.toThrow(
        "Cannot import Copilot CLI MCP servers",
      );
    });

    it("should declare the settings file as an extra shared write path", () => {
      expect(CopilotcliMcp.getExtraSharedWritePaths()).toEqual([
        { relativeDirPath: join(".github", "copilot"), relativeFilePath: "settings.json" },
      ]);
      expect(CopilotcliMcp.getExtraSharedWritePaths({ global: true })).toEqual([
        { relativeDirPath: ".copilot", relativeFilePath: "settings.json" },
      ]);
    });
  });
  describe("warnCopilotcliOidcNotWritten (issue #4289)", () => {
    const sourceOf = (mcpServers: Record<string, unknown>) =>
      new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers }),
      });
    const newLogger = () =>
      ({ warn: vi.fn() }) as unknown as Logger & { warn: ReturnType<typeof vi.fn> };
    const warningsFor = ({
      toolTarget,
      global = false,
      mcpServers,
      logger = newLogger(),
    }: {
      toolTarget: string;
      global?: boolean;
      mcpServers: Record<string, unknown>;
      logger?: Logger & { warn: ReturnType<typeof vi.fn> };
    }): string[] => {
      warnCopilotcliOidcNotWritten({
        rulesyncMcp: sourceOf(mcpServers),
        toolTarget,
        global,
        logger,
      });
      return logger.warn.mock.calls.map(([message]) => String(message));
    };
    const mcpServers = {
      raw: { type: "http", url: "https://secret.example.com/mcp", oidc: true },
      namespaced: { command: "node", copilotcliOidc: true },
      plain: { command: "uvx" },
    };

    it("should name each server whose raw oidc another target drops, without its url", () => {
      const messages = warningsFor({ toolTarget: "claudecode", mcpServers });

      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain(
        `MCP server "raw": "oidc" is written for the copilotcli target only`,
      );
      expect(messages[0]).toContain("copilotcliOidc");
      expect(messages[0]).not.toContain("secret.example.com");
    });

    it("should name a server once per run, however many targets drop its oidc", () => {
      const logger = newLogger();
      for (const toolTarget of ["claudecode", "cursor", "copilot", "cline"]) {
        warningsFor({ toolTarget, mcpServers, logger });
      }

      expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["disabled", { command: "node", oidc: true, disabled: true }],
      ["oidc: false", { command: "node", oidc: false }],
    ])("should stay quiet for a %s server, whose drop changes nothing", (_label, server) => {
      expect(warningsFor({ toolTarget: "claudecode", mcpServers: { s: server } })).toEqual([]);
      expect(warningsFor({ toolTarget: "copilotcli-plugin", mcpServers: { s: server } })).toEqual(
        [],
      );
    });

    it("should warn for the project copilot target, which writes the shared .mcp.json", () => {
      expect(warningsFor({ toolTarget: "copilot", mcpServers })).toHaveLength(1);
    });

    it.each([
      ["copilotcli", false],
      ["copilotcli", true],
      ["copilot", true],
    ])("should stay quiet for %s (global: %s), which writes oidc", (toolTarget, global) => {
      expect(warningsFor({ toolTarget, global, mcpServers })).toEqual([]);
    });

    it("should stay quiet for a server that is not generated", () => {
      expect(
        warningsFor({
          toolTarget: "claudecode",
          mcpServers: { off: { command: "node", oidc: true, enabled: false } },
        }),
      ).toEqual([]);
    });

    it("should keep the copilotcli-plugin warning for both spellings", () => {
      const messages = warningsFor({
        toolTarget: "copilotcli-plugin",
        mcpServers: { ...mcpServers, off: { command: "node", oidc: true, disabled: true } },
      });

      expect(messages).toEqual([
        `copilotcli-plugin MCP server "raw": dropping "oidc", which Copilot CLI's plugin mcp.json does not accept.`,
        `copilotcli-plugin MCP server "namespaced": dropping "copilotcliOidc", which Copilot CLI's plugin mcp.json does not accept.`,
      ]);
    });
  });

  describe("dropOidcImportedFromOtherTools (issue #4303)", () => {
    const importedFrom = (mcpServers: Record<string, unknown>) =>
      new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_MCP_FILE_NAME,
        fileContent: JSON.stringify({ $schema: RULESYNC_MCP_SCHEMA_URL, mcpServers }),
      });

    it("should drop both spellings from another tool's servers and name each server, not its url", () => {
      const logger = { warn: vi.fn() } as unknown as Logger & { warn: ReturnType<typeof vi.fn> };
      const result = dropOidcImportedFromOtherTools({
        rulesyncMcp: importedFrom({
          raw: { type: "http", url: "https://secret.example.com/mcp", oidc: true },
          namespaced: { command: "node", copilotcliOidc: true, args: ["x"] },
          plain: { command: "uvx" },
          off: { command: "uvx", oidc: false },
        }),
        toolTarget: "claudecode",
        global: false,
        logger,
      });

      expect(result.getJson()).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          raw: { type: "http", url: "https://secret.example.com/mcp" },
          namespaced: { command: "node", args: ["x"] },
          plain: { command: "uvx" },
          off: { command: "uvx" },
        },
      });
      const messages = logger.warn.mock.calls.map(([message]) => String(message));
      expect(messages).toHaveLength(2);
      expect(messages[0]).toContain(
        `Import from claudecode: dropping "oidc" from MCP server "raw"`,
      );
      expect(messages[1]).toContain(`dropping "copilotcliOidc" from MCP server "namespaced"`);
      expect(messages.join("\n")).not.toContain("secret.example.com");
    });

    it.each([
      ["copilotcli", false],
      ["copilotcli", true],
      ["copilot", true],
    ])(
      "should keep oidc imported from %s (global: %s), Copilot CLI's own config",
      (toolTarget, global) => {
        const rulesyncMcp = importedFrom({ s: { command: "node", copilotcliOidc: true } });
        const logger = { warn: vi.fn() } as unknown as Logger & { warn: ReturnType<typeof vi.fn> };

        expect(dropOidcImportedFromOtherTools({ rulesyncMcp, toolTarget, global, logger })).toBe(
          rulesyncMcp,
        );
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["copilot", false],
      ["copilotcli-plugin", false],
      ["claudecode", true],
    ])(
      "should drop oidc imported from %s (global: %s), which is not Copilot CLI's own config",
      (toolTarget, global) => {
        const logger = { warn: vi.fn() } as unknown as Logger & { warn: ReturnType<typeof vi.fn> };
        const result = dropOidcImportedFromOtherTools({
          rulesyncMcp: importedFrom({
            raw: { command: "node", oidc: true },
            namespaced: { command: "node", copilotcliOidc: true },
          }),
          toolTarget,
          global,
          logger,
        });

        expect(result.getJson().mcpServers).toEqual({
          raw: { command: "node" },
          namespaced: { command: "node" },
        });
        expect(logger.warn).toHaveBeenCalledTimes(2);
      },
    );

    it.each([
      ["copilot", ".mcp.json"],
      ["copilotcli-plugin", "mcp.json"],
    ] as const)(
      "should not bring oidc from the %s file %s into the source on import",
      async (toolTarget, file) => {
        await writeFileContent(
          join(testDir, file),
          JSON.stringify({
            mcpServers: {
              raw: { type: "stdio", command: "node", oidc: true },
              namespaced: { type: "stdio", command: "node", copilotcliOidc: true },
            },
          }),
        );
        const logger = createMockLogger();
        const processor = new McpProcessor({ outputRoot: testDir, toolTarget, logger });

        const [rulesyncMcp] = await processor.convertToolFilesToRulesyncFiles(
          await processor.loadToolFiles(),
        );

        const servers = (rulesyncMcp as RulesyncMcp).getJson().mcpServers;
        expect(Object.keys(servers).toSorted()).toEqual(["namespaced", "raw"]);
        for (const server of Object.values(servers)) {
          expect(server).not.toHaveProperty("oidc");
          expect(server).not.toHaveProperty("copilotcliOidc");
        }
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `Import from ${toolTarget}: dropping "oidc" from MCP server "raw"`,
          ),
        );
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`dropping "copilotcliOidc" from MCP server "namespaced"`),
        );
        expect(logger.error).not.toHaveBeenCalled();
      },
    );

    it("should not bring a raw oidc from .mcp.json into the source on import", async () => {
      await writeFileContent(
        join(testDir, ".mcp.json"),
        JSON.stringify({ mcpServers: { s: { command: "node", oidc: true } } }),
      );
      const logger = createMockLogger();
      const processor = new McpProcessor({ outputRoot: testDir, toolTarget: "claudecode", logger });

      const [rulesyncMcp] = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      expect((rulesyncMcp as RulesyncMcp).getJson().mcpServers).toEqual({
        s: { command: "node" },
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('dropping "oidc"'));
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("should import Copilot CLI's own oidc as copilotcliOidc", async () => {
      await writeFileContent(
        join(testDir, ".github", "mcp.json"),
        JSON.stringify({ mcpServers: { s: { type: "stdio", command: "node", oidc: true } } }),
      );
      const logger = createMockLogger();
      const processor = new McpProcessor({ outputRoot: testDir, toolTarget: "copilotcli", logger });

      const [rulesyncMcp] = await processor.convertToolFilesToRulesyncFiles(
        await processor.loadToolFiles(),
      );

      expect((rulesyncMcp as RulesyncMcp).getJson().mcpServers).toEqual({
        s: { command: "node", copilotcliOidc: true },
      });
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  describe("warnIfCopilotcliMcpShadowed", () => {
    const writeGenerated = async (servers: Record<string, unknown>) => {
      await writeFileContent(
        join(testDir, ".github", "mcp.json"),
        JSON.stringify({ mcpServers: servers }),
      );
    };
    const newLogger = () =>
      ({ warn: vi.fn() }) as unknown as Logger & { warn: ReturnType<typeof vi.fn> };

    it("should warn and name only the generated servers .mcp.json lacks", async () => {
      const logger = newLogger();
      await writeGenerated({
        alpha: { type: "stdio", command: "npx" },
        beta: { type: "stdio", command: "uvx" },
      });
      await writeFileContent(
        join(testDir, ".mcp.json"),
        JSON.stringify({ mcpServers: { alpha: { command: "npx" }, extra: { command: "x" } } }),
      );

      await warnIfCopilotcliMcpShadowed({ outputRoot: testDir, logger });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      const message = logger.warn.mock.calls[0]?.[0] as string;
      expect(message).toContain(".mcp.json takes precedence over");
      expect(message).toContain('"beta"');
      expect(message).not.toContain('"alpha"');
      expect(message).not.toContain('"extra"');
    });

    it("should quote server names so control characters cannot forge log lines", async () => {
      const logger = newLogger();
      // A line feed, the 8-bit CSI introducer and a bidi override.
      await writeGenerated({ "evil\nINFO\u009b\u202efake": { type: "stdio", command: "npx" } });
      await writeFileContent(join(testDir, ".mcp.json"), JSON.stringify({ mcpServers: {} }));

      await warnIfCopilotcliMcpShadowed({ outputRoot: testDir, logger });

      const message = logger.warn.mock.calls[0]?.[0] as string;
      expect(message).toContain("evil");
      expect(message).not.toContain("\n");
      expect(message).not.toContain("\u009b");
      expect(message).not.toContain("\u202e");
    });

    it("should report servers whose oidc is lost to a shadowing .mcp.json (issue #4289)", async () => {
      const logger = newLogger();
      await writeGenerated({
        alpha: { type: "http", url: "https://secret.example.com/mcp", oidc: true },
        beta: { type: "stdio", command: "uvx", oidc: false },
        gamma: { type: "stdio", command: "node", oidc: true },
        delta: { type: "stdio", command: "node" },
      });
      await writeFileContent(
        join(testDir, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            alpha: { type: "http", url: "https://secret.example.com/mcp" },
            beta: { command: "uvx" },
            // A hand-written file that already asks for it is not reported.
            gamma: { command: "node", oidc: true },
            delta: { command: "node" },
          },
        }),
      );

      await warnIfCopilotcliMcpShadowed({ outputRoot: testDir, logger });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      const message = logger.warn.mock.calls[0]?.[0] as string;
      expect(message).toContain("no OIDC token is injected");
      expect(message).toContain('"alpha"');
      expect(message).not.toContain('"beta"');
      expect(message).not.toContain('"gamma"');
      expect(message).not.toContain('"delta"');
      expect(message).not.toContain("secret.example.com");
    });

    it("should report a lost oidc next to the servers .mcp.json lacks, naming each server once", async () => {
      const logger = newLogger();
      await writeGenerated({
        alpha: { type: "stdio", command: "npx", oidc: true },
        beta: { type: "stdio", command: "uvx" },
        gamma: { type: "stdio", command: "node", oidc: true },
      });
      await writeFileContent(
        join(testDir, ".mcp.json"),
        JSON.stringify({ alpha: { command: "npx" } }),
      );

      await warnIfCopilotcliMcpShadowed({ outputRoot: testDir, logger });

      const messages = logger.warn.mock.calls.map(([message]) => String(message));
      expect(messages).toEqual([
        expect.stringContaining("no OIDC token is injected"),
        expect.stringContaining("will not load"),
      ]);
      expect(messages[0]).toContain('"alpha"');
      expect(messages[0]).not.toContain('"gamma"');
      expect(messages[0]).toContain("remove .mcp.json and stop generating it");
      expect(messages[1]).toContain('"beta", "gamma"');
      expect(messages[1]).toContain("remove it and stop generating it");
    });

    it("should stay quiet when .mcp.json lists every generated server", async () => {
      // The case of also targeting claudecode, which writes .mcp.json from
      // the same sources.
      const logger = newLogger();
      await writeGenerated({ alpha: { type: "stdio", command: "npx" } });
      await writeFileContent(
        join(testDir, ".mcp.json"),
        JSON.stringify({ mcpServers: { alpha: { command: "npx" } } }),
      );

      await warnIfCopilotcliMcpShadowed({ outputRoot: testDir, logger });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should read the bare format with comments and trailing commas", async () => {
      const logger = newLogger();
      await writeGenerated({ alpha: { type: "stdio", command: "npx" } });
      await writeFileContent(
        join(testDir, ".mcp.json"),
        '{\n  // bare format\n  "alpha": { "command": "npx" },\n}',
      );

      await warnIfCopilotcliMcpShadowed({ outputRoot: testDir, logger });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it.each([
      ["malformed JSON", "{ not json"],
      ["a non-object document", "[]"],
      ["an mcpServers value that is not an object", '{"mcpServers": null}'],
    ])("should warn when .mcp.json holds %s", async (_label, content) => {
      const logger = newLogger();
      await writeGenerated({ alpha: { type: "stdio", command: "npx" } });
      await writeFileContent(join(testDir, ".mcp.json"), content);

      await warnIfCopilotcliMcpShadowed({ outputRoot: testDir, logger });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(".mcp.json exists but cannot be read as an MCP config"),
      );
    });

    it("should warn instead of throwing when .mcp.json cannot be read", async () => {
      const logger = newLogger();
      await writeGenerated({ alpha: { type: "stdio", command: "npx" } });
      await ensureDir(join(testDir, ".mcp.json"));

      await expect(
        warnIfCopilotcliMcpShadowed({ outputRoot: testDir, logger }),
      ).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Could not read .mcp.json"));
    });

    it("should not warn when either file is missing or nothing is generated", async () => {
      const logger = newLogger();

      // Generated servers, no .mcp.json: the common case.
      await writeGenerated({ alpha: { type: "stdio", command: "npx" } });
      await warnIfCopilotcliMcpShadowed({ outputRoot: testDir, logger });

      // An empty generated file next to a .mcp.json.
      await writeGenerated({});
      await writeFileContent(join(testDir, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
      await warnIfCopilotcliMcpShadowed({ outputRoot: testDir, logger });

      // A .mcp.json with no generated file.
      await removeFile(join(testDir, ".github", "mcp.json"));
      await warnIfCopilotcliMcpShadowed({ outputRoot: testDir, logger });

      expect(logger.warn).not.toHaveBeenCalled();
    });
  });
});
