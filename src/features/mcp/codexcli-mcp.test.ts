import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { fallbackLogger } from "../../utils/logger.js";
import { CodexcliMcp } from "./codexcli-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("CodexcliMcp", () => {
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
      const paths = CodexcliMcp.getSettablePaths();

      expect(paths.relativeDirPath).toBe(".codex");
      expect(paths.relativeFilePath).toBe("config.toml");
    });

    it("should return correct paths for global mode", () => {
      const paths = CodexcliMcp.getSettablePaths({ global: true });

      expect(paths.relativeDirPath).toBe(".codex");
      expect(paths.relativeFilePath).toBe("config.toml");
    });
  });

  describe("constructor", () => {
    it("should create instance with valid TOML content", () => {
      const validTomlContent = `[mcpServers.filesystem]
command = "npx"
args = ["-y", "@anthropic-ai/mcp-server-filesystem", "/workspace"]
`;

      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: validTomlContent,
      });

      expect(codexcliMcp).toBeInstanceOf(CodexcliMcp);
      expect(codexcliMcp.getRelativeDirPath()).toBe(".codex");
      expect(codexcliMcp.getRelativeFilePath()).toBe("config.toml");
      expect(codexcliMcp.getFileContent()).toBe(validTomlContent);
    });

    it("should create instance with custom outputRoot", () => {
      const validTomlContent = `[mcpServers]
`;

      const codexcliMcp = new CodexcliMcp({
        outputRoot: "/custom/path",
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: validTomlContent,
      });

      expect(codexcliMcp.getFilePath()).toBe("/custom/path/.codex/config.toml");
    });

    it("should parse TOML content correctly", () => {
      const tomlContent = `[mcpServers."test-server"]
command = "node"
args = ["server.js"]

[mcpServers."test-server".env]
NODE_ENV = "development"
`;

      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const json = codexcliMcp.getToml();
      expect(json.mcpServers).toBeDefined();
      expect((json.mcpServers as any)["test-server"]).toEqual({
        command: "node",
        args: ["server.js"],
        env: {
          NODE_ENV: "development",
        },
      });
    });

    it("should handle empty TOML object", () => {
      const emptyTomlContent = "";

      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: emptyTomlContent,
      });

      expect(codexcliMcp.getToml()).toEqual({});
    });

    it("should validate content by default", () => {
      const validTomlContent = `[mcpServers]
`;

      expect(() => {
        const _instance = new CodexcliMcp({
          relativeDirPath: ".codex",
          relativeFilePath: "config.toml",
          fileContent: validTomlContent,
        });
      }).not.toThrow();
    });

    it("should skip validation when validate is false", () => {
      const validTomlContent = `[mcpServers]
`;

      expect(() => {
        const _instance = new CodexcliMcp({
          relativeDirPath: ".codex",
          relativeFilePath: "config.toml",
          fileContent: validTomlContent,
          validate: false,
        });
      }).not.toThrow();
    });

    it("should throw a path-annotated error for invalid TOML content", () => {
      const invalidTomlContent = "[invalid toml\nkey = ";

      expect(() => {
        const _instance = new CodexcliMcp({
          relativeDirPath: ".codex",
          relativeFilePath: "config.toml",
          fileContent: invalidTomlContent,
        });
      }).toThrow(/Failed to parse Codex CLI config at .*config\.toml/);
    });

    it("should preserve existing TOML content structure", () => {
      const tomlWithComments = `# Codex configuration
[general]
theme = "dark"

# MCP Servers
[mcpServers.filesystem]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
`;

      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlWithComments,
      });

      const json = codexcliMcp.getToml();
      expect((json as any).general).toEqual({ theme: "dark" });
      expect((json.mcpServers as any)?.filesystem).toBeDefined();
    });
  });

  describe("fromFile", () => {
    it("should create instance from file in local mode", async () => {
      const tomlData = `[mcp_servers.filesystem]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "${testDir}"]
`;
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(join(testDir, ".codex/config.toml"), tomlData);

      const codexcliMcp = await CodexcliMcp.fromFile({
        outputRoot: testDir,
        global: false,
      });

      expect(codexcliMcp).toBeInstanceOf(CodexcliMcp);
      expect((codexcliMcp.getToml().mcp_servers as any)?.filesystem).toBeDefined();
      expect(codexcliMcp.getFilePath()).toBe(join(testDir, ".codex/config.toml"));
    });

    it("should create instance from file in global mode", async () => {
      const tomlData = `[mcpServers.filesystem]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "${testDir}"]
`;
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(join(testDir, ".codex/config.toml"), tomlData);

      const codexcliMcp = await CodexcliMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      expect(codexcliMcp).toBeInstanceOf(CodexcliMcp);
      expect((codexcliMcp.getToml().mcpServers as any)?.filesystem).toBeDefined();
      expect(codexcliMcp.getFilePath()).toBe(join(testDir, ".codex/config.toml"));
    });

    it("should create instance from file with custom outputRoot", async () => {
      const customDir = join(testDir, "custom");
      await ensureDir(join(customDir, ".codex"));

      const tomlData = `[mcpServers.git]
command = "node"
args = ["git-server.js"]
`;
      await writeFileContent(join(customDir, ".codex/config.toml"), tomlData);

      const codexcliMcp = await CodexcliMcp.fromFile({
        outputRoot: customDir,
        global: true,
      });

      expect(codexcliMcp.getFilePath()).toBe(join(customDir, ".codex/config.toml"));
      expect((codexcliMcp.getToml().mcpServers as any)?.git).toBeDefined();
    });

    it("should handle validation when validate is true", async () => {
      const tomlData = `[mcpServers."valid-server"]
command = "node"
args = ["server.js"]
`;
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(join(testDir, ".codex/config.toml"), tomlData);

      const codexcliMcp = await CodexcliMcp.fromFile({
        outputRoot: testDir,
        validate: true,
        global: true,
      });

      expect((codexcliMcp.getToml().mcpServers as any)?.["valid-server"]).toBeDefined();
    });

    it("should skip validation when validate is false", async () => {
      const tomlData = `[mcpServers]
`;
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(join(testDir, ".codex/config.toml"), tomlData);

      const codexcliMcp = await CodexcliMcp.fromFile({
        outputRoot: testDir,
        validate: false,
        global: true,
      });

      expect(codexcliMcp.getToml().mcpServers).toBeDefined();
    });

    it("should return empty instance if file does not exist", async () => {
      const codexcliMcp = await CodexcliMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      expect(codexcliMcp).toBeInstanceOf(CodexcliMcp);
      expect(codexcliMcp.getToml()).toEqual({});
    });
  });

  describe("fromRulesyncMcp", () => {
    it("should throw a path-annotated error when the existing config.toml is malformed", async () => {
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(join(testDir, ".codex/config.toml"), "[invalid toml\nkey = ");

      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: { fs: { command: "node" } } }),
      });

      await expect(
        CodexcliMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, global: false }),
      ).rejects.toThrow(/Failed to parse existing Codex CLI config at .*config\.toml/);
    });

    it("should create instance from RulesyncMcp in local mode with new file", async () => {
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

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });

      expect(codexcliMcp).toBeInstanceOf(CodexcliMcp);
      expect(codexcliMcp.getToml().mcp_servers).toEqual(jsonData.mcpServers);
      expect(codexcliMcp.getRelativeDirPath()).toBe(".codex");
      expect(codexcliMcp.getRelativeFilePath()).toBe("config.toml");
    });

    it("should create instance from RulesyncMcp in global mode with new file", async () => {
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

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      expect(codexcliMcp).toBeInstanceOf(CodexcliMcp);
      expect(codexcliMcp.getToml().mcp_servers).toEqual(jsonData.mcpServers);
      expect(codexcliMcp.getRelativeDirPath()).toBe(".codex");
      expect(codexcliMcp.getRelativeFilePath()).toBe("config.toml");
    });

    it("should drop keys Codex rejects for the server's transport (issue #2496)", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            local: {
              command: "node",
              args: ["server.js"],
              oauth: { clientId: "abc" },
              bearer_token_env_var: "TOKEN",
            },
            remote: {
              url: "https://example.com/mcp",
              args: ["--flag"],
              cwd: "/tmp",
              env: { KEY: "value" },
            },
          },
        }),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(codexcliMcp.getToml().mcp_servers).toEqual({
        local: { command: "node", args: ["server.js"] },
        remote: { url: "https://example.com/mcp" },
      });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Dropping 'bearer_token_env_var', 'oauth' from stdio MCP server \"local\"",
        ),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Dropping 'args', 'env', 'cwd' from url-based MCP server \"remote\"",
        ),
      );
    });

    it("should normalize invalid Codex MCP server names and warn when the last collision wins", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            "Postgres MCP - Production - Read Only": { command: "node" },
            "My Server": { command: "first" },
            my_server: { command: "second" },
            "already-valid": { command: "unchanged" },
          },
        }),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(codexcliMcp.getToml().mcp_servers).toEqual({
        postgres_mcp_production_read_only: { command: "node" },
        my_server: { command: "second" },
        "already-valid": { command: "unchanged" },
      });
      expect(warnSpy).toHaveBeenCalledWith(
        'Codex MCP server name collision: "My Server" and "my_server" both normalize to "my_server"; "my_server" (processed last) overwrites "My Server".',
      );
    });

    it("should keep non-representable server names via a stable hash fallback instead of dropping them", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            // Fully non-ASCII: normalizes to an empty string.
            日本語サーバー: { command: "node", args: ["jp.js"] },
            // Pure symbols: normalizes to an empty string.
            "!!!": { command: "node", args: ["bang.js"] },
            // Normalizes to the prototype-pollution key "constructor".
            "constructor!": { command: "safe" },
          },
        }),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(codexcliMcp.getToml().mcp_servers).toEqual({
        mcp_e212d0c9: { command: "node", args: ["jp.js"] },
        mcp_e84c538e: { command: "node", args: ["bang.js"] },
        mcp_f3634b38: { command: "safe" },
      });
      expect(warnSpy).toHaveBeenCalledWith(
        'MCP server "日本語サーバー" cannot be represented as a Codex MCP server name (ASCII [a-zA-Z0-9_-] only), so the stable fallback name "mcp_e212d0c9" was used. Rename the server in .rulesync/mcp.jsonc to choose a readable Codex name.',
      );
    });

    it("should preserve unmanaged scalar params such as model on regeneration", async () => {
      const existingToml = [
        'model = "gpt-5.4"',
        'model_reasoning_effort = "high"',
        'approval_policy = "on-request"',
        "",
        "[mcp_servers.old-server]",
        'command = "deno"',
        "",
      ].join("\n");
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(join(testDir, ".codex/config.toml"), existingToml);

      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { "new-server": { command: "node" } },
        }),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const json = codexcliMcp.getToml();
      expect(json.model).toBe("gpt-5.4");
      expect(json.model_reasoning_effort).toBe("high");
      expect(json.approval_policy).toBe("on-request");
      // `mcp_servers` is the MCP feature's owned key: replaced wholesale.
      expect(json.mcp_servers).toEqual({ "new-server": { command: "node" } });
    });

    it("should preserve existing TOML content when adding MCP servers", async () => {
      // Create existing config.toml with some content
      const existingToml = `[general]
theme = "dark"
language = "en"

[editor]
fontSize = 14
`;
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(join(testDir, ".codex/config.toml"), existingToml);

      const jsonData = {
        mcpServers: {
          "new-server": {
            command: "node",
            args: ["new-server.js"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const json = codexcliMcp.getToml();
      expect(json.general).toEqual({ theme: "dark", language: "en" });
      expect(json.editor).toEqual({ fontSize: 14 });
      expect(json.mcp_servers).toEqual(jsonData.mcpServers);
    });

    it("should preserve per-tool approval_mode decisions on regenerate (#1709)", async () => {
      // Codex's CLI writes nested `[mcp_servers.<server>.tools.<tool>]` tables
      // with `approval_mode` when the user approves an MCP tool. rulesync does
      // not model this, so a regenerate must not wipe these saved approvals.
      const existingToml = `[mcp_servers.playwright]
command = "npx"
args = ["@playwright/mcp@latest"]

[mcp_servers.playwright.tools.browser_navigate]
approval_mode = "approve"

[mcp_servers.playwright.tools.browser_click]
approval_mode = "approve"
`;
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(join(testDir, ".codex/config.toml"), existingToml);

      const jsonData = {
        mcpServers: {
          playwright: {
            command: "npx",
            args: ["@playwright/mcp@latest"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const servers = codexcliMcp.getToml().mcp_servers as Record<string, Record<string, unknown>>;
      // The rulesync-owned fields are present...
      expect(servers.playwright?.command).toBe("npx");
      expect(servers.playwright?.args).toEqual(["@playwright/mcp@latest"]);
      // ...and the user's saved per-tool approval decisions survive.
      expect(servers.playwright?.tools).toEqual({
        browser_navigate: { approval_mode: "approve" },
        browser_click: { approval_mode: "approve" },
      });
    });

    it("drops a canonical tools array and keeps the existing approval table (#2496)", async () => {
      // Codex reads `tools` as a per-tool approval table, so a canonical
      // `tools` string array would be a serde type error that fails the whole
      // server entry. It is dropped with a warning, which leaves the user's
      // saved approval table as the value that survives.
      const existingToml = `[mcp_servers.srv]
command = "node"

[mcp_servers.srv.tools.some_tool]
approval_mode = "approve"
`;
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(join(testDir, ".codex/config.toml"), existingToml);

      const jsonData = {
        mcpServers: {
          srv: { command: "node", tools: ["explicit_tool"] },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const servers = codexcliMcp.getToml().mcp_servers as Record<string, Record<string, unknown>>;
      // The canonical array never reaches the file; the approval table does.
      expect(servers.srv?.tools).toEqual({ some_tool: { approval_mode: "approve" } });
    });

    it("writes codexcliTools authored in the codexcli block as Codex's tools table (#3318)", async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.jsonc",
        fileContent: JSON.stringify({
          mcpServers: {},
          codexcli: {
            mcpServers: {
              example: {
                type: "http",
                url: "https://example.com/mcp",
                default_tools_approval_mode: "writes",
                codexcliTools: { example_tool: { approval_mode: "approve" } },
              },
            },
          },
        }),
        validate: true,
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcp.forTarget({ toolTarget: "codexcli" }),
      });

      const content = codexcliMcp.getFileContent();
      expect(content).toContain("[mcp_servers.example.tools.example_tool]");
      expect(content).not.toContain("codexcliTools");
      const servers = codexcliMcp.getToml().mcp_servers as Record<string, Record<string, unknown>>;
      expect(servers.example).toEqual({
        url: "https://example.com/mcp",
        default_tools_approval_mode: "writes",
        tools: { example_tool: { approval_mode: "approve" } },
      });
    });

    it("merges authored codexcliTools over saved approvals field by field (#3318)", async () => {
      // Saved approvals for tools and fields the source does not name survive
      // (#1709); an authored field wins.
      const existingToml = `[mcp_servers.srv]
command = "node"

[mcp_servers.srv.tools.saved_only]
approval_mode = "approve"

[mcp_servers.srv.tools.both]
approval_mode = "approve"

[mcp_servers.srv.tools.limit_only]
approval_mode = "approve"
`;
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(join(testDir, ".codex/config.toml"), existingToml);

      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            srv: {
              command: "node",
              codexcliTools: {
                both: { approval_mode: "prompt" },
                authored_only: { approval_mode: "writes" },
                limit_only: { output_token_limit: 2000 },
              },
            },
          },
        }),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      const servers = codexcliMcp.getToml().mcp_servers as Record<string, Record<string, unknown>>;
      expect(servers.srv?.tools).toEqual({
        saved_only: { approval_mode: "approve" },
        both: { approval_mode: "prompt" },
        authored_only: { approval_mode: "writes" },
        limit_only: { approval_mode: "approve", output_token_limit: 2000 },
      });
      expect(codexcliMcp.getFileContent()).toContain("output_token_limit = 2000");
    });

    it("drops malformed codexcliTools entries and a canonical tools array on generate (#3318)", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            srv: {
              command: "node",
              tools: ["allowlisted"],
              codexcliTools: {
                good: { approval_mode: "approve" },
                bad: { approval_mode: "always" },
              },
            },
          },
        }),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      const servers = codexcliMcp.getToml().mcp_servers as Record<string, Record<string, unknown>>;
      expect(servers.srv?.tools).toEqual({ good: { approval_mode: "approve" } });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("'codexcliTools.bad'"));
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("'codexcliTools' for per-tool approval modes"),
      );
    });

    it("round-trips codexcliTools through import and generate (#3318)", async () => {
      const original = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: `[mcp_servers.srv]\nurl = "https://example.com/mcp"\n\n[mcp_servers.srv.tools.t]\napproval_mode = "approve"\n`,
      });

      const regenerated = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: original.toRulesyncMcp(),
      });

      expect(regenerated.getToml().mcp_servers).toEqual(original.getToml().mcp_servers);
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

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      expect(codexcliMcp.getFilePath()).toBe(join(testDir, ".codex/config.toml"));
      expect(codexcliMcp.getToml().mcp_servers).toEqual(jsonData.mcpServers);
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

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        validate: true,
        global: true,
      });

      expect(codexcliMcp.getToml().mcp_servers).toEqual(jsonData.mcpServers);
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

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        validate: false,
        global: true,
      });

      expect(codexcliMcp.getToml().mcp_servers).toBeUndefined();
    });

    it("should retract mcp_servers when no server is left, keeping unrelated keys", async () => {
      await writeFileContent(
        join(testDir, ".codex", "config.toml"),
        'model = "gpt-5"\n\n[mcp_servers.old]\ncommand = "old"\n',
      );
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      // An empty `[mcp_servers]` table would leave a managed key behind that
      // states nothing; the key is removed and the user's `model` survives.
      expect(codexcliMcp.getToml()).toEqual({ model: "gpt-5" });
    });

    // codex CLI rejects empty `[mcp_servers.X.env]` for remote transports
    // (sse / http / streamable_http) with: "env is not supported for
    // streamable_http". The recursive `removeEmptyEntries` strip handles all
    // three transport types uniformly.
    it.each(["sse", "http", "streamable_http"] as const)(
      "should strip empty env object from remote (%s) server and preserve other fields",
      async (transport) => {
        const jsonData = {
          mcpServers: {
            "aws-knowledge": {
              type: transport,
              url: "https://knowledge-mcp.global.api.aws",
              env: {},
            },
          },
        };
        const rulesyncMcp = new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify(jsonData),
        });

        const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp,
          global: true,
        });

        const server = (
          codexcliMcp.getToml().mcp_servers as Record<string, Record<string, unknown>>
        )?.["aws-knowledge"];
        expect(server).toBeDefined();
        expect(server!.env).toBeUndefined();
        // Defensive: assert non-env fields survive the strip. The canonical
        // `type` is not written — Codex infers the transport from `url`.
        expect(server!.type).toBeUndefined();
        expect(server!.url).toBe("https://knowledge-mcp.global.api.aws");
      },
    );

    it("should strip empty env object from stdio server and preserve other fields", async () => {
      const jsonData = {
        mcpServers: {
          local: {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            env: {},
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const server = (
        codexcliMcp.getToml().mcp_servers as Record<string, Record<string, unknown>>
      )?.["local"];
      expect(server).toBeDefined();
      expect(server!.env).toBeUndefined();
      // Defensive: assert non-env fields survive the strip.
      expect(server!.command).toBe("node");
      expect(server!.args).toEqual(["server.js"]);
    });

    it("should preserve populated env table on stdio server", async () => {
      const jsonData = {
        mcpServers: {
          local: {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            env: { NODE_ENV: "production" },
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const server = (
        codexcliMcp.getToml().mcp_servers as Record<string, Record<string, unknown>>
      )?.["local"];
      expect(server).toBeDefined();
      expect(server!.env).toEqual({ NODE_ENV: "production" });
      // Defensive: command/args also survive.
      expect(server!.command).toBe("node");
      expect(server!.args).toEqual(["server.js"]);
    });

    it("should not emit .env] in serialized TOML for server with env: {}", async () => {
      // The actual failure mode is smol-toml emitting a `[mcp_servers.X.env]`
      // header that Codex CLI rejects. This test asserts directly on the
      // serialized TOML string to map to the Codex 0.130+ rejection condition.
      const jsonData = {
        mcpServers: {
          "aws-knowledge": {
            type: "streamable_http",
            url: "https://knowledge-mcp.global.api.aws",
            env: {},
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      expect(codexcliMcp.getFileContent()).not.toContain(".env]");
    });

    it("should preserve array elements verbatim even when they are empty objects", async () => {
      // Arrays are not recursed into by removeEmptyEntries. If an array
      // element is a plain object like `{}`, it survives unmodified so the
      // empty inline table is preserved in TOML output. This boundary is
      // intentional: the current mcp_servers.* schema is a map, not an
      // array, and an empty inline table in TOML (`[{}, "a"]`) differs from
      // a table header (`[mcp_servers.X.env]`) that Codex CLI rejects.
      const jsonData = {
        mcpServers: {
          local: {
            type: "stdio",
            command: "node",
            args: [{}, { flag: "--verbose" }],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const server = (
        codexcliMcp.getToml().mcp_servers as Record<string, Record<string, unknown>>
      )?.["local"];
      expect(server).toBeDefined();
      expect(server!.args).toEqual([{}, { flag: "--verbose" }]);
    });

    it("should strip prototype-pollution keys at server-name level on outbound conversion", async () => {
      // Use JSON string so that `__proto__` becomes an own enumerable
      // property rather than setting the prototype of the object literal.
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: `{
          "mcpServers": {
            "__proto__": { "command": "evil" },
            "constructor": { "command": "evil" },
            "prototype": { "command": "evil" },
            "ok": { "type": "stdio", "command": "node", "args": ["server.js"] }
          }
        }`,
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const servers = codexcliMcp.getToml().mcp_servers as Record<string, unknown>;
      expect(Object.hasOwn(servers, "__proto__")).toBe(false);
      expect(Object.hasOwn(servers, "constructor")).toBe(false);
      expect(Object.hasOwn(servers, "prototype")).toBe(false);
      expect(Object.hasOwn(servers, "ok")).toBe(true);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it("should strip prototype-pollution keys at config-key level on outbound conversion", async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: `{
          "mcpServers": {
            "local": {
              "type": "stdio",
              "command": "node",
              "args": ["server.js"],
              "__proto__": "x",
              "constructor": "x",
              "prototype": "x"
            }
          }
        }`,
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const server = (
        codexcliMcp.getToml().mcp_servers as Record<string, Record<string, unknown>>
      )?.["local"];
      expect(server).toBeDefined();
      expect(Object.hasOwn(server!, "__proto__")).toBe(false);
      expect(Object.hasOwn(server!, "constructor")).toBe(false);
      expect(Object.hasOwn(server!, "prototype")).toBe(false);
      expect(server!.command).toBe("node");
    });

    it("should strip prototype-pollution keys in nested env via removeEmptyEntries", async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: `{
          "mcpServers": {
            "local": {
              "type": "stdio",
              "command": "node",
              "args": ["server.js"],
              "env": { "__proto__": "x", "NODE_ENV": "production" }
            }
          }
        }`,
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const server = (
        codexcliMcp.getToml().mcp_servers as Record<string, Record<string, unknown>>
      )?.["local"];
      expect(server).toBeDefined();
      const env = server!.env as Record<string, unknown>;
      expect(Object.hasOwn(env, "__proto__")).toBe(false);
      expect(env.NODE_ENV).toBe("production");
    });

    it("should strip prototype-pollution server-name keys on inbound conversion", () => {
      // smol-toml installs `__proto__` as an own enumerable data property
      // (via `Object.defineProperty`), so this round-trip exercises the
      // `PROTOTYPE_POLLUTION_KEYS.has(name)` guard in convertFromCodexFormat.
      const tomlContent = `[mcp_servers."__proto__"]
command = "evil"

[mcp_servers.ok]
command = "node"
args = ["server.js"]
`;

      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();
      const parsed = JSON.parse(rulesyncMcp.getFileContent()) as {
        mcpServers: Record<string, unknown>;
      };
      expect(Object.hasOwn(parsed.mcpServers, "__proto__")).toBe(false);
      expect(Object.hasOwn(parsed.mcpServers, "ok")).toBe(true);
    });

    it("should convert disabled: true to enabled = false in codex format", async () => {
      const jsonData = {
        mcpServers: {
          "disabled-server": {
            command: "node",
            args: ["server.js"],
            disabled: true,
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers["disabled-server"].enabled).toBe(false);
      expect(mcpServers["disabled-server"].disabled).toBeUndefined();
    });

    it("should convert enabledTools to enabled_tools in codex format", async () => {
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

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers["my-server"].enabled_tools).toEqual(["search", "list"]);
      expect(mcpServers["my-server"].enabledTools).toBeUndefined();
    });

    it("should convert disabledTools to disabled_tools in codex format", async () => {
      const jsonData = {
        mcpServers: {
          "my-server": {
            command: "node",
            args: ["server.js"],
            disabledTools: ["write", "delete"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers["my-server"].disabled_tools).toEqual(["write", "delete"]);
      expect(mcpServers["my-server"].disabledTools).toBeUndefined();
    });

    it("should convert both enabledTools and disabledTools in codex format", async () => {
      const jsonData = {
        mcpServers: {
          "my-server": {
            command: "node",
            args: ["server.js"],
            enabledTools: ["search"],
            disabledTools: ["delete"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers["my-server"].enabled_tools).toEqual(["search"]);
      expect(mcpServers["my-server"].disabled_tools).toEqual(["delete"]);
    });

    it("should rename source envVars (camelCase) to codex env_vars (snake_case)", async () => {
      // The source schema uses `envVars` (camelCase) for consistency with
      // `enabledTools`/`disabledTools`. The codex generator renames it to
      // `env_vars` (snake_case) to match codex's native config.toml format.
      // Source:
      //   "pal": { ..., "envVars": ["OPENAI_API_KEY", "JIRA_PERSONAL_TOKEN"] }
      // Output:
      //   [mcp_servers.pal]
      //   env_vars = ["OPENAI_API_KEY", "JIRA_PERSONAL_TOKEN"]
      const jsonData = {
        mcpServers: {
          pal: {
            type: "stdio",
            command: "uvx",
            args: ["pal-mcp-server"],
            envVars: ["OPENAI_API_KEY", "JIRA_PERSONAL_TOKEN"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      // Output uses snake_case (codex native).
      expect(mcpServers.pal.env_vars).toEqual(["OPENAI_API_KEY", "JIRA_PERSONAL_TOKEN"]);
      // Source key (camelCase) must NOT appear in codex output.
      expect(mcpServers.pal.envVars).toBeUndefined();
      // Defensive: other fields survive.
      expect(mcpServers.pal.command).toBe("uvx");
      expect(mcpServers.pal.args).toEqual(["pal-mcp-server"]);
    });

    it("should carry env_vars object entries that name a source environment", async () => {
      // Codex accepts `{ name, source }` entries alongside bare names, where
      // `source = "remote"` reads the variable from the remote executor
      // environment. https://learn.chatgpt.com/docs/extend/mcp
      const jsonData = {
        mcpServers: {
          pal: {
            type: "stdio",
            command: "uvx",
            envVars: ["LOCAL_TOKEN", { name: "REMOTE_TOKEN", source: "remote" }],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers.pal.env_vars).toEqual([
        "LOCAL_TOKEN",
        { name: "REMOTE_TOKEN", source: "remote" },
      ]);
    });

    it("should write experimentalEnvironment as environment_id", async () => {
      const jsonData = {
        mcpServers: {
          pal: { type: "stdio", command: "uvx", experimentalEnvironment: "remote" },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers.pal.environment_id).toBe("remote");
      expect(mcpServers.pal.experimental_environment).toBeUndefined();
      expect(mcpServers.pal.experimentalEnvironment).toBeUndefined();
    });

    it("should let an explicit environment_id win over experimentalEnvironment", async () => {
      const jsonData = {
        mcpServers: {
          pal: {
            type: "stdio",
            command: "uvx",
            experimentalEnvironment: "remote",
            environment_id: "executor-a",
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      expect((codexcliMcp.getToml().mcp_servers as any).pal.environment_id).toBe("executor-a");
    });

    it("should fall back to experimentalEnvironment when environment_id is not a string", async () => {
      vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            pal: { command: "uvx", experimentalEnvironment: "remote", environment_id: 1 },
          },
        }),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      expect((codexcliMcp.getToml().mcp_servers as any).pal.environment_id).toBe("remote");
    });

    it("should drop a non-string environment_id that would fail the whole config.toml", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const jsonData = {
        mcpServers: { pal: { type: "stdio", command: "uvx", environment_id: 1 } },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const server = (codexcliMcp.getToml().mcp_servers as any).pal;
      expect(server.environment_id).toBeUndefined();
      expect(server.command).toBe("uvx");
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Dropping 'environment_id' from MCP server \"pal\""),
      );
    });

    it.each([
      ["is blank", { http_headers_helper: "  " }, "not a non-empty command string"],
      ["is not a string", { http_headers_helper: 1 }, "not a non-empty command string"],
      [
        "runs in a non-local environment",
        { http_headers_helper: "/usr/local/bin/headers", experimentalEnvironment: "remote" },
        'environment_id = "remote"',
      ],
    ])(
      "should drop an http_headers_helper that %s, since Codex rejects the whole file",
      async (_label, extra, reason) => {
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        const jsonData = {
          mcpServers: { remote: { type: "http", url: "https://mcp.example.com", ...extra } },
        };
        const rulesyncMcp = new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify(jsonData),
        });

        const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp,
          global: true,
        });

        const server = (codexcliMcp.getToml().mcp_servers as any).remote;
        expect(server.http_headers_helper).toBeUndefined();
        expect(server.url).toBe("https://mcp.example.com");
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("Dropping 'http_headers_helper' from MCP server \"remote\""),
        );
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(reason));
      },
    );

    it("should keep an http_headers_helper on a server in the local environment", async () => {
      const jsonData = {
        mcpServers: {
          remote: {
            type: "http",
            url: "https://mcp.example.com",
            http_headers_helper: "/usr/local/bin/headers",
            experimentalEnvironment: "local",
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const server = (codexcliMcp.getToml().mcp_servers as any).remote;
      expect(server.http_headers_helper).toBe("/usr/local/bin/headers");
      expect(server.environment_id).toBe("local");
    });

    it("should write headers as http_headers on a url server (#2496)", async () => {
      const jsonData = {
        mcpServers: {
          remote: {
            type: "http",
            url: "https://mcp.example.com",
            headers: { Authorization: "Bearer token" },
          },
        },
      };
      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify(jsonData),
        }),
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers.remote.http_headers).toEqual({ Authorization: "Bearer token" });
      // Codex has no `headers` key, so the canonical spelling must not linger.
      expect(mcpServers.remote.headers).toBeUndefined();
    });

    describe("preserveUnowned (#4025)", () => {
      const existingConfig = [
        'model = "gpt-5"',
        "",
        "[mcp_servers.app_managed]",
        'command = "/path/to/app-managed-server"',
        "args = []",
        "",
        "[mcp_servers.shared]",
        'command = "old"',
        "",
      ].join("\n");

      const makeRulesyncMcp = (mcpServers: Record<string, unknown>) =>
        new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify({ mcpServers }),
        });

      const generate = async ({
        mcpServers,
        preserveUnowned,
      }: {
        mcpServers: Record<string, unknown>;
        preserveUnowned?: boolean;
      }) => {
        const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: makeRulesyncMcp(mcpServers),
          global: true,
          ...(preserveUnowned === undefined ? {} : { preserveUnowned }),
        });
        await writeFileContent(codexcliMcp.getFilePath(), codexcliMcp.getFileContent());
        return codexcliMcp;
      };

      beforeEach(async () => {
        await ensureDir(join(testDir, ".codex"));
        await writeFileContent(join(testDir, ".codex/config.toml"), existingConfig);
      });

      it("should replace the whole mcp_servers table by default", async () => {
        const codexcliMcp = await generate({
          mcpServers: { context7: { command: "npx", args: ["context7"] } },
        });

        expect(codexcliMcp.getToml().mcp_servers).toEqual({
          context7: { command: "npx", args: ["context7"] },
        });
        expect(codexcliMcp.getToml().model).toBe("gpt-5");
      });

      it("should keep servers the sources do not declare and let declared ones win", async () => {
        const codexcliMcp = await generate({
          mcpServers: {
            context7: { command: "npx", args: ["context7"] },
            shared: { command: "new" },
          },
          preserveUnowned: true,
        });

        expect(codexcliMcp.getToml().mcp_servers).toEqual({
          app_managed: { command: "/path/to/app-managed-server", args: [] },
          context7: { command: "npx", args: ["context7"] },
          shared: { command: "new" },
        });
        expect(codexcliMcp.getToml().model).toBe("gpt-5");
      });

      it("should produce byte-identical output when generated twice", async () => {
        const mcpServers = { context7: { command: "npx", args: ["context7"] } };
        const first = await generate({ mcpServers, preserveUnowned: true });
        const second = await generate({ mcpServers, preserveUnowned: true });

        expect(second.getFileContent()).toBe(first.getFileContent());
        expect(Object.keys(second.getToml().mcp_servers as object).toSorted()).toEqual([
          "app_managed",
          "context7",
          "shared",
        ]);
      });

      it("should keep unowned servers when the sources declare none", async () => {
        const first = await generate({ mcpServers: {}, preserveUnowned: true });
        const second = await generate({ mcpServers: {}, preserveUnowned: true });

        expect(second.getToml().mcp_servers).toEqual({
          app_managed: { command: "/path/to/app-managed-server", args: [] },
          shared: { command: "old" },
        });
        expect(second.getFileContent()).toBe(first.getFileContent());
      });

      it("should not carry over a declared server dropped for an invalid transport", async () => {
        vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        const codexcliMcp = await generate({
          mcpServers: { shared: { command: [] } },
          preserveUnowned: true,
        });

        expect(codexcliMcp.getToml().mcp_servers).toEqual({
          app_managed: { command: "/path/to/app-managed-server", args: [] },
        });
      });

      it("should not carry over a declared server under its normalized Codex name", async () => {
        vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        const codexcliMcp = await generate({
          mcpServers: { "App Managed": { command: [] } },
          preserveUnowned: true,
        });

        expect(codexcliMcp.getToml().mcp_servers).toEqual({ shared: { command: "old" } });
      });

      it("should not carry over a declared server dropped for having no configuration", async () => {
        vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        const codexcliMcp = await generate({
          mcpServers: { shared: { env: {} } },
          preserveUnowned: true,
        });

        expect(codexcliMcp.getToml().mcp_servers).toEqual({
          app_managed: { command: "/path/to/app-managed-server", args: [] },
        });
      });
    });

    describe("environment variable references (#3170)", () => {
      const generate = async (mcpServers: Record<string, unknown>) => {
        const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: new RulesyncMcp({
            relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
            relativeFilePath: ".mcp.json",
            fileContent: JSON.stringify({ mcpServers }),
          }),
        });
        return codexcliMcp.getToml().mcp_servers as any;
      };

      it("should convert Bearer and whole-value references into Codex env-sourced keys", async () => {
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        const mcpServers = await generate({
          remote: {
            type: "http",
            url: "https://mcp.example.com/mcp",
            headers: {
              Authorization: "Bearer ${API_KEY}",
              "X-Api-Key": "${OTHER_KEY}",
              "X-Static": "static-value",
            },
          },
        });

        expect(mcpServers.remote).toEqual({
          url: "https://mcp.example.com/mcp",
          bearer_token_env_var: "API_KEY",
          env_http_headers: { "X-Api-Key": "OTHER_KEY" },
          http_headers: { "X-Static": "static-value" },
        });
        expect(warnSpy).not.toHaveBeenCalled();
      });

      it("should match the Authorization header name and Bearer scheme case-insensitively", async () => {
        const mcpServers = await generate({
          remote: { url: "https://mcp.example.com", headers: { authorization: "bearer ${TOKEN}" } },
        });

        expect(mcpServers.remote.bearer_token_env_var).toBe("TOKEN");
        expect(mcpServers.remote.http_headers).toBeUndefined();
      });

      it("should keep references Codex cannot express verbatim and warn with server and field", async () => {
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        const mcpServers = await generate({
          "api-server": {
            type: "http",
            url: "${API_BASE_URL:-https://api.example.com}/mcp",
            headers: {
              "X-Prefixed": "key-${API_KEY}",
              "X-Default": "${API_KEY:-fallback}",
            },
          },
        });

        expect(mcpServers["api-server"]).toEqual({
          url: "${API_BASE_URL:-https://api.example.com}/mcp",
          http_headers: { "X-Prefixed": "key-${API_KEY}", "X-Default": "${API_KEY:-fallback}" },
        });
        const messages = warnSpy.mock.calls.map(([message]) => String(message));
        expect(messages.some((m) => m.includes('"api-server"') && m.includes("'url'"))).toBe(true);
        expect(
          messages.some((m) => m.includes('"api-server"') && m.includes("header 'X-Prefixed'")),
        ).toBe(true);
        expect(
          messages.some((m) => m.includes('"api-server"') && m.includes("header 'X-Default'")),
        ).toBe(true);
        // Warnings name the field only; values may carry secrets.
        expect(
          messages.every((m) => !m.includes("key-${API_KEY}") && !m.includes("API_BASE_URL:-")),
        ).toBe(true);
      });

      it("should let explicit bearer_token_env_var and env_http_headers win over derived ones", async () => {
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        const mcpServers = await generate({
          remote: {
            url: "https://mcp.example.com",
            bearer_token_env_var: "EXPLICIT_TOKEN",
            env_http_headers: { "X-Api-Key": "EXPLICIT_KEY" },
            headers: {
              Authorization: "Bearer ${DERIVED_TOKEN}",
              "X-Api-Key": "${DERIVED_KEY}",
              "X-Other": "${OTHER}",
            },
          },
        });

        expect(mcpServers.remote.bearer_token_env_var).toBe("EXPLICIT_TOKEN");
        expect(mcpServers.remote.env_http_headers).toEqual({
          "X-Api-Key": "EXPLICIT_KEY",
          "X-Other": "OTHER",
        });
        // The explicit bearer already supplies Authorization, so the derived
        // header is dropped rather than also sent as a literal.
        expect(mcpServers.remote.http_headers).toBeUndefined();
        expect(warnSpy).not.toHaveBeenCalled();
      });

      it("should still drop headers with references from a stdio server", async () => {
        vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        const mcpServers = await generate({
          local: { command: "node", headers: { Authorization: "Bearer ${TOKEN}" } },
        });

        expect(mcpServers.local).toEqual({ command: "node" });
      });
    });

    it("should drop headers from a stdio server rather than fail the entry (#2496)", async () => {
      // Codex errors with "http_headers is not supported for stdio", which
      // would take the whole server entry down.
      const jsonData = {
        mcpServers: {
          local: { command: "node", headers: { Authorization: "Bearer token" } },
        },
      };
      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify(jsonData),
        }),
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers.local.http_headers).toBeUndefined();
      expect(mcpServers.local.headers).toBeUndefined();
      expect(mcpServers.local.command).toBe("node");
    });

    it("should convert millisecond timeouts into Codex's second-based keys (#2496)", async () => {
      const jsonData = {
        mcpServers: {
          srv: { command: "node", timeout: 30000, networkTimeout: 1500 },
        },
      };
      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify(jsonData),
        }),
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers.srv.tool_timeout_sec).toBe(30);
      // A sub-second remainder stays fractional; Codex reads both as f64.
      expect(mcpServers.srv.startup_timeout_sec).toBe(1.5);
      expect(mcpServers.srv.timeout).toBeUndefined();
      expect(mcpServers.srv.networkTimeout).toBeUndefined();
    });

    it("should drop canonical keys Codex has no counterpart for (#2496)", async () => {
      const jsonData = {
        mcpServers: {
          srv: {
            type: "http",
            transport: "http",
            url: "https://mcp.example.com",
            alwaysAllow: ["read"],
            trust: true,
          },
        },
      };
      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify(jsonData),
        }),
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers.srv).toEqual({ url: "https://mcp.example.com" });
    });

    it("should warn and drop timeouts and headers Codex would reject (#2496)", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const jsonData = {
        mcpServers: {
          // A negative timeout makes Codex's `Duration::try_from_secs_f64`
          // fail, which takes down the whole config.toml.
          bad: { command: "node", timeout: -1000, networkTimeout: "30s", headers: 42 },
        },
      };
      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify(jsonData),
        }),
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers.bad).toEqual({ command: "node" });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("'timeout'"));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("'networkTimeout'"));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("'headers'"));
    });

    it("should warn when dropping the canonical tools array (#2496)", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify({
            mcpServers: { srv: { command: "node", tools: ["alpha"] } },
          }),
        }),
      });

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Dropping 'tools'"));
    });

    it("should accept the raw snake_case spelling of experimental_environment", async () => {
      // What someone copying a server out of a codex config.toml writes. It is
      // stripped for every other tool, so it has to be re-read here or it would
      // reach nothing at all.
      const jsonData = {
        mcpServers: {
          pal: { type: "stdio", command: "uvx", experimental_environment: "remote" },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers.pal.environment_id).toBe("remote");
      expect(mcpServers.pal.experimental_environment).toBeUndefined();
    });

    it("should drop an env_vars entry carrying a key Codex would reject", async () => {
      // Upstream's McpServerEnvVar is deny_unknown_fields, so one stray key
      // makes Codex reject the whole config.toml rather than this one entry.
      const jsonData = {
        mcpServers: {
          pal: {
            command: "uvx",
            envVars: [{ name: "A", unexpected: true }],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers.pal.env_vars).toBeUndefined();
      expect(mcpServers.pal.command).toBe("uvx");
    });

    it("should let the canonical experimentalEnvironment win over the raw spelling", async () => {
      const jsonData = {
        mcpServers: {
          pal: {
            command: "uvx",
            experimentalEnvironment: "remote",
            experimental_environment: "local",
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers.pal.environment_id).toBe("remote");
    });

    it("should coexist envVars and env on the same server", async () => {
      // `envVars` (list of names inherited from shell) and `env` (literal
      // name→value map) are distinct concepts. Both must serialize correctly
      // on the same server.
      const jsonData = {
        mcpServers: {
          pal: {
            type: "stdio",
            command: "uvx",
            args: ["pal-mcp-server"],
            envVars: ["OPENAI_API_KEY"],
            env: { LOG_LEVEL: "debug" },
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const server = (codexcliMcp.getToml().mcp_servers as any).pal;
      expect(server.env_vars).toEqual(["OPENAI_API_KEY"]);
      expect(server.env).toEqual({ LOG_LEVEL: "debug" });
    });

    it("should not leak rulesync-only fields into codex output", async () => {
      const jsonData = {
        mcpServers: {
          pal: {
            type: "stdio",
            command: "uvx",
            args: ["pal-mcp-server"],
            envVars: ["OPENAI_API_KEY"],
            targets: ["codexcli"],
            description: "PAL MCP server",
            exposed: true,
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const server = (codexcliMcp.getToml().mcp_servers as any).pal;
      expect(server.env_vars).toEqual(["OPENAI_API_KEY"]);
      expect(server.targets).toBeUndefined();
      expect(server.description).toBeUndefined();
      expect(server.exposed).toBeUndefined();
    });

    it("should round-trip envVars through codex import", async () => {
      // codex config.toml → toRulesyncMcp() → rulesync representation must
      // expose `envVars` in source schema form (camelCase).
      const tomlContent = `[mcp_servers.pal]
type = "stdio"
command = "uvx"
args = ["pal-mcp-server"]
env_vars = ["OPENAI_API_KEY"]
`;
      const codexcliMcp = new CodexcliMcp({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();
      const json = JSON.parse(rulesyncMcp.getFileContent());

      expect(json.mcpServers.pal.envVars).toEqual(["OPENAI_API_KEY"]);
      expect(json.mcpServers.pal.env_vars).toBeUndefined();
    });

    it("should ignore malformed codex array fields when importing", () => {
      const tomlContent = `[mcp_servers.pal]
type = "stdio"
command = "uvx"
env_vars = [1, 2, 3]
enabled_tools = ["read", 2]
disabled_tools = [false]
`;
      const codexcliMcp = new CodexcliMcp({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();
      const json = JSON.parse(rulesyncMcp.getFileContent());

      expect(json.mcpServers.pal.envVars).toBeUndefined();
      expect(json.mcpServers.pal.enabledTools).toBeUndefined();
      expect(json.mcpServers.pal.disabledTools).toBeUndefined();
      expect(json.mcpServers.pal.command).toBe("uvx");
    });

    it("should convert enabledTools/disabledTools for multiple servers", async () => {
      const jsonData = {
        mcpServers: {
          "server-a": {
            command: "node",
            args: ["a.js"],
            disabledTools: ["write"],
          },
          "server-b": {
            command: "node",
            args: ["b.js"],
            enabledTools: ["read"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers["server-a"].disabled_tools).toEqual(["write"]);
      expect(mcpServers["server-b"].enabled_tools).toEqual(["read"]);
    });

    it("should not include tool keys when no enabledTools/disabledTools are specified", async () => {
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

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers["test-server"].enabled_tools).toBeUndefined();
      expect(mcpServers["test-server"].disabled_tools).toBeUndefined();
    });

    it("should handle complex nested MCP server configuration", async () => {
      const jsonData = {
        mcpServers: {
          "complex-server": {
            command: "node",
            args: ["complex-server.js", "--port", "3000", "--ssl"],
            env: {
              NODE_ENV: "production",
              DEBUG: "mcp:*",
              SSL_CERT: "/path/to/cert",
            },
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      expect(codexcliMcp.getToml().mcp_servers).toEqual(jsonData.mcpServers);
    });
  });

  describe("toRulesyncMcp", () => {
    it("should convert to RulesyncMcp with default configuration", () => {
      const tomlContent = `[mcp_servers.filesystem]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();

      expect(rulesyncMcp).toBeInstanceOf(RulesyncMcp);
      expect(rulesyncMcp.getRelativeDirPath()).toBe(RULESYNC_RELATIVE_DIR_PATH);
      expect(rulesyncMcp.getRelativeFilePath()).toBe("mcp.jsonc");

      const json = JSON.parse(rulesyncMcp.getFileContent());
      expect((json.mcpServers as any)?.filesystem).toBeDefined();
    });

    it("should import environment_id as experimentalEnvironment (#2496)", () => {
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: `[mcp_servers.pal]\ncommand = "uvx"\nenvironment_id = "remote"\n`,
      });

      const server = JSON.parse(codexcliMcp.toRulesyncMcp().getFileContent()).mcpServers.pal;
      expect(server.experimentalEnvironment).toBe("remote");
      expect(server.environment_id).toBeUndefined();
    });

    it("should lift the retired experimental_environment key with a warning (#2496)", () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: `[mcp_servers.pal]\ncommand = "uvx"\nexperimental_environment = "remote"\n`,
      });

      const server = JSON.parse(codexcliMcp.toRulesyncMcp().getFileContent()).mcpServers.pal;
      expect(server.experimentalEnvironment).toBe("remote");
      expect(server.experimental_environment).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("renamed to environment_id and no longer reads"),
      );
    });

    it("should let environment_id win over the retired experimental_environment (#2496)", () => {
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: `[mcp_servers.pal]\ncommand = "uvx"\nexperimental_environment = "remote"\nenvironment_id = "local"\n`,
      });

      const server = JSON.parse(codexcliMcp.toRulesyncMcp().getFileContent()).mcpServers.pal;
      expect(server.experimentalEnvironment).toBe("local");
      expect(server.experimental_environment).toBeUndefined();
    });

    it("should import http_headers and the second-based timeouts (#2496)", () => {
      const tomlContent = `[mcp_servers.remote]
url = "https://mcp.example.com"
tool_timeout_sec = 30
startup_timeout_sec = 1.5

[mcp_servers.remote.http_headers]
Authorization = "Bearer token"
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const server = JSON.parse(codexcliMcp.toRulesyncMcp().getFileContent()).mcpServers.remote;
      expect(server.headers).toEqual({ Authorization: "Bearer token" });
      expect(server.http_headers).toBeUndefined();
      expect(server.timeout).toBe(30000);
      expect(server.networkTimeout).toBe(1500);
    });

    it("should read startup_timeout_ms only when the seconds spelling is absent (#2496)", () => {
      const msOnly = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: `[mcp_servers.srv]\ncommand = "node"\nstartup_timeout_ms = 2500\n`,
      });
      expect(
        JSON.parse(msOnly.toRulesyncMcp().getFileContent()).mcpServers.srv.networkTimeout,
      ).toBe(2500);

      // Codex prefers `startup_timeout_sec` when a config sets both.
      const both = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: `[mcp_servers.srv]\ncommand = "node"\nstartup_timeout_sec = 5\nstartup_timeout_ms = 2500\n`,
      });
      expect(JSON.parse(both.toRulesyncMcp().getFileContent()).mcpServers.srv.networkTimeout).toBe(
        5000,
      );
    });

    it("should import Codex's per-tool approval table into codexcliTools (#3318)", () => {
      const tomlContent = `[mcp_servers.srv]
command = "node"

[mcp_servers.srv.tools.some_tool]
approval_mode = "approve"
output_token_limit = 2000
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();
      const server = JSON.parse(rulesyncMcp.getFileContent()).mcpServers.srv;
      // The canonical `tools` is a string array, so lifting Codex's table into
      // it would produce a .rulesync/mcp.jsonc the schema rejects.
      expect(server.tools).toBeUndefined();
      expect(server.codexcliTools).toEqual({
        some_tool: { approval_mode: "approve", output_token_limit: 2000 },
      });
      expect(rulesyncMcp.validate().success).toBe(true);
    });

    it("should drop malformed per-tool entries on import (#3318)", () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const tomlContent = `[mcp_servers.srv]
command = "node"

[mcp_servers.srv.tools.good]
approval_mode = "prompt"

[mcp_servers.srv.tools.bad]
approval_mode = "always"
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();
      expect(JSON.parse(rulesyncMcp.getFileContent()).mcpServers.srv.codexcliTools).toEqual({
        good: { approval_mode: "prompt" },
      });
      expect(rulesyncMcp.validate().success).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("'tools.bad'"));
    });

    it("should restate the http transport for a url server on import (#2496)", () => {
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: `[mcp_servers.remote]\nurl = "https://mcp.example.com"\n`,
      });

      const server = JSON.parse(codexcliMcp.toRulesyncMcp().getFileContent()).mcpServers.remote;
      // Codex names no transport, so without this a round-trip would leave the
      // server with none for the adapters that branch on `type`.
      expect(server.type).toBe("http");
    });

    it("should ignore malformed http_headers and timeouts on import (#2496)", () => {
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: `[mcp_servers.srv]
command = "node"
http_headers = "Authorization: Bearer token"
tool_timeout_sec = -5
startup_timeout_ms = "fast"
`,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();
      const server = JSON.parse(rulesyncMcp.getFileContent()).mcpServers.srv;
      expect(server.headers).toBeUndefined();
      expect(server.timeout).toBeUndefined();
      expect(server.networkTimeout).toBeUndefined();
      expect(rulesyncMcp.validate().success).toBe(true);
    });

    it("should keep a hand-written canonical headers key over http_headers (#2496)", () => {
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: `[mcp_servers.remote]
url = "https://mcp.example.com"

[mcp_servers.remote.headers]
Authorization = "canonical"

[mcp_servers.remote.http_headers]
Authorization = "codex"
`,
      });

      const server = JSON.parse(codexcliMcp.toRulesyncMcp().getFileContent()).mcpServers.remote;
      expect(server.headers).toEqual({ Authorization: "canonical" });
    });

    it("should round-trip a remote server through codex and back (#2496)", async () => {
      const canonical = {
        mcpServers: {
          remote: {
            type: "http",
            url: "https://mcp.example.com",
            headers: { Authorization: "Bearer token" },
            timeout: 30000,
            networkTimeout: 1500,
          },
        },
      };
      const generated = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify(canonical),
        }),
      });

      const reimported = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: generated.getFileContent(),
      });

      expect(JSON.parse(reimported.toRulesyncMcp().getFileContent()).mcpServers.remote).toEqual(
        canonical.mcpServers.remote,
      );
    });

    it("should preserve MCP server data when converting to RulesyncMcp", () => {
      const tomlContent = `[mcp_servers."complex-server"]
command = "node"
args = ["complex-server.js", "--port", "3000"]

[mcp_servers."complex-server".env]
NODE_ENV = "production"
DEBUG = "mcp:*"

[mcp_servers."another-server"]
command = "python"
args = ["another-server.py"]
`;
      const codexcliMcp = new CodexcliMcp({
        outputRoot: "/test/dir",
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();

      expect(rulesyncMcp.getOutputRoot()).toBe("/test/dir");

      const json = JSON.parse(rulesyncMcp.getFileContent());
      expect(json.mcpServers?.["complex-server"]).toEqual({
        command: "node",
        args: ["complex-server.js", "--port", "3000"],
        env: {
          NODE_ENV: "production",
          DEBUG: "mcp:*",
        },
      });
      expect(json.mcpServers?.["another-server"]).toEqual({
        command: "python",
        args: ["another-server.py"],
      });
    });

    it("should only include mcpServers in RulesyncMcp output", () => {
      const tomlContent = `[general]
theme = "dark"

[mcp_servers.filesystem]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]

[editor]
fontSize = 14
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();

      const json = JSON.parse(rulesyncMcp.getFileContent());
      expect(json.mcpServers).toBeDefined();
      expect(json.general).toBeUndefined();
      expect(json.editor).toBeUndefined();
    });

    it("should handle empty mcpServers when converting", () => {
      const tomlContent = `[general]
theme = "dark"
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();

      const json = JSON.parse(rulesyncMcp.getFileContent());
      expect(json.mcpServers).toEqual({});
    });

    it("should convert enabled = false to disabled: true in rulesync format", () => {
      const tomlContent = `[mcp_servers."disabled-server"]
command = "node"
args = ["server.js"]
enabled = false
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();

      const json = JSON.parse(rulesyncMcp.getFileContent());
      expect(json.mcpServers["disabled-server"].disabled).toBe(true);
      expect(json.mcpServers["disabled-server"].enabled).toBeUndefined();
    });

    it("should convert enabled_tools to enabledTools in rulesync format", () => {
      const tomlContent = `[mcp_servers."my-server"]
command = "node"
args = ["server.js"]
enabled_tools = ["search", "list"]
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();

      const json = JSON.parse(rulesyncMcp.getFileContent());
      expect(json.mcpServers["my-server"].enabledTools).toEqual(["search", "list"]);
      expect(json.mcpServers["my-server"].enabled_tools).toBeUndefined();
    });

    it("should convert disabled_tools to disabledTools in rulesync format", () => {
      const tomlContent = `[mcp_servers."my-server"]
command = "node"
args = ["server.js"]
disabled_tools = ["write", "delete"]
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();

      const json = JSON.parse(rulesyncMcp.getFileContent());
      expect(json.mcpServers["my-server"].disabledTools).toEqual(["write", "delete"]);
      expect(json.mcpServers["my-server"].disabled_tools).toBeUndefined();
    });

    it("should convert both enabled_tools and disabled_tools in rulesync format", () => {
      const tomlContent = `[mcp_servers."my-server"]
command = "node"
args = ["server.js"]
enabled_tools = ["search"]
disabled_tools = ["delete"]
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();

      const json = JSON.parse(rulesyncMcp.getFileContent());
      expect(json.mcpServers["my-server"].enabledTools).toEqual(["search"]);
      expect(json.mcpServers["my-server"].disabledTools).toEqual(["delete"]);
    });

    it("should convert enabled_tools/disabled_tools for multiple servers", () => {
      const tomlContent = `[mcp_servers."server-a"]
command = "node"
args = ["a.js"]
disabled_tools = ["write"]

[mcp_servers."server-b"]
command = "node"
args = ["b.js"]
enabled_tools = ["read"]
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();

      const json = JSON.parse(rulesyncMcp.getFileContent());
      expect(json.mcpServers["server-a"].disabledTools).toEqual(["write"]);
      expect(json.mcpServers["server-b"].enabledTools).toEqual(["read"]);
    });

    it("should not include enabledTools/disabledTools when no tool keys exist", () => {
      const tomlContent = `[mcp_servers."my-server"]
command = "node"
args = ["server.js"]
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const rulesyncMcp = codexcliMcp.toRulesyncMcp();

      const json = JSON.parse(rulesyncMcp.getFileContent());
      expect(json.mcpServers["my-server"].enabledTools).toBeUndefined();
      expect(json.mcpServers["my-server"].disabledTools).toBeUndefined();
    });
  });

  describe("isDeletable", () => {
    it("should return false (config.toml should not be deleted)", () => {
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: "",
        validate: false,
      });

      expect(codexcliMcp.isDeletable()).toBe(false);
    });
  });

  describe("validate", () => {
    it("should return successful validation result", () => {
      const tomlContent = `[mcpServers."test-server"]
command = "node"
args = ["server.js"]
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
        validate: false,
      });

      const result = codexcliMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should always return success (no validation logic implemented)", () => {
      const tomlContent = `[mcpServers]
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
        validate: false,
      });

      const result = codexcliMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should return success for complex MCP configuration", () => {
      const tomlContent = `[mcpServers.filesystem]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"]

[mcpServers.filesystem.env]
NODE_ENV = "development"

[mcpServers.git]
command = "node"
args = ["git-server.js"]

[mcpServers.sqlite]
command = "python"
args = ["sqlite-server.py", "--database", "/path/to/db.sqlite"]

[mcpServers.sqlite.env]
PYTHONPATH = "/custom/path"
DEBUG = "true"
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
        validate: false,
      });

      const result = codexcliMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });
  });

  describe("integration", () => {
    it("should handle complete workflow: fromFile -> toRulesyncMcp -> fromRulesyncMcp", async () => {
      const originalTomlData = `[mcp_servers."workflow-server"]
command = "node"
args = ["workflow-server.js", "--config", "config.json"]

[mcp_servers."workflow-server".env]
NODE_ENV = "test"
`;
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(join(testDir, ".codex/config.toml"), originalTomlData);

      // Step 1: Load from file
      const originalCodexcliMcp = await CodexcliMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      // Step 2: Convert to RulesyncMcp
      const rulesyncMcp = originalCodexcliMcp.toRulesyncMcp();

      // Step 3: Create new CodexcliMcp from RulesyncMcp
      const newCodexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      // Verify data integrity for mcp_servers
      const originalJson = originalCodexcliMcp.getToml();
      const newJson = newCodexcliMcp.getToml();
      expect(newJson.mcp_servers).toEqual(originalJson.mcp_servers);
      expect(newCodexcliMcp.getFilePath()).toBe(join(testDir, ".codex/config.toml"));
    });

    it("should maintain MCP server data consistency across transformations", async () => {
      const complexTomlData = `[mcp_servers."primary-server"]
command = "node"
args = ["primary.js", "--mode", "production"]

[mcp_servers."primary-server".env]
NODE_ENV = "production"
LOG_LEVEL = "info"
API_KEY = "secret"

[mcp_servers."secondary-server"]
command = "python"
args = ["secondary.py", "--workers", "4"]

[mcp_servers."secondary-server".env]
PYTHONPATH = "/app/lib"
`;

      // Create CodexcliMcp
      const codexcliMcp = new CodexcliMcp({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: complexTomlData,
      });

      // Convert to RulesyncMcp and back
      const rulesyncMcp = codexcliMcp.toRulesyncMcp();
      const newCodexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      // Verify mcpServers data is preserved
      const originalMcpServers = codexcliMcp.getToml().mcp_servers;
      const newMcpServers = newCodexcliMcp.getToml().mcp_servers;
      expect(newMcpServers).toEqual(originalMcpServers);
      expect(newCodexcliMcp.getFilePath()).toBe(join(testDir, ".codex/config.toml"));
    });

    it("should preserve existing non-MCP TOML content through full workflow", async () => {
      const originalTomlData = `[general]
theme = "dark"
language = "en"

[mcp_servers.filesystem]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]

[editor]
fontSize = 14
`;
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(join(testDir, ".codex/config.toml"), originalTomlData);

      // Load from file
      const originalCodexcliMcp = await CodexcliMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      // Convert to RulesyncMcp
      const rulesyncMcp = originalCodexcliMcp.toRulesyncMcp();

      // Create new CodexcliMcp from RulesyncMcp (this should preserve existing content)
      const newCodexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const newJson = newCodexcliMcp.getToml();
      expect((newJson as any).general).toEqual({
        theme: "dark",
        language: "en",
      });
      expect((newJson as any).editor).toEqual({ fontSize: 14 });
      expect((newJson.mcp_servers as any)?.filesystem).toBeDefined();
    });

    it("should round-trip enabled_tools/disabled_tools through rulesync format", async () => {
      const originalTomlData = `[mcp_servers."my-server"]
command = "node"
args = ["server.js"]
enabled_tools = ["search", "read"]
disabled_tools = ["write"]
`;
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(join(testDir, ".codex/config.toml"), originalTomlData);

      // Step 1: Load from file
      const originalCodexcliMcp = await CodexcliMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      // Step 2: Convert to RulesyncMcp
      const rulesyncMcp = originalCodexcliMcp.toRulesyncMcp();

      // Verify RulesyncMcp has enabledTools/disabledTools
      const rulesyncJson = JSON.parse(rulesyncMcp.getFileContent());
      expect(rulesyncJson.mcpServers["my-server"].enabledTools).toEqual(["search", "read"]);
      expect(rulesyncJson.mcpServers["my-server"].disabledTools).toEqual(["write"]);

      // Step 3: Convert back to CodexcliMcp
      const newCodexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      // After round-trip, should be back to codex format
      const mcpServers = newCodexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers["my-server"].enabled_tools).toEqual(["search", "read"]);
      expect(mcpServers["my-server"].disabled_tools).toEqual(["write"]);
    });

    it("should round-trip enabled = false through rulesync format", async () => {
      const originalTomlData = `[mcp_servers."disabled-server"]
command = "node"
args = ["server.js"]
enabled = false
`;
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(join(testDir, ".codex/config.toml"), originalTomlData);

      // Step 1: Load from file
      const originalCodexcliMcp = await CodexcliMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      // Step 2: Convert to RulesyncMcp
      const rulesyncMcp = originalCodexcliMcp.toRulesyncMcp();

      // Verify RulesyncMcp has disabled: true
      const rulesyncJson = JSON.parse(rulesyncMcp.getFileContent());
      expect(rulesyncJson.mcpServers["disabled-server"].disabled).toBe(true);

      // Step 3: Convert back to CodexcliMcp
      const newCodexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      // After round-trip, should be back to codex format
      const mcpServers = newCodexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers["disabled-server"].enabled).toBe(false);
      expect(mcpServers["disabled-server"].disabled).toBeUndefined();
    });

    it("should round-trip from rulesync format with enabledTools/disabledTools", async () => {
      const rulesyncData = {
        mcpServers: {
          "server-a": {
            command: "node",
            args: ["a.js"],
            enabledTools: ["search", "read"],
            disabledTools: ["write"],
          },
          "server-b": {
            command: "python",
            args: ["b.py"],
            disabled: true,
            disabledTools: ["delete"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(rulesyncData),
      });

      // Step 1: Convert to CodexcliMcp
      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      // Verify Codex format
      const mcpServers = codexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers["server-a"].enabled_tools).toEqual(["search", "read"]);
      expect(mcpServers["server-a"].disabled_tools).toEqual(["write"]);
      expect(mcpServers["server-b"].enabled).toBe(false);
      expect(mcpServers["server-b"].disabled_tools).toEqual(["delete"]);

      // Step 2: Convert back to rulesync
      const backToRulesync = codexcliMcp.toRulesyncMcp();
      const backJson = JSON.parse(backToRulesync.getFileContent());

      expect(backJson.mcpServers["server-a"].enabledTools).toEqual(["search", "read"]);
      expect(backJson.mcpServers["server-a"].disabledTools).toEqual(["write"]);
      expect(backJson.mcpServers["server-b"].disabled).toBe(true);
      expect(backJson.mcpServers["server-b"].disabledTools).toEqual(["delete"]);
    });

    it("should handle complete workflow in local mode: fromFile -> toRulesyncMcp -> fromRulesyncMcp", async () => {
      const originalTomlData = `[mcp_servers."local-server"]
command = "node"
args = ["local-server.js"]
enabled_tools = ["search"]
`;
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(join(testDir, ".codex/config.toml"), originalTomlData);

      // Step 1: Load from local file (no global flag)
      const originalCodexcliMcp = await CodexcliMcp.fromFile({
        outputRoot: testDir,
        global: false,
      });

      expect(originalCodexcliMcp.getFilePath()).toBe(join(testDir, ".codex/config.toml"));

      // Step 2: Convert to RulesyncMcp
      const rulesyncMcp = originalCodexcliMcp.toRulesyncMcp();
      const rulesyncJson = JSON.parse(rulesyncMcp.getFileContent());
      expect(rulesyncJson.mcpServers["local-server"].enabledTools).toEqual(["search"]);

      // Step 3: Convert back to CodexcliMcp in local mode
      const newCodexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });

      expect(newCodexcliMcp.getFilePath()).toBe(join(testDir, ".codex/config.toml"));
      const mcpServers = newCodexcliMcp.getToml().mcp_servers as any;
      expect(mcpServers["local-server"].enabled_tools).toEqual(["search"]);
    });
  });

  describe("oauth client id mapping (#2158)", () => {
    it("renames oauth.clientId and callbackPort to Codex's snake_case keys on outbound conversion", async () => {
      const jsonData = {
        mcpServers: {
          slack: {
            type: "http",
            url: "https://mcp.slack.com/mcp",
            oauth: {
              clientId: "1601185624273.8899143856786",
              callbackPort: 3118,
            },
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });

      const oauth = (codexcliMcp.getToml().mcp_servers as any).slack.oauth;
      // Renamed rather than duplicated: Codex reads only the snake_case keys
      // and warns about the camelCase ones at startup.
      expect(oauth).toEqual({
        client_id: "1601185624273.8899143856786",
        callback_port: 3118,
      });
    });

    it("does not overwrite an existing client_id", async () => {
      const jsonData = {
        mcpServers: {
          slack: {
            type: "http",
            url: "https://mcp.slack.com/mcp",
            oauth: {
              clientId: "camel-value",
              client_id: "snake-value",
            },
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });

      const oauth = (codexcliMcp.getToml().mcp_servers as any).slack.oauth;
      expect(oauth).toEqual({ client_id: "snake-value" });
    });

    it("collapses client_id back to canonical clientId on inbound conversion", () => {
      const tomlContent = `[mcp_servers.slack]
type = "http"
url = "https://mcp.slack.com/mcp"

[mcp_servers.slack.oauth]
client_id = "1601185624273.8899143856786"
callbackPort = 3118
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const json = JSON.parse(codexcliMcp.toRulesyncMcp().getFileContent());
      expect(json.mcpServers.slack.oauth).toEqual({
        clientId: "1601185624273.8899143856786",
        callbackPort: 3118,
      });
    });

    it("drops a non-string clientId with a warning", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const jsonData = {
        mcpServers: {
          slack: {
            type: "http",
            url: "https://mcp.slack.com/mcp",
            oauth: {
              // Codex reads `client_id` as a string, and a value of another
              // type would fail the whole config.toml.
              clientId: 12345,
            },
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });

      expect((codexcliMcp.getToml().mcp_servers as any).slack.oauth).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Dropping malformed 'oauth.clientId' from MCP server \"slack\""),
      );
    });

    it("passes Codex-native oauth keys through and drops keys Codex does not read", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const jsonData = {
        mcpServers: {
          slack: {
            type: "http",
            url: "https://mcp.slack.com/mcp",
            auth: "ema_auth",
            oauth: {
              clientId: "client",
              client_secret: "secret",
              callback_url: "https://example.com/callback",
              authorization_server_issuer: "https://issuer.example.com",
              authServerMetadataUrl: "https://example.com/.well-known/oauth-authorization-server",
            },
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });

      expect((codexcliMcp.getToml().mcp_servers as any).slack.oauth).toEqual({
        client_id: "client",
        client_secret: "secret",
        callback_url: "https://example.com/callback",
        authorization_server_issuer: "https://issuer.example.com",
      });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Dropping 'oauth.authServerMetadataUrl' from MCP server \"slack\""),
      );
    });

    it("drops oauth.authorization_server_issuer when the server does not set auth = ema_auth", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const jsonData = {
        mcpServers: {
          slack: {
            type: "http",
            url: "https://mcp.slack.com/mcp",
            oauth: {
              clientId: "client",
              authorization_server_issuer: "https://issuer.example.com",
            },
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });

      expect((codexcliMcp.getToml().mcp_servers as any).slack.oauth).toEqual({
        client_id: "client",
      });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Dropping \'oauth.authorization_server_issuer\' from MCP server "slack": Codex requires auth = "ema_auth"',
        ),
      );
    });

    it.each([
      ["is blank", { clientId: "client", client_secret: "  " }, "it is empty"],
      ["has no client id", { client_secret: "secret" }, "Codex requires a client id"],
      [
        "has a blank client id",
        { client_id: " ", client_secret: "secret" },
        "Codex requires a client id",
      ],
    ])("drops a client_secret that %s", async (_label, oauth, reason) => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { slack: { type: "http", url: "https://mcp.slack.com/mcp", oauth } },
        }),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });

      const written = (codexcliMcp.getToml().mcp_servers as any).slack.oauth;
      expect(written?.client_secret).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `Dropping 'oauth.client_secret' from MCP server "slack": ${reason}`,
        ),
      );
    });

    it("keeps oauth.token_endpoint_auth_method on an ema_auth server with a client secret", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            corp: {
              type: "http",
              url: "https://mcp.example.com/mcp",
              auth: "ema_auth",
              oauth: {
                client_id: "client",
                client_secret: "secret",
                token_endpoint_auth_method: "client_secret_post",
              },
            },
          },
        }),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });

      const corp = (codexcliMcp.getToml().mcp_servers as any).corp;
      expect(corp.auth).toBe("ema_auth");
      expect(corp.oauth).toEqual({
        client_id: "client",
        client_secret: "secret",
        token_endpoint_auth_method: "client_secret_post",
      });
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it.each([
      [
        "has an unknown value",
        { auth: "ema_auth" },
        { client_id: "client", client_secret: "secret", token_endpoint_auth_method: "none" },
        "Dropping malformed 'oauth.token_endpoint_auth_method'",
      ],
      [
        "has no client secret",
        { auth: "ema_auth" },
        { client_id: "client", token_endpoint_auth_method: "client_secret_basic" },
        "Codex requires a client_secret alongside it",
      ],
      [
        "loses its blank client secret",
        { auth: "ema_auth" },
        {
          client_id: "client",
          client_secret: " ",
          token_endpoint_auth_method: "client_secret_post",
        },
        "Codex requires a client_secret alongside it",
      ],
      [
        "is on a server without ema_auth",
        {},
        {
          client_id: "client",
          client_secret: "secret",
          token_endpoint_auth_method: "client_secret_post",
        },
        'Codex requires auth = "ema_auth" on the server',
      ],
    ])(
      "drops an oauth.token_endpoint_auth_method that %s",
      async (_label, serverFields, oauth, message) => {
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        const rulesyncMcp = new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify({
            mcpServers: {
              corp: { type: "http", url: "https://mcp.example.com/mcp", ...serverFields, oauth },
            },
          }),
        });

        const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp,
          global: false,
        });

        const written = (codexcliMcp.getToml().mcp_servers as any).corp.oauth;
        expect(written?.token_endpoint_auth_method).toBeUndefined();
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(message));
      },
    );

    it.each([
      ["a non-integer", 3118.5],
      ["a negative", -1],
      ["an out-of-range", 70000],
      ["a string", "3118"],
    ])("drops %s callbackPort with a warning", async (_label, callbackPort) => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const jsonData = {
        mcpServers: {
          slack: {
            type: "http",
            url: "https://mcp.slack.com/mcp",
            oauth: { clientId: "client", callbackPort },
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });

      expect((codexcliMcp.getToml().mcp_servers as any).slack.oauth).toEqual({
        client_id: "client",
      });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Dropping malformed 'oauth.callbackPort'"),
      );
    });

    it("renames callback_port back to canonical callbackPort on import, preferring an existing callbackPort", () => {
      const tomlContent = `[mcp_servers.slack]
url = "https://mcp.slack.com/mcp"

[mcp_servers.slack.oauth]
client_id = "client"
callback_port = 4000
callback_url = "https://example.com/callback"

[mcp_servers.legacy]
url = "https://mcp.legacy.example.com/mcp"

[mcp_servers.legacy.oauth]
clientId = "client"
client_id = "client"
callbackPort = 3118
callback_port = 4000
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const json = JSON.parse(codexcliMcp.toRulesyncMcp().getFileContent());
      expect(json.mcpServers.slack.oauth).toEqual({
        clientId: "client",
        callbackPort: 4000,
        callback_url: "https://example.com/callback",
      });
      expect(json.mcpServers.legacy.oauth).toEqual({ clientId: "client", callbackPort: 3118 });
    });

    it("keeps a full generate → import round-trip stable", async () => {
      const jsonData = {
        mcpServers: {
          slack: {
            type: "http",
            url: "https://mcp.slack.com/mcp",
            oauth: {
              clientId: "1601185624273.8899143856786",
              callbackPort: 3118,
            },
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      // Generate the codex config, then re-parse it as a CodexcliMcp and convert
      // back to the canonical shape — the OAuth block must collapse back to just
      // the camelCase clientId.
      const generated = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });
      const reimported = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: generated.getFileContent(),
      });

      const json = JSON.parse(reimported.toRulesyncMcp().getFileContent());
      expect(json.mcpServers.slack.oauth).toEqual({
        clientId: "1601185624273.8899143856786",
        callbackPort: 3118,
      });
    });

    it("prefers canonical clientId and drops client_id when both are present on import", () => {
      const tomlContent = `[mcp_servers.slack.oauth]
clientId = "camel-value"
client_id = "camel-value"
`;
      const codexcliMcp = new CodexcliMcp({
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: tomlContent,
      });

      const json = JSON.parse(codexcliMcp.toRulesyncMcp().getFileContent());
      expect(json.mcpServers.slack.oauth).toEqual({ clientId: "camel-value" });
    });
  });
  describe("transport normalization", () => {
    const generate = async (mcpServers: Record<string, unknown>) => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers }),
      });
      const codexcliMcp = await CodexcliMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });
      return codexcliMcp.getToml().mcp_servers as Record<string, Record<string, unknown>>;
    };

    it("splits an array command into a string command and leading args", async () => {
      const servers = await generate({
        local: { command: ["npx", "-y", "foo"], args: ["--verbose"] },
        bare: { command: ["serve"] },
      });

      expect(servers.local).toEqual({ command: "npx", args: ["-y", "foo", "--verbose"] });
      expect(servers.bare).toEqual({ command: "serve" });
    });

    it("maps httpUrl to url, letting an explicit url win", async () => {
      const servers = await generate({
        aliased: { type: "http", httpUrl: "https://alias.example.com/mcp" },
        both: {
          type: "http",
          url: "https://url.example.com/mcp",
          httpUrl: "https://alias.example.com/mcp",
        },
      });

      expect(servers.aliased).toEqual({ url: "https://alias.example.com/mcp" });
      expect(servers.both).toEqual({ url: "https://url.example.com/mcp" });
    });

    it("treats a server whose url came from httpUrl as remote when mapping headers", async () => {
      const servers = await generate({
        aliased: {
          httpUrl: "https://alias.example.com/mcp",
          headers: { "X-Team": "core" },
        },
      });

      expect(servers.aliased).toEqual({
        url: "https://alias.example.com/mcp",
        http_headers: { "X-Team": "core" },
      });
    });

    it("skips a server whose command array is empty and that has no url", async () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const servers = await generate({
        empty: { command: [], args: ["x"] },
        kept: { command: "serve" },
      });

      expect(servers).toEqual({ kept: { command: "serve" } });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Skipping MCP server \"empty\": its 'command' array is empty"),
      );
    });
  });
});
