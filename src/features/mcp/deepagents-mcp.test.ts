import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { DeepagentsMcp } from "./deepagents-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("DeepagentsMcp", () => {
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
    it("should return .deepagents/.mcp.json for project mode", () => {
      const paths = DeepagentsMcp.getSettablePaths();
      expect(paths.relativeDirPath).toBe(".deepagents");
      expect(paths.relativeFilePath).toBe(".mcp.json");
    });

    it("should return .deepagents/.mcp.json for global mode", () => {
      const paths = DeepagentsMcp.getSettablePaths({ global: true });
      expect(paths.relativeDirPath).toBe(".deepagents");
      expect(paths.relativeFilePath).toBe(".mcp.json");
    });
  });

  describe("isDeletable", () => {
    it("should return true in project mode", () => {
      const mcp = new DeepagentsMcp({
        relativeDirPath: ".deepagents",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
        global: false,
      });
      expect(mcp.isDeletable()).toBe(true);
    });

    it("should return false in global mode", () => {
      const mcp = new DeepagentsMcp({
        relativeDirPath: ".deepagents",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
        global: true,
      });
      expect(mcp.isDeletable()).toBe(false);
    });
  });

  describe("fromFile", () => {
    it("should create DeepagentsMcp from existing file", async () => {
      const deepagentsDir = join(testDir, ".deepagents");
      await ensureDir(deepagentsDir);
      const mcpContent = JSON.stringify({
        mcpServers: {
          "my-server": { command: "npx", args: ["my-server"] },
        },
      });
      await writeFileContent(join(deepagentsDir, ".mcp.json"), mcpContent);

      const mcp = await DeepagentsMcp.fromFile({ outputRoot: testDir });

      expect(mcp.getRelativeDirPath()).toBe(".deepagents");
      expect(mcp.getRelativeFilePath()).toBe(".mcp.json");
      const json = mcp.getJson();
      expect(json.mcpServers).toBeDefined();
    });

    it("should initialize with empty mcpServers if file does not exist", async () => {
      const mcp = await DeepagentsMcp.fromFile({ outputRoot: testDir });
      const json = mcp.getJson();
      expect(json.mcpServers).toEqual({});
    });
  });

  describe("fromRulesyncMcp", () => {
    it("should create DeepagentsMcp with mcpServers from rulesync config", async () => {
      const rulesyncMcpContent = JSON.stringify({
        $schema: "https://example.com",
        mcpServers: {
          "test-server": { command: "npx", args: ["-y", "test-server"] },
        },
      });
      const deepagentsDir = join(testDir, ".rulesync");
      await ensureDir(deepagentsDir);
      await writeFileContent(join(deepagentsDir, "mcp.json"), rulesyncMcpContent);

      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "mcp.json",
        fileContent: rulesyncMcpContent,
      });

      const mcp = await DeepagentsMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      const json = mcp.getJson();
      expect(json.mcpServers).toEqual({
        "test-server": { command: "npx", args: ["-y", "test-server"] },
      });
      expect(mcp.getRelativeDirPath()).toBe(".deepagents");
      expect(mcp.getRelativeFilePath()).toBe(".mcp.json");
    });

    it("should normalize transports and skip the WebSocket one dcode rejects", async () => {
      const logger = createMockLogger();
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            local: { type: "local", command: "npx", args: ["server"] },
            remote: { type: "streamable-http", url: "https://example.com/mcp" },
            events: { transport: "sse", url: "https://example.com/events" },
            socket: { type: "ws", url: "wss://example.com/mcp" },
          },
        }),
      });

      const mcp = await DeepagentsMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, logger });

      expect(mcp.getJson().mcpServers).toEqual({
        local: { type: "stdio", command: "npx", args: ["server"] },
        remote: { type: "http", url: "https://example.com/mcp" },
        // The authored key is preserved: dcode reads `type` and `transport`
        // interchangeably.
        events: { transport: "sse", url: "https://example.com/events" },
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("socket"));
    });

    it.each([false, true])(
      "should normalize httpUrl, array commands and disabled for FastMCP 4 (global: %s)",
      async (global) => {
        const logger = createMockLogger();
        const rulesyncMcp = new RulesyncMcp({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "mcp.json",
          fileContent: JSON.stringify({
            mcpServers: {
              "http-url-only": { httpUrl: "https://example.com/mcp" },
              "http-url-typed": { type: "http", httpUrl: "https://example.com/mcp" },
              "url-wins": { url: "https://example.com/a", httpUrl: "https://example.com/b" },
              "array-command": { command: ["npx", "-y", "pkg"], args: ["--flag"] },
              "array-command-only": { command: ["server"] },
              "empty-command": { command: [] },
              "remote-empty-command": { url: "https://example.com/r", command: [] },
              "sse-http-url": { transport: "sse", httpUrl: "https://example.com/sse" },
              off: { command: "npx", disabled: true },
              on: { command: "npx", disabled: false },
            },
          }),
        });

        const mcp = await DeepagentsMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp,
          logger,
          global,
        });

        expect(mcp.getJson().mcpServers).toEqual({
          "http-url-only": { type: "http", url: "https://example.com/mcp" },
          "http-url-typed": { type: "http", url: "https://example.com/mcp" },
          "url-wins": { url: "https://example.com/a" },
          "array-command": { command: "npx", args: ["-y", "pkg", "--flag"] },
          "array-command-only": { command: "server" },
          "remote-empty-command": { url: "https://example.com/r" },
          "sse-http-url": { transport: "sse", url: "https://example.com/sse" },
          on: { command: "npx" },
        });
        expect(mcp.getRelativeFilePath()).toBe(".mcp.json");
        expect(mcp.isDeletable()).toBe(!global);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("empty-command"));
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("disabled: true"));
      },
    );

    it("should translate enabledTools to allowedTools and keep disabledTools", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            allowed: { command: "npx", enabledTools: ["read_*"] },
            denied: { command: "npx", disabledTools: ["delete"] },
          },
        }),
      });

      const mcp = await DeepagentsMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(mcp.getJson().mcpServers).toEqual({
        allowed: { command: "npx", allowedTools: ["read_*"] },
        denied: { command: "npx", disabledTools: ["delete"] },
      });
    });

    it("should skip a server that sets both filters rather than publishing every tool", async () => {
      // Upstream refuses the server outright, and writing neither filter would
      // leave it running with all tools — the denied ones included.
      const logger = createMockLogger();
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            both: { command: "npx", enabledTools: ["read"], disabledTools: ["write"] },
            kept: { command: "npx" },
          },
        }),
      });

      const mcp = await DeepagentsMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, logger });

      expect(mcp.getJson().mcpServers).toEqual({ kept: { command: "npx" } });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("both"));
    });

    it("should skip an empty allowlist but only drop an empty denylist", async () => {
      // The two empty forms mean opposite things: an empty allowlist allows no
      // tools (so the server is skipped), while an empty denylist denies nothing
      // (so only the key is dropped). Both are rejected by upstream.
      const logger = createMockLogger();
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            emptyAllow: { command: "npx", enabledTools: [] },
            emptyDeny: { command: "npx", disabledTools: [] },
          },
        }),
      });

      const mcp = await DeepagentsMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, logger });

      expect(mcp.getJson().mcpServers).toEqual({ emptyDeny: { command: "npx" } });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("emptyAllow"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("emptyDeny"));
    });
  });

  describe("oauth", () => {
    const slack = { url: "https://mcp.slack.com/mcp", auth: "oauth" };

    const generate = async (mcpServers: Record<string, unknown>) => {
      const logger = createMockLogger();
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers }),
      });
      const mcp = await DeepagentsMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, logger });
      return { mcp, logger };
    };

    it("should map the canonical oauth block to client_id/client_secret on a Slack server", async () => {
      const { mcp, logger } = await generate({
        slack: {
          ...slack,
          oauth: { clientId: "123.456", client_secret: "app-secret", callbackPort: 8080 },
        },
      });

      expect(mcp.getJson().mcpServers).toEqual({
        slack: { ...slack, oauth: { client_id: "123.456", client_secret: "app-secret" } },
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("oauth.callbackPort"));
    });

    it("should prefer a native client_id over the canonical clientId", async () => {
      const { mcp } = await generate({
        slack: { ...slack, oauth: { clientId: "canonical", client_id: "native" } },
      });

      expect(mcp.getJson().mcpServers).toEqual({
        slack: { ...slack, oauth: { client_id: "native" } },
      });
    });

    it("should keep oauth on any remote server with auth: oauth", async () => {
      const { mcp, logger } = await generate({
        home: {
          url: "https://homebase.example.com/mcp",
          auth: "oauth",
          oauth: { clientId: "lsc_app", client_secret: "${HOME_SECRET}" },
        },
        lookalike: {
          url: "https://api.githubcopilot.com.example.com/mcp",
          auth: "oauth",
          oauth: { clientId: "abc" },
        },
        fromEnv: { url: "${MCP_URL}", auth: "oauth", oauth: { clientId: "abc" } },
      });

      expect(mcp.getJson().mcpServers).toEqual({
        home: {
          url: "https://homebase.example.com/mcp",
          auth: "oauth",
          oauth: { client_id: "lsc_app", client_secret: "${HOME_SECRET}" },
        },
        lookalike: {
          url: "https://api.githubcopilot.com.example.com/mcp",
          auth: "oauth",
          oauth: { client_id: "abc" },
        },
        fromEnv: { url: "${MCP_URL}", auth: "oauth", oauth: { client_id: "abc" } },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should omit oauth with a warning without auth: oauth or on a stdio server", async () => {
      const { mcp, logger } = await generate({
        noAuth: {
          url: "https://mcp.slack.com/mcp",
          oauth: { clientId: "abc", client_secret: "app-secret" },
        },
        local: { command: "server", auth: "oauth", oauth: { clientId: "abc" } },
      });

      expect(mcp.getJson().mcpServers).toEqual({
        noAuth: { url: "https://mcp.slack.com/mcp" },
        local: { command: "server", auth: "oauth" },
      });
      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      expect(warnings).toEqual([
        expect.stringContaining('"noAuth"; deepagents reads it only on a remote server'),
        expect.stringContaining('"local"; deepagents reads it only on a remote server'),
      ]);
      expect(warnings.join()).not.toContain("app-secret");
    });

    it("should fall back to clientId when the native client_id is unusable", async () => {
      const { mcp, logger } = await generate({
        slack: { ...slack, oauth: { client_id: "  ", clientId: "canonical" } },
        reversed: { ...slack, oauth: { clientId: "canonical", client_id: "  " } },
      });

      expect(mcp.getJson().mcpServers).toEqual({
        slack: { ...slack, oauth: { client_id: "canonical" } },
        reversed: { ...slack, oauth: { client_id: "canonical" } },
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("oauth.client_id"));
    });

    it("should drop a value holding a control character", async () => {
      const { mcp, logger } = await generate({
        slack: { ...slack, oauth: { clientId: "123.456", client_secret: "app\nsecret" } },
        badId: { ...slack, oauth: { clientId: "123\u0007456" } },
      });

      expect(mcp.getJson().mcpServers).toEqual({
        slack: { ...slack, oauth: { client_id: "123.456" } },
        badId: slack,
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("oauth.client_secret"));
    });

    it("should omit oauth on GitHub's host, case-insensitively and through httpUrl", async () => {
      const { mcp, logger } = await generate({
        github: {
          url: "https://API.githubcopilot.com/mcp/",
          auth: "oauth",
          oauth: { clientId: "a" },
        },
        viaHttpUrl: {
          httpUrl: "https://api.githubcopilot.com/mcp/",
          auth: "oauth",
          oauth: { clientId: "a" },
        },
      });

      expect(mcp.getJson().mcpServers).toEqual({
        github: { url: "https://API.githubcopilot.com/mcp/", auth: "oauth" },
        viaHttpUrl: { url: "https://api.githubcopilot.com/mcp/", type: "http", auth: "oauth" },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"github"; deepagents signs in to api.githubcopilot.com'),
      );
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"viaHttpUrl"'));
    });

    it("should omit a non-object oauth", async () => {
      const { mcp, logger } = await generate({ slack: { ...slack, oauth: false } });

      expect(mcp.getJson().mcpServers).toEqual({ slack });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("requires oauth.client_id"));
    });

    it("should omit oauth when no usable client id remains", async () => {
      const { mcp, logger } = await generate({
        noId: { ...slack, oauth: { callbackPort: 8080 } },
        blankId: { ...slack, oauth: { clientId: "  ", client_secret: "app-secret" } },
      });

      expect(mcp.getJson().mcpServers).toEqual({ noId: slack, blankId: slack });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("requires oauth.client_id"));
    });

    it("should lift client_id back to clientId on import", () => {
      const mcp = new DeepagentsMcp({
        outputRoot: testDir,
        relativeDirPath: ".deepagents",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            slack: { ...slack, oauth: { client_id: "123.456", client_secret: "app-secret" } },
          },
        }),
      });

      expect(mcp.toRulesyncMcp().getMcpServers()).toEqual({
        slack: { ...slack, oauth: { clientId: "123.456", client_secret: "app-secret" } },
      });
    });
  });

  describe("startupTimeout", () => {
    const remote = { type: "http", url: "https://example.com/mcp" };

    const generate = async (mcpServers: Record<string, unknown>) => {
      const logger = createMockLogger();
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers }),
      });
      const mcp = await DeepagentsMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, logger });
      return { mcp, logger };
    };

    it("should convert canonical networkTimeout (ms) to startupTimeout (s)", async () => {
      const { mcp, logger } = await generate({
        whole: { ...remote, networkTimeout: 60000 },
        fraction: { ...remote, networkTimeout: 1500 },
        floor: { ...remote, networkTimeout: 1000 },
        ceiling: { ...remote, networkTimeout: 600000 },
      });

      expect(mcp.getJson().mcpServers).toEqual({
        whole: { ...remote, startupTimeout: 60 },
        fraction: { ...remote, startupTimeout: 1.5 },
        floor: { ...remote, startupTimeout: 1 },
        ceiling: { ...remote, startupTimeout: 600 },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should let an explicit startupTimeout win over networkTimeout", async () => {
      const { mcp } = await generate({
        explicit: { ...remote, networkTimeout: 60000, startupTimeout: 90 },
      });

      expect(mcp.getJson().mcpServers).toEqual({
        explicit: { ...remote, startupTimeout: 90 },
      });
    });

    it("should drop out-of-range networkTimeout values but keep the server", async () => {
      const { mcp, logger } = await generate({
        tooShort: { ...remote, networkTimeout: 500 },
        zero: { ...remote, networkTimeout: 0 },
        tooLong: { ...remote, networkTimeout: 600001 },
      });

      expect(mcp.getJson().mcpServers).toEqual({
        tooShort: remote,
        zero: remote,
        tooLong: remote,
      });
      expect(logger.warn).toHaveBeenCalledTimes(3);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"tooShort"'));
    });

    it("should drop an invalid startupTimeout and fall back to networkTimeout", async () => {
      const { mcp, logger } = await generate({
        tooLong: { ...remote, startupTimeout: 601 },
        tooShort: { ...remote, startupTimeout: 0.5 },
        bool: { ...remote, startupTimeout: true },
        text: { ...remote, startupTimeout: "30" },
        fallback: { ...remote, startupTimeout: 0, networkTimeout: 20000 },
      });

      expect(mcp.getJson().mcpServers).toEqual({
        tooLong: remote,
        tooShort: remote,
        bool: remote,
        text: remote,
        fallback: { ...remote, startupTimeout: 20 },
      });
      expect(logger.warn).toHaveBeenCalledTimes(5);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('dropping startupTimeout on "fallback"'),
      );
    });

    it("should lift startupTimeout back to networkTimeout on import", () => {
      const mcp = new DeepagentsMcp({
        outputRoot: testDir,
        relativeDirPath: ".deepagents",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            slow: { ...remote, startupTimeout: 60 },
            fraction: { ...remote, startupTimeout: 1.5 },
            text: { ...remote, startupTimeout: "60" },
            noisy: { ...remote, startupTimeout: 1.1 },
            both: { ...remote, startupTimeout: 45, networkTimeout: 10000 },
          },
        }),
      });

      expect(mcp.toRulesyncMcp().getMcpServers()).toEqual({
        slow: { ...remote, networkTimeout: 60000 },
        fraction: { ...remote, networkTimeout: 1500 },
        text: { ...remote, startupTimeout: "60" },
        noisy: { ...remote, networkTimeout: 1100 },
        // dcode reads only startupTimeout, so it wins over a stray networkTimeout.
        both: { ...remote, networkTimeout: 45000 },
      });
    });

    it("should not warn about the timeout of a server that is skipped", async () => {
      const { mcp, logger } = await generate({
        both: {
          ...remote,
          networkTimeout: 1,
          enabledTools: ["a"],
          disabledTools: ["b"],
        },
        emptyAllow: { ...remote, networkTimeout: 1, enabledTools: [] },
        emptyCommand: { command: [], networkTimeout: 1 },
      });

      expect(mcp.getJson().mcpServers).toEqual({});
      expect(logger.warn).toHaveBeenCalledTimes(3);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("networkTimeout on"));
    });
  });

  describe("toRulesyncMcp", () => {
    it("should convert deepagents mcp config to rulesync format", () => {
      const mcp = new DeepagentsMcp({
        outputRoot: testDir,
        relativeDirPath: ".deepagents",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            "test-server": { command: "npx", args: ["-y", "test-server"] },
          },
          extra: true,
        }),
      });

      const rulesyncMcp = mcp.toRulesyncMcp();

      expect(rulesyncMcp.getMcpServers()).toEqual({
        "test-server": { command: "npx", args: ["-y", "test-server"] },
      });
    });

    it("should lift allowedTools and the streamable_http alias back to canonical", () => {
      const mcp = new DeepagentsMcp({
        outputRoot: testDir,
        relativeDirPath: ".deepagents",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            filtered: { command: "npx", allowedTools: ["read_*"] },
            denied: { command: "npx", disabledTools: ["delete"] },
            snake: { type: "streamable_http", url: "https://example.com/mcp" },
            kebab: { transport: "streamable-http", url: "https://example.com/mcp" },
          },
        }),
      });

      expect(mcp.toRulesyncMcp().getMcpServers()).toEqual({
        filtered: { command: "npx", enabledTools: ["read_*"] },
        // Already the canonical spelling, so it survives untouched.
        denied: { command: "npx", disabledTools: ["delete"] },
        snake: { type: "http", url: "https://example.com/mcp" },
        kebab: { transport: "http", url: "https://example.com/mcp" },
      });
    });
  });

  describe("forDeletion", () => {
    it("should create a placeholder file for deletion", () => {
      const mcp = DeepagentsMcp.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".deepagents",
        relativeFilePath: ".mcp.json",
      });

      expect(mcp.getRelativeDirPath()).toBe(".deepagents");
      expect(mcp.getRelativeFilePath()).toBe(".mcp.json");
      expect(mcp.getFileContent()).toBe("{}");
    });
  });
});

