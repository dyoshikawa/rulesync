import { join } from "node:path";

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
    expect(logger.warn).not.toHaveBeenCalled();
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
      "Rovo CLI MCP: removing on from mcp.disabledMcpServers — Rovo CLI matches those entries " +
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
