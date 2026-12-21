import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { readFileContent, writeFileContent } from "../../utils/file.js";
import { AugmentcodeMcp, toAugmentcodeMcpServers } from "./augmentcode-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import { ToolMcp } from "./tool-mcp.js";

describe("AugmentcodeMcp", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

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

  const settingsPath = () => join(testDir, ".augment", "settings.json");

  describe("getSettablePaths", () => {
    it("should point to .augment/settings.json", () => {
      expect(AugmentcodeMcp.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
      });
    });
  });

  describe("isDeletable", () => {
    it("should never be deletable (shared settings file)", () => {
      const mcp = new AugmentcodeMcp({
        outputRoot: testDir,
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: "{}",
        global: true,
      });
      expect(mcp.isDeletable()).toBe(false);
    });
  });

  describe("fromRulesyncMcp", () => {
    it("should retract mcpServers when no server is left, keeping unrelated keys", async () => {
      await writeFileContent(
        settingsPath(),
        JSON.stringify({
          toolPermissions: [{ "tool-name": "shell", permission: "allow" }],
          mcpServers: { old: { command: "old" } },
        }),
      );
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      });

      const mcp = await AugmentcodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });

      expect(mcp.getJson()).toEqual({
        toolPermissions: [{ "tool-name": "shell", permission: "allow" }],
      });
    });

    it("should merge mcpServers into the workspace settings.json at project scope", async () => {
      await writeFileContent(
        settingsPath(),
        JSON.stringify({ toolPermissions: [{ "tool-name": "shell", permission: "allow" }] }),
      );

      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: { fs: { command: "fs" } } }),
      });

      const mcp = await AugmentcodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });

      // Project-scope MCP is written to the same shared workspace file, keeping
      // the committed toolPermissions intact.
      expect(mcp.getJson().toolPermissions).toEqual([
        { "tool-name": "shell", permission: "allow" },
      ]);
      expect(mcp.getJson().mcpServers).toEqual({ fs: { command: "fs" } });
    });

    it("should merge mcpServers preserving hooks and permissions keys", async () => {
      await writeFileContent(
        settingsPath(),
        JSON.stringify(
          {
            hooks: { SessionStart: [{ command: "echo hi" }] },
            toolPermissions: [{ "tool-name": "shell", permission: "allow" }],
            mcpServers: { old: { command: "old" } },
          },
          null,
          2,
        ),
      );

      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { fs: { command: "fs-server", args: ["--root", "."] } },
        }),
      });

      const mcp = await AugmentcodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const json = mcp.getJson();
      // Other keys are preserved.
      expect(json.hooks).toEqual({ SessionStart: [{ command: "echo hi" }] });
      expect(json.toolPermissions).toEqual([{ "tool-name": "shell", permission: "allow" }]);
      // mcpServers is replaced with the rulesync servers (old one removed).
      expect(json.mcpServers).toEqual({
        fs: { command: "fs-server", args: ["--root", "."] },
      });
    });

    it("should accept a JSONC settings.json and edit it in place, preserving comments", async () => {
      // https://docs.augmentcode.com/cli/config: settings files support JSON
      // with Comments (comments and trailing commas).
      await writeFileContent(
        settingsPath(),
        `{
  // Hooks stay untouched by the mcp feature.
  "hooks": { "SessionStart": [{ "command": "echo hi" }], },
  "mcpServers": { "old": { "command": "old" } },
}
`,
      );

      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: { fs: { command: "fs" } } }),
      });

      const mcp = await AugmentcodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const content = mcp.getFileContent();
      expect(content).toContain("// Hooks stay untouched by the mcp feature.");
      expect(mcp.getJson().hooks).toEqual({ SessionStart: [{ command: "echo hi" }] });
      expect(mcp.getJson().mcpServers).toEqual({ fs: { command: "fs" } });
    });

    it("should initialize settings when the file does not exist", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: { fs: { command: "fs" } } }),
      });

      const mcp = await AugmentcodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      expect(mcp.getJson()).toEqual({ mcpServers: { fs: { command: "fs" } } });
    });
  });

  describe("fromFile", () => {
    it("should read existing settings and surface mcpServers", async () => {
      await writeFileContent(
        settingsPath(),
        JSON.stringify({ hooks: {}, mcpServers: { fs: { command: "fs" } } }),
      );

      const mcp = await AugmentcodeMcp.fromFile({ outputRoot: testDir, global: true });
      expect(mcp.getJson().mcpServers).toEqual({ fs: { command: "fs" } });
    });

    it("should read a JSONC settings.json on import", async () => {
      await writeFileContent(
        settingsPath(),
        `{
  /* shared servers */
  "mcpServers": { "fs": { "command": "fs", }, },
}`,
      );

      const mcp = await AugmentcodeMcp.fromFile({ outputRoot: testDir, global: true });
      expect(mcp.getJson().mcpServers).toEqual({ fs: { command: "fs" } });
    });

    it("should default to empty mcpServers when file is missing", async () => {
      const mcp = await AugmentcodeMcp.fromFile({ outputRoot: testDir, global: true });
      expect(mcp.getJson()).toEqual({ mcpServers: {} });
    });

    it("should overlay settings.local.json on top of settings.json at project scope", async () => {
      await writeFileContent(
        settingsPath(),
        JSON.stringify({ mcpServers: { base: { command: "base" } } }),
      );
      await writeFileContent(
        join(testDir, ".augment", "settings.local.json"),
        JSON.stringify({ mcpServers: { local: { command: "local" } } }),
      );

      const mcp = await AugmentcodeMcp.fromFile({ outputRoot: testDir, global: false });
      // `mcpServers` is a replace-key: the higher-precedence local file wins
      // wholesale over the base workspace settings.
      expect(mcp.getJson().mcpServers).toEqual({ local: { command: "local" } });
    });

    it("should not overlay settings.local.json in global mode", async () => {
      await writeFileContent(
        settingsPath(),
        JSON.stringify({ mcpServers: { base: { command: "base" } } }),
      );
      await writeFileContent(
        join(testDir, ".augment", "settings.local.json"),
        JSON.stringify({ mcpServers: { local: { command: "local" } } }),
      );

      const mcp = await AugmentcodeMcp.fromFile({ outputRoot: testDir, global: true });
      expect(mcp.getJson().mcpServers).toEqual({ base: { command: "base" } });
    });
  });

  describe("toRulesyncMcp", () => {
    it("should only surface mcpServers, not other settings keys", () => {
      const mcp = new AugmentcodeMcp({
        outputRoot: testDir,
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          hooks: { x: 1 },
          mcpServers: { fs: { command: "fs" } },
        }),
        global: true,
      });

      const rulesyncMcp = mcp.toRulesyncMcp();
      const json = JSON.parse(rulesyncMcp.getFileContent());
      expect(json.mcpServers).toEqual({ fs: { command: "fs" } });
      expect(json.hooks).toBeUndefined();
    });
  });

  describe("generation writes a merged file", () => {
    it("should not clobber hooks when written to disk via processor flow", async () => {
      await writeFileContent(
        settingsPath(),
        JSON.stringify({ hooks: { SessionStart: [] } }, null, 2),
      );
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: { fs: { command: "fs" } } }),
      });
      const mcp = await AugmentcodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      await writeFileContent(settingsPath(), mcp.getFileContent());
      const written = JSON.parse(await readFileContent(settingsPath()));
      expect(written.hooks).toEqual({ SessionStart: [] });
      expect(written.mcpServers).toEqual({ fs: { command: "fs" } });
    });

    it("should be an instance of ToolMcp", () => {
      const mcp = new AugmentcodeMcp({
        outputRoot: testDir,
        relativeDirPath: ".augment",
        relativeFilePath: "settings.json",
        fileContent: "{}",
        global: true,
      });
      expect(mcp).toBeInstanceOf(ToolMcp);
    });
  });

  describe("stdio server conversion", () => {
    it("should split an array command into command and args when generating", async () => {
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { foo: { command: ["npx", "-y", "foo-mcp"], args: ["--stdio"] } },
        }),
      });

      const mcp = await AugmentcodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      expect(mcp.getJson().mcpServers).toEqual({
        foo: { command: "npx", args: ["-y", "foo-mcp", "--stdio"] },
      });
    });
  });
});