describe("DeepagentsMcp with DEEPAGENTS_HOME", () => {
  const originalDeepagentsHome = process.env.DEEPAGENTS_HOME;
  const originalHomeDir = process.env.HOME_DIR;

  beforeEach(() => {
    // `getDeepagentsHome` compares the override against the home directory,
    // which the test environment refuses to resolve without `HOME_DIR`.
    process.env.HOME_DIR = "/rulesync-home";
  });

  afterEach(() => {
    if (originalDeepagentsHome === undefined) delete process.env.DEEPAGENTS_HOME;
    else process.env.DEEPAGENTS_HOME = originalDeepagentsHome;
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
  });

  it("drops the .deepagents prefix in global scope when DEEPAGENTS_HOME is set", () => {
    process.env.DEEPAGENTS_HOME = "/custom-deepagents";
    expect(DeepagentsMcp.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ".",
      relativeFilePath: ".mcp.json",
    });
    expect(DeepagentsMcp.getSettablePaths({ global: false })).toEqual({
      relativeDirPath: ".deepagents",
      relativeFilePath: ".mcp.json",
    });
  });

  it("imports back into the rulesync home rather than the profile root", () => {
    // The profile root is where dcode reads `.mcp.json`; the `.rulesync/`
    // sources produced from it still belong under the user's home.
    process.env.HOME_DIR = "/rulesync-home";
    process.env.DEEPAGENTS_HOME = "/custom-deepagents";
    const mcp = new DeepagentsMcp({
      outputRoot: "/custom-deepagents",
      relativeDirPath: ".",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({ mcpServers: { srv: { command: "npx" } } }),
      global: true,
    });

    expect(mcp.toRulesyncMcp().getOutputRoot()).toBe("/rulesync-home");
  });
});
