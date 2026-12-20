import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { AugmentcodePluginMcp } from "./augmentcode-plugin-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("AugmentcodePluginMcp", () => {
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

  const rulesyncMcpOf = (mcpServers: Record<string, unknown>) =>
    new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({ mcpServers }),
    });

  it("should write .mcp.json with an array command split into command and args", async () => {
    const mcp = await AugmentcodePluginMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: rulesyncMcpOf({
        foo: { command: ["npx", "-y", "foo-mcp"] },
        remote: { type: "http", url: "https://example.com/mcp" },
      }),
    });

    expect(mcp).toBeInstanceOf(AugmentcodePluginMcp);
    expect(mcp.getRelativeFilePath()).toBe(".mcp.json");
    expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
      foo: { command: "npx", args: ["-y", "foo-mcp"] },
      remote: { type: "http", url: "https://example.com/mcp" },
    });
  });

  it("should warn once per server whose command or script leaves the plugin", async () => {
    const logger = createMockLogger();

    await AugmentcodePluginMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: rulesyncMcpOf({
        both: { command: "./../bin/node", args: ["../../s.js"] },
        bareArg: { command: "node", args: ["a/../../s.js"] },
        withCwd: { command: "../bin/server", cwd: "${AUGMENT_PLUGIN_ROOT}/servers" },
        nested: { command: "servers/../../evil", env: { SECRET: "do-not-print" } },
        inside: { command: "./servers/../bin/server" },
        data: { command: "npx", args: ["-y", "server-filesystem", "../docs"] },
      }),
      logger,
    });

    const messages = logger.warn.mock.calls.map(([message]) => String(message));
    expect(messages).toEqual([
      expect.stringContaining(
        `AugmentCode plugin MCP server "both": its \`command\` and a file its runner executes are paths that lead out of the plugin`,
      ),
      expect.stringContaining(`AugmentCode plugin MCP server "nested": its \`command\``),
    ]);
    expect(messages[0]).toContain("not anchored to ${AUGMENT_PLUGIN_ROOT}");
    expect(messages.join("\n")).not.toContain("do-not-print");
    expect(messages.join("\n")).not.toContain("evil");
  });

  it("should warn about a command line that Auggie 1.3.0+ cannot start", async () => {
    const logger = createMockLogger();

    await AugmentcodePluginMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: rulesyncMcpOf({ foo: { command: "node server.js" } }),
      logger,
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain("AugmentCode plugin MCP");
  });

  it("should import the plugin .mcp.json back unchanged", async () => {
    const generated = await AugmentcodePluginMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: rulesyncMcpOf({ foo: { command: ["npx", "foo-mcp"] } }),
    });

    expect(JSON.parse(generated.toRulesyncMcp().getFileContent()).mcpServers).toEqual({
      foo: { command: "npx", args: ["foo-mcp"] },
    });
  });

  describe("plugin-root anchoring", () => {
    const generate = async (mcpServers: Record<string, unknown>) => {
      const logger = createMockLogger();
      const mcp = await AugmentcodePluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: rulesyncMcpOf(mcpServers),
        logger,
      });
      return { mcp, servers: JSON.parse(mcp.getFileContent()).mcpServers, logger };
    };

    it("should anchor a relative command and the script a runner executes", async () => {
      const { servers, logger } = await generate({
        bundled: { command: "./servers/db-server", args: ["--config", "./config.json"] },
        bare: { command: "servers/db-server" },
        script: { command: "node", args: ["./dist/server.js", "./docs"] },
        inline: { command: ["uv", "run", "./server.py"] },
        spaced: { command: "./My Tools/server" },
      });

      expect(servers).toEqual({
        bundled: {
          command: "${AUGMENT_PLUGIN_ROOT}/servers/db-server",
          args: ["--config", "./config.json"],
        },
        bare: { command: "${AUGMENT_PLUGIN_ROOT}/servers/db-server" },
        script: { command: "node", args: ["${AUGMENT_PLUGIN_ROOT}/dist/server.js", "./docs"] },
        inline: { command: "uv", args: ["run", "${AUGMENT_PLUGIN_ROOT}/server.py"] },
        spaced: { command: "${AUGMENT_PLUGIN_ROOT}/My Tools/server" },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should split an array command the Auggie way only, and anchor string and array commands alike", async () => {
      const { servers, logger } = await generate({
        bare: { command: ["npx", "-y", "foo-mcp"], args: ["--verbose"] },
        bundled: { command: ["./servers/db-server", "--port", "8080"] },
        string: { command: "./servers/db-server", args: ["--port", "8080"] },
      });

      expect(servers).toEqual({
        bare: { command: "npx", args: ["-y", "foo-mcp", "--verbose"] },
        bundled: { command: "${AUGMENT_PLUGIN_ROOT}/servers/db-server", args: ["--port", "8080"] },
        string: { command: "${AUGMENT_PLUGIN_ROOT}/servers/db-server", args: ["--port", "8080"] },
      });
      // The Claude-format writers' own split, and its warning, stay off here.
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should leave executables on PATH, outside paths, variables and other fields as written", async () => {
      const mcpServers = {
        npx: { command: "npx", args: ["-y", "@upstash/context7-mcp"] },
        absolute: { command: "/usr/local/bin/server" },
        home: { command: "~/bin/server" },
        parent: { command: "../shared/server" },
        variable: { command: "${AUGGIE_PLUGIN_ROOT}/bin/server" },
        data: { command: "npx", args: ["-y", "server-filesystem", "./docs"] },
        fields: {
          command: "node",
          args: ["-e", "./not-a-script.js"],
          env: { CONFIG: "./config.json" },
          cwd: "./work",
        },
        remote: { type: "http", url: "https://example.com/mcp", headers: { "X-Path": "./x" } },
      };

      const { servers } = await generate(mcpServers);

      expect(servers).toEqual(mcpServers);
    });

    it("should not anchor a command line, which Auggie 1.3.0+ reads as one executable name", async () => {
      const { servers, logger } = await generate({
        scoped: { command: "npx -y @upstash/context7-mcp" },
        script: { command: "node ./dist/server.js" },
        padded: { command: " ./servers/db-server" },
      });

      expect(servers).toEqual({
        scoped: { command: "npx -y @upstash/context7-mcp" },
        script: { command: "node ./dist/server.js" },
        padded: { command: " ./servers/db-server" },
      });
      expect(logger.warn).toHaveBeenCalledTimes(3);
    });

    it("should import every braced plugin-root spelling back as a ./ path", async () => {
      const mcp = new AugmentcodePluginMcp({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            augment: { command: "${AUGMENT_PLUGIN_ROOT}/servers/db-server" },
            auggie: { command: "node", args: ["${AUGGIE_PLUGIN_ROOT}/dist/server.js"] },
            claude: { command: "uv", args: ["run", "${CLAUDE_PLUGIN_ROOT}/server.py"] },
            data: {
              command: "npx",
              args: ["-y", "server-filesystem", "${AUGMENT_PLUGIN_ROOT}/docs"],
              env: { CONFIG: "${AUGMENT_PLUGIN_ROOT}/config.json" },
            },
            shell: { command: "$AUGMENT_PLUGIN_ROOT/servers/db-server" },
          },
        }),
      });

      expect(JSON.parse(mcp.toRulesyncMcp().getFileContent()).mcpServers).toEqual({
        augment: { command: "./servers/db-server" },
        auggie: { command: "node", args: ["./dist/server.js"] },
        claude: { command: "uv", args: ["run", "./server.py"] },
        // A data argument and an `env` value generate never anchors, and the
        // unbraced spelling Auggie does not replace, stay as written.
        data: {
          command: "npx",
          args: ["-y", "server-filesystem", "${AUGMENT_PLUGIN_ROOT}/docs"],
          env: { CONFIG: "${AUGMENT_PLUGIN_ROOT}/config.json" },
        },
        shell: { command: "$AUGMENT_PLUGIN_ROOT/servers/db-server" },
      });
    });

    const importServers = (mcpServers: Record<string, unknown>) =>
      JSON.parse(
        new AugmentcodePluginMcp({
          outputRoot: testDir,
          relativeDirPath: ".",
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify({ mcpServers }),
        })
          .toRulesyncMcp()
          .getFileContent(),
      ).mcpServers;

    it("should keep an anchored command line as written through import and generate", async () => {
      // Works on Auggie 1.2.x, which runs it through a shell. Its `./` form is
      // a command line generate would not anchor again.
      const native = {
        shell: { command: "${AUGMENT_PLUGIN_ROOT}/bin/server --port 3000" },
        runner: { command: "${CLAUDE_PLUGIN_ROOT}/bin/node ./dist/server.js" },
      };

      const imported = importServers(native);
      const { mcp, servers } = await generate(imported);

      expect(imported).toEqual(native);
      expect(servers).toEqual(native);
      expect(importServers(JSON.parse(mcp.getFileContent()).mcpServers)).toEqual(native);
      const { servers: regenerated } = await generate(importServers(servers));
      expect(regenerated).toEqual(native);
    });

    it("should not anchor a path whose .. segments lead out of the plugin", async () => {
      const source = {
        dotParent: { command: "./../evil" },
        nested: { command: "servers/../../evil" },
        windows: { command: ".\\..\\evil.exe" },
        script: { command: "node", args: ["./dist/../../s.js"] },
        inside: { command: "./servers/../bin/server" },
      };

      const { mcp, servers } = await generate(source);

      expect(servers).toEqual({
        ...source,
        inside: { command: "${AUGMENT_PLUGIN_ROOT}/servers/../bin/server" },
      });
      // What generate left alone imports unchanged, and the anchored path whose
      // `..` segments stay inside the plugin imports back as the source wrote it.
      const imported = importServers(JSON.parse(mcp.getFileContent()).mcpServers);
      expect(imported).toEqual(source);
      const { servers: regenerated } = await generate(imported);
      expect(regenerated).toEqual(servers);
    });

    it("should relativize a plugin-root path whose .. segments stay inside the plugin", async () => {
      const native = {
        command: { command: "${AUGMENT_PLUGIN_ROOT}/servers/../bin/server" },
        script: { command: "node", args: ["${AUGGIE_PLUGIN_ROOT}/dist/../lib/s.js"] },
      };

      expect(importServers(native)).toEqual({
        command: { command: "./servers/../bin/server" },
        script: { command: "node", args: ["./dist/../lib/s.js"] },
      });
    });

    it("should not relativize a plugin-root path that leaves the plugin on import", async () => {
      const native = {
        command: { command: "${CLAUDE_PLUGIN_ROOT}/../../evil" },
        middle: { command: "${AUGMENT_PLUGIN_ROOT}/bin/../../evil" },
        script: { command: "node", args: ["${AUGGIE_PLUGIN_ROOT}/../s.js"] },
        windows: { command: "${AUGMENT_PLUGIN_ROOT}/..\\evil.exe" },
      };

      const imported = importServers(native);

      expect(imported).toEqual(native);
      const { servers } = await generate(imported);
      expect(servers).toEqual(native);
    });

    it("should warn on import about a plugin-root value the canonical source keeps", async () => {
      await writeFileContent(
        join(testDir, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            out: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/../s.js"] },
            inside: { command: "${AUGMENT_PLUGIN_ROOT}/bin/server" },
            cwd: { command: "npx", cwd: "${AUGGIE_PLUGIN_ROOT}/srv" },
            unbraced: { command: "npx", env: { ROOT: "$AUGMENT_PLUGIN_ROOT" } },
          },
        }),
      );
      const logger = createMockLogger();
      const mcp = await AugmentcodePluginMcp.fromFile({ outputRoot: testDir, logger });
      mcp.toRulesyncMcp();

      const messages = logger.warn.mock.calls.map(([message]) => String(message));
      expect(messages).toEqual([
        expect.stringContaining('Import from AugmentCode plugin: MCP server "out" keeps'),
        expect.stringContaining('Import from AugmentCode plugin: MCP server "cwd" keeps'),
      ]);
      expect(messages[0]).toContain("${AUGMENT_PLUGIN_ROOT}");
      expect(messages[0]).not.toContain("s.js");
    });

    it("should round-trip anchored paths through generate and import", async () => {
      const source = {
        bundled: { command: "./servers/db-server" },
        script: { command: "node", args: ["./dist/server.js", "./docs"] },
      };

      const { mcp } = await generate(source);

      expect(JSON.parse(mcp.toRulesyncMcp().getFileContent()).mcpServers).toEqual(source);
    });
  });

  it("should return an AugmentcodePluginMcp for deletion", () => {
    const mcp = AugmentcodePluginMcp.forDeletion({
      outputRoot: testDir,
      relativeDirPath: ".",
      relativeFilePath: ".mcp.json",
    });

    expect(mcp).toBeInstanceOf(AugmentcodePluginMcp);
  });
});