describe("toAugmentcodeMcpServers", () => {
  it("should leave string commands, remote servers and command-less entries unchanged", () => {
    const logger = createMockLogger();
    const mcpServers = {
      local: { command: "node", args: ["server.js", "--port", "3000"], env: { A: "1" } },
      remote: { type: "http" as const, url: "https://example.com/mcp" },
      empty: {},
    };

    expect(toAugmentcodeMcpServers({ mcpServers, logger })).toEqual(mcpServers);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should split an array command, keeping the other keys", () => {
    const logger = createMockLogger();

    expect(
      toAugmentcodeMcpServers({
        mcpServers: { foo: { type: "stdio", command: ["uvx", "foo"], env: { A: "1" } } },
        logger,
      }),
    ).toEqual({ foo: { type: "stdio", command: "uvx", args: ["foo"], env: { A: "1" } } });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should warn about a command that contains whitespace without rewriting it", () => {
    const logger = createMockLogger();

    expect(
      toAugmentcodeMcpServers({ mcpServers: { foo: { command: "node server.js" } }, logger }),
    ).toEqual({ foo: { command: "node server.js" } });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain("Auggie 1.3.0+ starts stdio servers directly");
  });

  it("should not warn about an executable path with spaces in its directories", () => {
    const logger = createMockLogger();

    toAugmentcodeMcpServers({
      mcpServers: {
        posix: { command: "/opt/My Tools (beta)/mcp-server" },
        windows: { command: "C:\\Program Files\\nodejs\\node.exe", args: ["server.js"] },
        windowsX86: { command: "C:\\Program Files (x86)\\Tool\\mcp-server.exe" },
        array: { command: ["/opt/My Tools/mcp-server", "--stdio"] },
        relative: { command: "./My Tools/mcp-server" },
        variable: { command: "${HOME}/My Tools/mcp-server" },
      },
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["a program and its script", "node server.js"],
    ["an absolute program and its script", "/usr/bin/node server.js"],
    ["an absolute program and an absolute script", "/usr/bin/node /srv/server.js"],
    ["an absolute program and an option", "/usr/bin/python3 -m server"],
    ["a quoted path", '"C:\\Program Files\\Tool\\server.exe"'],
    ["an absolute launcher and a relative script", "/usr/bin/node dist/index.js"],
    ["env and a relative script", "/usr/bin/env node build/index.js"],
    ["an absolute python and a relative script", "/usr/bin/python3 scripts/server.py"],
    ["a launcher under a variable", "${HOME}/.local/bin/uv run src/server.py"],
    ["docker and an image name", "/usr/local/bin/docker run mcp/fetch"],
    ["a launcher and a URL", "/usr/bin/curl https://example.com/x"],
    ["a Windows launcher and a relative script", "C:\\tools\\node.exe dist\\index.js"],
    ["an unknown .exe followed by more words", "C:\\tools\\server.exe config\\settings.json"],
    ["an unknown program and a URL", "/opt/tools/proxy http://127.0.0.1:8080/x"],
    ["a versioned python and a relative script", "/usr/bin/python3.12 scripts/server.py"],
    ["a versioned node and a relative script", "/usr/local/bin/node22 dist/index.js"],
    ["tsx and a relative script", "/usr/local/bin/tsx src/server.ts"],
    ["a launcher-named directory before a space", "/Applications/Python 3.12/bin/python3"],
  ])("should warn about a command line: %s", (_label, command) => {
    const logger = createMockLogger();

    expect(toAugmentcodeMcpServers({ mcpServers: { foo: { command } }, logger })).toEqual({
      foo: { command },
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain("looks like a command line");
  });

  it.each([
    ["a leading space", { command: " node", args: ["server.js"] }],
    ["a trailing space", { command: "node ", args: ["server.js"] }],
    ["a trailing newline on a path", { command: "/opt/tools/mcp-server\n" }],
    ["a trailing space in an array command", { command: ["npx ", "-y", "foo-mcp"] }],
  ])("should warn about a command with %s", (_label, server) => {
    const logger = createMockLogger();

    toAugmentcodeMcpServers({ mcpServers: { foo: server }, logger });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain("has leading or trailing whitespace");
  });

  it("should give both warnings for a command line with leading whitespace", () => {
    const logger = createMockLogger();

    toAugmentcodeMcpServers({ mcpServers: { foo: { command: " node server.js" } }, logger });

    expect(logger.warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining("has leading or trailing whitespace"),
      expect.stringContaining("looks like a command line"),
    ]);
  });

  it("should not detect an unknown program followed by relative-path arguments", () => {
    // The documented gap: nothing tells this apart from a path whose
    // directories hold spaces.
    const logger = createMockLogger();

    toAugmentcodeMcpServers({
      mcpServers: { foo: { command: "/opt/tools/my-server config/settings.json" } },
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should warn about an empty command array, which leaves no command to write", () => {
    const logger = createMockLogger();

    expect(
      toAugmentcodeMcpServers({
        mcpServers: { foo: { type: "stdio", command: [], args: ["--stdio"] } },
        logger,
      }),
    ).toEqual({ foo: { type: "stdio", args: ["--stdio"] } });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain('the command of "foo" is empty');
  });

  it("should warn about an empty or blank string command", () => {
    const logger = createMockLogger();

    toAugmentcodeMcpServers({
      mcpServers: { empty: { command: "" }, blank: { command: "  " } },
      logger,
    });

    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining('the command of "empty" is empty'),
      expect.stringContaining('the command of "blank" is empty'),
    ]);
  });

  it("should keep a server named __proto__ as an own key without touching the prototype", () => {
    const logger = createMockLogger();
    // Parsed rather than written as a literal, so `__proto__` is an own key,
    // as it is in a file read off disk.
    const mcpServers = JSON.parse(
      '{"__proto__": {"command": ["node", "server.js"]}, "toString": {"command": "uvx"}}',
    );

    const converted = toAugmentcodeMcpServers({ mcpServers, logger });

    expect(Object.getPrototypeOf(converted)).toBe(Object.prototype);
    expect(Object.keys(converted)).toEqual(["__proto__", "toString"]);
    expect(Object.getOwnPropertyDescriptor(converted, "__proto__")?.value).toEqual({
      command: "node",
      args: ["server.js"],
    });
    expect(JSON.parse(JSON.stringify(converted))).toEqual(
      JSON.parse(
        '{"__proto__": {"command": "node", "args": ["server.js"]}, "toString": {"command": "uvx"}}',
      ),
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should warn about args entries that hold an option and its value", () => {
    const logger = createMockLogger();

    expect(
      toAugmentcodeMcpServers({
        mcpServers: { foo: { command: ["node", "server.js", "--port 3000"] } },
        logger,
      }),
    ).toEqual({ foo: { command: "node", args: ["server.js", "--port 3000"] } });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain('"--port 3000"');
  });

  it("should not warn about a shell script argument or an option with an attached value", () => {
    const logger = createMockLogger();

    toAugmentcodeMcpServers({
      mcpServers: {
        shell: { command: "/bin/sh", args: ["-c", "node server.js --port 3000"] },
        attached: { command: "node", args: ["--title=my server"] },
      },
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });
});
