import { join } from "node:path";

import { load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { McpProcessor } from "./mcp-processor.js";
import { RovoMcp } from "./rovo-mcp.js";
import { RovodevMcp } from "./rovodev-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("RovoMcp", () => {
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

  const makeRulesyncMcp = (config: Record<string, unknown>) =>
    new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify(config),
    });

  it("should be a global-only target writing ~/.rovo/mcp.json and ~/.rovo/config.yml", () => {
    expect(McpProcessor.getToolTargets({ global: true })).toContain("rovo");
    expect(McpProcessor.getToolTargets()).not.toContain("rovo");
    expect(RovoMcp.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ".rovo",
      relativeFilePath: "mcp.json",
    });
    expect(RovoMcp.getExtraSharedWritePaths()).toEqual([
      { relativeDirPath: ".rovo", relativeFilePath: "config.yml" },
    ]);
    expect(RovodevMcp.getSettablePaths({ global: true }).relativeDirPath).toBe(".rovodev");
  });

  it("should write the servers, with the rovodev block, in Rovo Dev's shape", async () => {
    const rulesyncMcp = makeRulesyncMcp({
      mcpServers: { shared: { type: "http", url: "https://example.com/mcp" } },
      rovodev: { mcpServers: { rovoOnly: { command: "rovo-only" } } },
    }).forTarget({ toolTarget: "rovo", global: true });

    const mcp = await RovoMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, global: true });

    expect(mcp).toBeInstanceOf(RovoMcp);
    expect(mcp.getRelativeDirPath()).toBe(".rovo");
    expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
      shared: { transport: "http", url: "https://example.com/mcp" },
      rovoOnly: { command: "rovo-only" },
    });
    // Like Rovo Dev's, the file is not created just to hold no servers.
    expect(mcp.shouldSkipCreationWhenPayloadEmpty()).toBe(true);
  });

  it("should leave a disabled server out of ~/.rovo/mcp.json, since Rovo CLI does not disable by name", async () => {
    const logger = createMockLogger();
    const rulesyncMcp = makeRulesyncMcp({
      mcpServers: { on: { command: "on" }, off: { command: "off", disabled: true } },
    });

    const mcp = await RovoMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      global: true,
      logger,
    });

    expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({ on: { command: "on" } });
    expect(logger.warn).toHaveBeenCalledWith(
      'Rovo CLI MCP: skipping disabled server "off". Rovo CLI matches mcp.disabledMcpServers against ' +
        "its own server identifier, not the server name, so rulesync cannot switch it off.",
    );
  });

  it("should point mcpConfigPath at ~/.rovo/mcp.json and keep server names out of disabledMcpServers", async () => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      "mcp:\n  disabledMcpServers:\n    - 'stdio:legacy:--serve'\n",
    );
    const logger = createMockLogger();
    const rulesyncMcp = makeRulesyncMcp({
      mcpServers: { on: { command: "on" }, off: { command: "off", disabled: true } },
    });

    const auxiliary = await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp,
      logger,
    });

    expect(auxiliary).toHaveLength(1);
    expect(auxiliary[0]!.getRelativeDirPath()).toBe(".rovo");
    expect(auxiliary[0]!.getRelativeFilePath()).toBe("config.yml");
    const content = auxiliary[0]!.getFileContent();
    expect(content).toContain("mcpConfigPath: ~/.rovo/mcp.json");
    // The user's own entry, in Rovo CLI's identifier form, stays as it is.
    expect(content).toContain("- stdio:legacy:--serve");
    expect(content).not.toContain("off");
    // `~/.rovo/mcp.json` is already Rovo CLI's default, so naming it is a note,
    // not the machine-wide warning Rovo Dev's pointer gets.
    expect(logger.info).toHaveBeenCalledWith(
      'Rovo CLI MCP: setting mcp.mcpConfigPath to "~/.rovo/mcp.json" in ~/.rovo/config.yml, ' +
        "the file Rovo CLI reads by default.",
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should not warn when the ~/.rovo/mcp.json the pointer names is left with no servers", async () => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      "mcp:\n  mcpConfigPath: ~/.rovo/mcp.json\n",
    );
    const logger = createMockLogger();

    await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp: makeRulesyncMcp({ mcpServers: { paused: { command: "node", disabled: true } } }),
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should leave a copied pointer to ~/.rovodev/mcp.json alone and say how to fix it", async () => {
    // A config.yml copied from ~/.rovodev by hand, without the migration
    // guide's rewrite of `.rovodev` to `.rovo`.
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      "mcp:\n  mcpConfigPath: ~/.rovodev/mcp.json\n",
    );
    const logger = createMockLogger();

    const auxiliary = await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp: makeRulesyncMcp({ mcpServers: { managed: { command: "node" } } }),
      logger,
    });

    expect(auxiliary[0]!.getFileContent()).toContain("mcpConfigPath: ~/.rovodev/mcp.json");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'the generated ~/.rovo/mcp.json is unused until it is set to "~/.rovo/mcp.json"',
      ),
    );
  });

  it("should not hold the pointer back for ~/.rovo/mcp_config.json, which Rovo CLI never reads", async () => {
    // Rovo Dev withholds its pointer while ~/.rovodev/mcp_config.json (a
    // default its settings reference documents) holds servers. Rovo CLI's only
    // default is ~/.rovo/mcp.json, so a file under that other name changes
    // nothing.
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "mcp_config.json"),
      JSON.stringify({ mcpServers: { legacy: { command: "legacy" } } }),
    );

    const auxiliary = await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp: makeRulesyncMcp({ mcpServers: { managed: { command: "node" } } }),
      logger: createMockLogger(),
    });

    expect(auxiliary[0]!.getFileContent()).toContain("mcpConfigPath: ~/.rovo/mcp.json");
  });

  it.each([
    ["no ~/.rovo/config.yml", undefined],
    ["an empty ~/.rovo/config.yml", ""],
  ])(
    "should import ~/.rovo/mcp.json without a warning when there is %s",
    async (_label, config) => {
      await ensureDir(join(testDir, ".rovo"));
      await writeFileContent(
        join(testDir, ".rovo", "mcp.json"),
        JSON.stringify({ mcpServers: { kept: { command: "kept" } } }),
      );
      if (config !== undefined) {
        await writeFileContent(join(testDir, ".rovo", "config.yml"), config);
      }
      const logger = createMockLogger();

      const mcp = await RovoMcp.fromFile({ outputRoot: testDir, global: true, logger });

      expect(JSON.parse(mcp.toRulesyncMcp().getFileContent()).mcpServers).toEqual({
        kept: { command: "kept" },
      });
      // `rovo config` creates an empty config.yml, and Rovo CLI then reads
      // ~/.rovo/mcp.json, so a missing pointer is not worth a warning.
      expect(logger.warn).not.toHaveBeenCalled();
    },
  );

  it("should import disabled stdio servers by identifier and leave plain names ineffective", async () => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          kept: { command: "kept" },
          paused: { command: "paused" },
          legacy: { command: "legacy", args: ["--serve"] },
          python: { command: "/usr/bin/python3", args: ["-I", "server.py", "off"] },
          otherArgs: { command: "legacy", args: ["--other"] },
          plain: { command: "plain" },
        },
      }),
    );
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      [
        "mcp:",
        "  mcpConfigPath: ~/.rovo/mcp.json",
        "  disabledMcpServers:",
        "    - paused",
        "    - 'stdio:legacy:--serve'",
        "    - 'stdio:/usr/bin/python3:-I server.py off'",
        "    - 'stdio:plain:'",
      ].join("\n"),
    );
    const logger = createMockLogger();

    const mcp = await RovoMcp.fromFile({ outputRoot: testDir, global: true, logger });

    expect(mcp).toBeInstanceOf(RovoMcp);
    expect(mcp.getRelativeDirPath()).toBe(".rovo");
    expect(JSON.parse(mcp.toRulesyncMcp().getFileContent()).mcpServers).toEqual({
      kept: { command: "kept" },
      // A plain name in Rovo CLI's list switches nothing off, so it must not
      // become `disabled: true` on import.
      paused: { command: "paused" },
      legacy: { command: "legacy", args: ["--serve"], disabled: true },
      python: {
        command: "/usr/bin/python3",
        args: ["-I", "server.py", "off"],
        disabled: true,
      },
      otherArgs: { command: "legacy", args: ["--other"] },
      plain: { command: "plain", disabled: true },
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'Rovo CLI MCP: mcp.disabledMcpServers lists "paused" by name, which Rovo CLI does not match; ' +
        "importing it as enabled.",
    );
  });

  it("should round-trip a disabled stdio server across import, generate, and import", async () => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          on: { command: "on" },
          off: { command: "npx", args: ["-y", "x"] },
        },
      }),
    );
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      [
        "mcp:",
        "  mcpConfigPath: ~/.rovo/mcp.json",
        "  disabledMcpServers:",
        "    - 'stdio:npx:-y x'",
      ].join("\n"),
    );

    const firstImportLogger = createMockLogger();
    const imported = await RovoMcp.fromFile({
      outputRoot: testDir,
      global: true,
      logger: firstImportLogger,
    });
    expect(firstImportLogger.warn).not.toHaveBeenCalled();

    const canonical = imported.toRulesyncMcp();
    expect(JSON.parse(canonical.getFileContent()).mcpServers).toEqual({
      on: { command: "on" },
      off: { command: "npx", args: ["-y", "x"], disabled: true },
    });

    const generateLogger = createMockLogger();
    const generated = await RovoMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: canonical,
      global: true,
      logger: generateLogger,
    });
    const auxiliary = await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp: canonical,
      logger: generateLogger,
    });

    expect(generateLogger.warn).not.toHaveBeenCalled();
    expect(JSON.parse(generated.getFileContent()).mcpServers).toEqual({
      on: { command: "on" },
      off: { command: "npx", args: ["-y", "x"] },
    });
    expect(auxiliary[0]!.getFileContent()).toContain("stdio:npx:-y x");

    await writeFileContent(join(testDir, ".rovo", "mcp.json"), generated.getFileContent());
    await writeFileContent(join(testDir, ".rovo", "config.yml"), auxiliary[0]!.getFileContent());

    const secondImport = await RovoMcp.fromFile({
      outputRoot: testDir,
      global: true,
      logger: createMockLogger(),
    });
    expect(JSON.parse(secondImport.toRulesyncMcp().getFileContent()).mcpServers).toEqual({
      on: { command: "on" },
      off: { command: "npx", args: ["-y", "x"], disabled: true },
    });
  });

  it("should remove a matching identifier when a disabled server is re-enabled", async () => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      [
        "mcp:",
        "  mcpConfigPath: ~/.rovo/mcp.json",
        "  disabledMcpServers:",
        "    - 'stdio:npx:-y x'",
        "    - 'stdio:unmanaged:--keep'",
      ].join("\n"),
    );
    const logger = createMockLogger();
    const rulesyncMcp = makeRulesyncMcp({
      mcpServers: { off: { command: "npx", args: ["-y", "x"] } },
    });

    const generated = await RovoMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      global: true,
      logger,
    });
    const auxiliary = await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp,
      logger,
    });

    const configContent = auxiliary[0]!.getFileContent();
    expect(configContent).not.toContain("stdio:npx:-y x");
    expect(configContent).toContain("stdio:unmanaged:--keep");
    expect(logger.warn).toHaveBeenCalledWith(
      'Rovo CLI MCP: re-enabling "off" — the canonical config does not mark it disabled. ' +
        'Set "disabled": true in .rulesync/mcp.jsonc to keep a managed server off.',
    );

    await writeFileContent(join(testDir, ".rovo", "mcp.json"), generated.getFileContent());
    await writeFileContent(join(testDir, ".rovo", "config.yml"), configContent);

    const reimported = await RovoMcp.fromFile({
      outputRoot: testDir,
      global: true,
      logger: createMockLogger(),
    });
    expect(JSON.parse(reimported.toRulesyncMcp().getFileContent()).mcpServers).toEqual({
      off: { command: "npx", args: ["-y", "x"] },
    });
  });

  it.each([
    ["another file", "~/mine.json"],
    ["a variable", "$HOME/.rovo/mcp.json"],
    ["nothing", ""],
  ])(
    "should keep the disabled entries while mcpConfigPath names %s",
    async (_label, mcpConfigPath) => {
      const entries = ["on", "stdio:npx:-y x"];
      await writeFileContent(
        join(testDir, ".rovo", "config.yml"),
        JSON.stringify({ mcp: { mcpConfigPath, disabledMcpServers: entries } }),
      );
      const logger = createMockLogger();

      const [config] = await RovoMcp.getAuxiliaryFiles({
        outputRoot: testDir,
        global: true,
        rulesyncMcp: makeRulesyncMcp({
          mcpServers: { on: { command: "npx", args: ["-y", "x"] } },
        }),
        logger,
      });

      expect(load(config!.getFileContent())).toEqual({
        mcp: { mcpConfigPath, disabledMcpServers: entries },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('keeping the mcp.disabledMcpServers entries that match "on"'),
      );
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("re-enabling"));
    },
  );

  it.each([
    ["unset", {}],
    ["null", { mcpConfigPath: null }],
  ])("should remove a re-enabled server's identifier while mcpConfigPath is %s", async (_, mcp) => {
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      JSON.stringify({ mcp: { ...mcp, disabledMcpServers: ["stdio:on:"] } }),
    );

    const [config] = await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp: makeRulesyncMcp({ mcpServers: { on: { command: "on" } } }),
    });

    expect(load(config!.getFileContent())).toEqual({
      mcp: { mcpConfigPath: "~/.rovo/mcp.json" },
    });
  });

  it("should import without a warning while mcpConfigPath is null", async () => {
    await writeFileContent(join(testDir, ".rovo", "config.yml"), "mcp:\n  mcpConfigPath:\n");
    const logger = createMockLogger();

    await RovoMcp.fromFile({ outputRoot: testDir, global: true, logger });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should keep a shared identifier when another managed server with that identifier stays disabled", async () => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      [
        "mcp:",
        "  mcpConfigPath: ~/.rovo/mcp.json",
        "  disabledMcpServers:",
        "    - 'stdio:npx:-y x'",
      ].join("\n"),
    );
    const logger = createMockLogger();
    const rulesyncMcp = makeRulesyncMcp({
      mcpServers: {
        enabledCopy: { command: "npx", args: ["-y", "x"] },
        disabledCopy: { command: "npx", args: ["-y", "x"], disabled: true },
      },
    });

    const auxiliary = await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp,
      logger,
    });

    expect(auxiliary[0]!.getFileContent()).toContain("stdio:npx:-y x");
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'Rovo CLI MCP: "enabledCopy" shares a server identifier with a disabled server in ' +
        "mcp.disabledMcpServers, so Rovo CLI will keep it disabled.",
    );
  });

  it("should add the full stdio identifier when preserving a disabled server matched by bare form", async () => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      [
        "mcp:",
        "  mcpConfigPath: ~/.rovo/mcp.json",
        "  disabledMcpServers:",
        "    - 'stdio:foo'",
      ].join("\n"),
    );
    const logger = createMockLogger();
    const rulesyncMcp = makeRulesyncMcp({
      mcpServers: { foo: { command: "foo", disabled: true } },
    });

    const generated = await RovoMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      global: true,
      logger,
    });
    const auxiliary = await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp,
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
    expect(JSON.parse(generated.getFileContent()).mcpServers).toEqual({
      foo: { command: "foo" },
    });
    const configContent = auxiliary[0]!.getFileContent();
    expect(configContent).toContain("- stdio:foo\n");
    expect(configContent).toContain("- 'stdio:foo:'");
  });

  it("should match and round-trip a Windows path command using the bare identifier form", async () => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          win: { command: "C:\\tools\\srv.exe" },
        },
      }),
    );
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      [
        "mcp:",
        "  mcpConfigPath: ~/.rovo/mcp.json",
        "  disabledMcpServers:",
        "    - 'stdio:C:\\tools\\srv.exe'",
      ].join("\n"),
    );

    const importLogger = createMockLogger();
    const imported = await RovoMcp.fromFile({
      outputRoot: testDir,
      global: true,
      logger: importLogger,
    });
    expect(importLogger.warn).not.toHaveBeenCalled();

    const canonical = imported.toRulesyncMcp();
    expect(JSON.parse(canonical.getFileContent()).mcpServers).toEqual({
      win: { command: "C:\\tools\\srv.exe", disabled: true },
    });

    const generateLogger = createMockLogger();
    const generated = await RovoMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: canonical,
      global: true,
      logger: generateLogger,
    });
    const auxiliary = await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp: canonical,
      logger: generateLogger,
    });

    expect(generateLogger.warn).not.toHaveBeenCalled();
    expect(JSON.parse(generated.getFileContent()).mcpServers).toEqual({
      win: { command: "C:\\tools\\srv.exe" },
    });
    const configContent = auxiliary[0]!.getFileContent();
    expect(configContent).toContain("stdio:C:\\tools\\srv.exe");
    expect(configContent).toContain("stdio:C:\\tools\\srv.exe:");
  });

  it("should import a listed remote server with a leftover command as disabled but not generate it", async () => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          withUrl: { command: "foo", url: "https://example.com/mcp" },
          withRemoteTransport: { command: "bar", transport: "http" },
        },
      }),
    );
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      [
        "mcp:",
        "  mcpConfigPath: ~/.rovo/mcp.json",
        "  disabledMcpServers:",
        "    - 'stdio:foo:'",
        "    - 'stdio:bar:'",
      ].join("\n"),
    );

    const importLogger = createMockLogger();
    const imported = await RovoMcp.fromFile({
      outputRoot: testDir,
      global: true,
      logger: importLogger,
    });
    expect(JSON.parse(imported.toRulesyncMcp().getFileContent()).mcpServers).toEqual({
      withUrl: { command: "foo", url: "https://example.com/mcp", disabled: true },
      withRemoteTransport: { command: "bar", type: "http", disabled: true },
    });
    expect(importLogger.warn).not.toHaveBeenCalled();

    const generateLogger = createMockLogger();
    const rulesyncMcp = makeRulesyncMcp({
      mcpServers: {
        withUrl: { command: "foo", url: "https://example.com/mcp", disabled: true },
        withRemoteType: { command: "bar", type: "http", disabled: true },
      },
    });
    const generated = await RovoMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      global: true,
      logger: generateLogger,
    });
    expect(JSON.parse(generated.getFileContent()).mcpServers).toEqual({});
    expect(generateLogger.warn).toHaveBeenCalledTimes(2);
  });

  it("should warn with count only for unmatched disabledMcpServers entries on import", async () => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          remote: { transport: "http", url: "https://example.com/mcp" },
          badArgs: { command: "node", args: [123] },
        },
      }),
    );
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      [
        "mcp:",
        "  mcpConfigPath: ~/.rovo/mcp.json",
        "  disabledMcpServers:",
        "    - 'url:https://secret-token@example.com/mcp'",
        "    - 'stdio:other:--api-key=secret-key'",
      ].join("\n"),
    );
    const logger = createMockLogger();

    const mcp = await RovoMcp.fromFile({ outputRoot: testDir, global: true, logger });

    expect(JSON.parse(mcp.toRulesyncMcp().getFileContent()).mcpServers).toEqual({
      remote: { type: "http", url: "https://example.com/mcp" },
      badArgs: { command: "node", args: [123] },
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = String(logger.warn.mock.calls[0]?.[0]);
    expect(message).toBe(
      "Rovo CLI MCP: 2 entries in mcp.disabledMcpServers did not match any imported stdio server " +
        "and were not imported as disabled.",
    );
    expect(message).not.toContain("secret-token");
    expect(message).not.toContain("secret-key");
  });

  it("should not collide bare stdio:<command> with stdio:<command>:<args> when command contains a colon", async () => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          colonCmd: { command: "a:b" },
          splitCmd: { command: "a", args: ["b"] },
        },
      }),
    );
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      [
        "mcp:",
        "  mcpConfigPath: ~/.rovo/mcp.json",
        "  disabledMcpServers:",
        "    - 'stdio:a:b'",
      ].join("\n"),
    );
    const logger = createMockLogger();

    const mcp = await RovoMcp.fromFile({ outputRoot: testDir, global: true, logger });

    expect(JSON.parse(mcp.toRulesyncMcp().getFileContent()).mcpServers).toEqual({
      colonCmd: { command: "a:b" },
      splitCmd: { command: "a", args: ["b"], disabled: true },
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('importing "colonCmd" as enabled'),
    );
  });

  it("should not remove a valid identifier entry just because a managed server has that name", async () => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      [
        "mcp:",
        "  mcpConfigPath: ~/.rovo/mcp.json",
        "  disabledMcpServers:",
        "    - 'stdio:other:--serve'",
      ].join("\n"),
    );
    const logger = createMockLogger();
    const rulesyncMcp = makeRulesyncMcp({
      mcpServers: {
        "stdio:other:--serve": { command: "different" },
      },
    });

    const auxiliary = await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp,
      logger,
    });

    expect(auxiliary[0]!.getFileContent()).toContain("stdio:other:--serve");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should quote and escape server names in removing and re-enabling warnings", async () => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      [
        "mcp:",
        "  mcpConfigPath: ~/.rovo/mcp.json",
        "  disabledMcpServers:",
        '    - "bad\\nname"',
        "    - 'stdio:svc:--run'",
      ].join("\n"),
    );
    const logger = createMockLogger();
    const rulesyncMcp = makeRulesyncMcp({
      mcpServers: {
        "bad\nname": { command: "ok" },
        "re\tenable": { command: "svc", args: ["--run"] },
      },
    });

    await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp,
      logger,
    });

    expect(logger.warn).toHaveBeenCalledWith(
      'Rovo CLI MCP: re-enabling "reenable" — the canonical config does not mark it disabled. ' +
        'Set "disabled": true in .rulesync/mcp.jsonc to keep a managed server off.',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      'Rovo CLI MCP: removing "badname" from mcp.disabledMcpServers — Rovo CLI matches those entries ' +
        "against its own server identifiers, not server names, so a name entry never disabled anything.",
    );
  });

  it("should report Rovo CLI in MCP JSON parse errors", async () => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(join(testDir, ".rovo", "mcp.json"), "{ not json");

    await expect(
      RovoMcp.fromFile({ outputRoot: testDir, global: true, logger: createMockLogger() }),
    ).rejects.toThrow(/Failed to parse Rovo CLI MCP config/);
  });

  it("should report removing ineffective name entries instead of re-enabling them", async () => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      [
        "mcp:",
        "  mcpConfigPath: ~/.rovo/mcp.json",
        "  disabledMcpServers:",
        "    - on",
        "    - 'stdio:legacy:--serve'",
      ].join("\n"),
    );
    const logger = createMockLogger();
    const rulesyncMcp = makeRulesyncMcp({ mcpServers: { on: { command: "on" } } });

    const auxiliary = await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp,
      logger,
    });

    const content = auxiliary[0]!.getFileContent();
    // The identifier entry is Rovo CLI's own spelling and stays untouched;
    // the managed server's name entry never disabled anything, so it is
    // dropped as ineffective rather than reported as re-enabled.
    expect(content).toContain("stdio:legacy:--serve");
    expect(content).not.toContain("- on");
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'Rovo CLI MCP: removing "on" from mcp.disabledMcpServers — Rovo CLI matches those entries ' +
        "against its own server identifiers, not server names, so a name entry never disabled anything.",
    );
  });

  it("should write rovo and rovodev side by side without interfering", async () => {
    await ensureDir(join(testDir, ".rovodev"));
    await writeFileContent(
      join(testDir, ".rovodev", "config.yml"),
      "mcp:\n  mcpConfigPath: ~/.rovodev/mcp.json\n",
    );
    const rulesyncMcp = makeRulesyncMcp({
      mcpServers: {
        shared: { command: "shared" },
        off: { command: "off", disabled: true },
      },
    });
    const rovoLogger = createMockLogger();
    const rovodevLogger = createMockLogger();

    const rovo = await RovoMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      global: true,
      logger: rovoLogger,
    });
    const rovodev = await RovodevMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      global: true,
      logger: rovodevLogger,
    });
    const rovoAux = await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp,
      logger: rovoLogger,
    });
    const rovodevAux = await RovodevMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp,
      logger: rovodevLogger,
    });

    expect(rovo.getRelativeDirPath()).toBe(".rovo");
    expect(JSON.parse(rovo.getFileContent()).mcpServers).toEqual({ shared: { command: "shared" } });
    expect(rovoAux[0]!.getRelativeDirPath()).toBe(".rovo");
    expect(rovoAux[0]!.getFileContent()).not.toContain("off");
    expect(rovodev.getRelativeDirPath()).toBe(".rovodev");
    expect(JSON.parse(rovodev.getFileContent()).mcpServers).toEqual({
      shared: { command: "shared" },
      off: { command: "off" },
    });
    expect(rovodevAux[0]!.getRelativeDirPath()).toBe(".rovodev");
    expect(rovodevAux[0]!.getFileContent()).toContain("off");
    expect(rovoLogger.warn).toHaveBeenCalledTimes(1);
    expect(rovodevLogger.warn).not.toHaveBeenCalled();
  });

  const writeRovoFiles = async (mcpServers: Record<string, unknown>, disabled: string[]) => {
    await ensureDir(join(testDir, ".rovo"));
    await writeFileContent(join(testDir, ".rovo", "mcp.json"), JSON.stringify({ mcpServers }));
    await writeFileContent(
      join(testDir, ".rovo", "config.yml"),
      ["mcp:", "  mcpConfigPath: ~/.rovo/mcp.json", "  disabledMcpServers:", ...disabled].join(
        "\n",
      ),
    );
  };

  it.each([
    ["an unknown transport", { transport: "STDIO" }],
    ["the ws transport", { transport: "ws" }],
    ["the streamable-http transport", { transport: "streamable-http" }],
    ["an empty url", { url: "" }],
    ["a null url", { url: null }],
    ["an empty httpUrl", { httpUrl: "" }],
  ])("should keep a listed server with %s disabled on a round trip", async (_, extra) => {
    await writeRovoFiles({ srv: { command: "foo", ...extra } }, ["    - 'stdio:foo:'"]);
    const logger = createMockLogger();
    const params = { outputRoot: testDir, global: true, logger };
    const disabledServer = { srv: { command: "foo", disabled: true } };

    const rulesyncMcp = (await RovoMcp.fromFile(params)).toRulesyncMcp();
    expect(JSON.parse(rulesyncMcp.getFileContent()).mcpServers).toEqual(disabledServer);

    const generated = await RovoMcp.fromRulesyncMcp({ ...params, rulesyncMcp });
    const [config] = await RovoMcp.getAuxiliaryFiles({ ...params, rulesyncMcp });
    expect(JSON.parse(generated.getFileContent()).mcpServers).toEqual({ srv: { command: "foo" } });
    expect(config?.getFileContent()).toContain("stdio:foo:");
    expect(logger.warn).not.toHaveBeenCalled();

    await writeFileContent(join(testDir, ".rovo", "mcp.json"), generated.getFileContent());
    await writeFileContent(join(testDir, ".rovo", "config.yml"), config!.getFileContent());
    const again = (await RovoMcp.fromFile(params)).toRulesyncMcp();
    expect(JSON.parse(again.getFileContent()).mcpServers).toEqual(disabledServer);
  });

  it("should keep a local server disabled when a remote one shares its identifier", async () => {
    await writeRovoFiles(
      {
        local: { command: "a:b" },
        remote: { command: "a", args: ["b"], url: "https://example.com/mcp" },
      },
      ["    - 'stdio:a:b'"],
    );
    const params = { outputRoot: testDir, global: true };

    const rulesyncMcp = (await RovoMcp.fromFile(params)).toRulesyncMcp();
    const { mcpServers } = JSON.parse(rulesyncMcp.getFileContent());
    expect(mcpServers.local.disabled).toBe(true);
    expect(mcpServers.remote.disabled).toBe(true);

    const generated = await RovoMcp.fromRulesyncMcp({ ...params, rulesyncMcp });
    const [config] = await RovoMcp.getAuxiliaryFiles({ ...params, rulesyncMcp });
    expect(JSON.parse(generated.getFileContent()).mcpServers).toEqual({
      local: { command: "a:b" },
    });
    expect(config?.getFileContent()).toMatch(/- '?stdio:a:b'?\n/);
  });

  it.each([{ transport: "ws" }, { url: "" }, { httpUrl: "" }])(
    "should not disable a server whose bare identifier belongs to a listed server with %o",
    async (extra) => {
      await writeRovoFiles(
        { colon: { command: "a:b" }, split: { command: "a", args: ["b"], ...extra } },
        ["    - 'stdio:a:b'"],
      );
      const params = { outputRoot: testDir, global: true };

      const rulesyncMcp = (await RovoMcp.fromFile(params)).toRulesyncMcp();
      expect(JSON.parse(rulesyncMcp.getFileContent()).mcpServers).toEqual({
        colon: { command: "a:b" },
        split: { command: "a", args: ["b"], disabled: true },
      });

      const generated = await RovoMcp.fromRulesyncMcp({ ...params, rulesyncMcp });
      const [config] = await RovoMcp.getAuxiliaryFiles({ ...params, rulesyncMcp });
      expect(JSON.parse(generated.getFileContent()).mcpServers).toEqual({
        colon: { command: "a:b" },
        split: { command: "a", args: ["b"] },
      });
      expect(config?.getFileContent()).toMatch(/- '?stdio:a:b'?\n/);
    },
  );

  it("should keep the entry of an enabled server with an empty url on generate", async () => {
    await writeRovoFiles({}, ["    - 'stdio:foo:'"]);

    const [config] = await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp: makeRulesyncMcp({ mcpServers: { srv: { command: "foo", url: "" } } }),
    });
    expect(config?.getFileContent()).toContain("stdio:foo:");
  });

  it("should keep the disabledMcpServers items that are not strings", async () => {
    // Unquoted, `- stdio:npx:` is a YAML mapping rather than a string.
    await writeRovoFiles({ off: { command: "off" } }, ["    - 'stdio:off:'", "    - stdio:npx:"]);

    const logger = createMockLogger();
    const imported = await RovoMcp.fromFile({ outputRoot: testDir, global: true, logger });
    expect(JSON.parse(imported.toRulesyncMcp().getFileContent()).mcpServers.off.disabled).toBe(
      true,
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("not strings"));

    const [config] = await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp: makeRulesyncMcp({
        mcpServers: { off: { command: "off", disabled: true } },
      }),
      logger,
    });
    expect(config?.getFileContent()).toContain("stdio:off:");
    expect(config?.getFileContent()).toContain("stdio:npx: null");
  });

  it("should leave a disabledMcpServers value that is not a list untouched", async () => {
    await writeRovoFiles({}, ["    stdio:npx:x"]);

    const logger = createMockLogger();
    const [config] = await RovoMcp.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncMcp: makeRulesyncMcp({ mcpServers: { on: { command: "on" } } }),
      logger,
    });
    expect(config?.getFileContent()).toContain("disabledMcpServers: stdio:npx:x");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("as written"));
  });

  it("should build a RovoMcp for deletion", () => {
    const mcp = RovoMcp.forDeletion({
      outputRoot: testDir,
      relativeDirPath: ".rovo",
      relativeFilePath: "mcp.json",
      global: true,
    });

    expect(mcp).toBeInstanceOf(RovoMcp);
    expect(mcp.getRelativeDirPath()).toBe(".rovo");
  });
});
