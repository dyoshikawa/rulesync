import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { readFileContent, writeFileContent } from "../../utils/file.js";
import { FreehandMcp } from "./freehand-mcp.js";
import { McpProcessor } from "./mcp-processor.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("FreehandMcp", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  const originalFreehandHome = process.env.FREEHAND_HOME;
  const originalHomeDir = process.env.HOME_DIR;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
    if (originalFreehandHome === undefined) delete process.env.FREEHAND_HOME;
    else process.env.FREEHAND_HOME = originalFreehandHome;
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
  });

  const makeRulesyncMcp = (mcpServers: Record<string, unknown>) =>
    new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({ mcpServers }),
    });

  it("should use ~/.freehand/config.json, or config.json under FREEHAND_HOME", () => {
    expect(FreehandMcp.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ".freehand",
      relativeFilePath: "config.json",
    });

    process.env.FREEHAND_HOME = join(testDir, "custom-freehand");
    expect(FreehandMcp.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ".",
      relativeFilePath: "config.json",
    });
  });

  it("should be a global-only MCP target", () => {
    expect(McpProcessor.getToolTargets({ global: true })).toContain("freehand");
    expect(McpProcessor.getToolTargets()).not.toContain("freehand");
  });

  it("should write stdio and HTTP servers under mcp_servers, keeping other settings", async () => {
    const configPath = join(testDir, ".freehand", "config.json");
    await writeFileContent(
      configPath,
      JSON.stringify({
        model: "claude-opus-5-5",
        projects: { "/work/repo": "trusted" },
        mcp_servers: { old: { command: "old-server" } },
      }),
    );

    const mcp = await FreehandMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({
        files: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem"],
          env: { TOKEN: "${MY_TOKEN}" },
        },
        docs: {
          type: "http",
          url: "https://example.com/mcp",
          headers: { Authorization: "Bearer ${DOCS_TOKEN}" },
        },
      }),
      global: true,
    });

    expect(mcp.isDeletable()).toBe(false);
    expect(JSON.parse(mcp.getFileContent())).toEqual({
      model: "claude-opus-5-5",
      projects: { "/work/repo": "trusted" },
      mcp_servers: {
        files: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem"],
          env: { TOKEN: "${MY_TOKEN}" },
        },
        docs: {
          url: "https://example.com/mcp",
          headers: { Authorization: "Bearer ${DOCS_TOKEN}" },
        },
      },
    });
    // The file on disk is untouched until the processor writes.
    expect(JSON.parse(await readFileContent(configPath)).mcp_servers).toEqual({
      old: { command: "old-server" },
    });
  });

  it("should skip servers Freehand cannot run, with a warning", async () => {
    const logger = createMockLogger();
    const mcp = await FreehandMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({
        events: { type: "sse", url: "https://example.com/sse" },
        off: { command: "off-server", disabled: true },
        kept: { command: "kept-server" },
      }),
      global: true,
      logger,
    });

    expect(JSON.parse(mcp.getFileContent())).toEqual({
      mcp_servers: { kept: { command: "kept-server" } },
    });
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn.mock.calls[0]?.[0]).toContain("events");
    expect(logger.warn.mock.calls[1]?.[0]).toContain("off");
  });

  it("should warn about ${...} placeholders Freehand does not expand", async () => {
    const logger = createMockLogger();
    await FreehandMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({
        local: {
          command: "${TOOLS}/server",
          args: ["--root", "${WORKSPACE}"],
          cwd: "${WORKSPACE}",
          env: { TOKEN: "${MY_TOKEN}" },
        },
        remote: { type: "http", url: "https://${HOST}/mcp" },
        plain: { command: "plain-server", env: { TOKEN: "${MY_TOKEN}" } },
      }),
      global: true,
      logger,
    });

    const warnings = logger.warn.mock.calls.map((call) => String(call[0]));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('"local"');
    expect(warnings[0]).toContain("command, args, cwd");
    expect(warnings[1]).toContain('"remote"');
    expect(warnings[1]).toContain("in url");
  });

  it("should warn when generate replaces mcp_servers that differ from the generated ones", async () => {
    await writeFileContent(
      join(testDir, ".freehand", "config.json"),
      JSON.stringify({ mcp_servers: { added: { command: "added-by-hand" } } }),
    );
    const logger = createMockLogger();
    await FreehandMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({ kept: { command: "kept-server" } }),
      global: true,
      logger,
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain('Replacing "mcp_servers"');

    const quietLogger = createMockLogger();
    await writeFileContent(
      join(testDir, ".freehand", "config.json"),
      JSON.stringify({ mcp_servers: { kept: { command: "kept-server" } } }),
    );
    await FreehandMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({ kept: { command: "kept-server" } }),
      global: true,
      logger: quietLogger,
    });
    expect(quietLogger.warn).not.toHaveBeenCalled();
  });

  it("should retract mcp_servers when no server is left", async () => {
    await writeFileContent(
      join(testDir, ".freehand", "config.json"),
      JSON.stringify({ model: "gpt-6.1-sol", mcp_servers: { old: { command: "old" } } }),
    );

    const mcp = await FreehandMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({}),
      global: true,
    });

    expect(JSON.parse(mcp.getFileContent())).toEqual({ model: "gpt-6.1-sol" });
  });

  it("should refuse to overwrite a config.json that is not valid JSON", async () => {
    await writeFileContent(join(testDir, ".freehand", "config.json"), "{ not json");

    await expect(
      FreehandMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp({ kept: { command: "kept-server" } }),
        global: true,
      }),
    ).rejects.toThrow();
  });

  it("should read mcp_servers back into canonical servers", async () => {
    await writeFileContent(
      join(testDir, ".freehand", "config.json"),
      JSON.stringify({
        theme: "dark",
        mcp_servers: {
          files: { command: "npx", args: ["-y", "files"], env: { A: "b" }, persistent: true },
          docs: { url: "https://example.com/mcp", headers: { X: "y" } },
          broken: { args: ["no-command"] },
        },
      }),
    );

    const mcp = await FreehandMcp.fromFile({ outputRoot: testDir, global: true });

    expect(mcp.toRulesyncMcp().getMcpServers()).toEqual({
      files: { type: "stdio", command: "npx", args: ["-y", "files"], env: { A: "b" } },
      docs: { type: "http", url: "https://example.com/mcp", headers: { X: "y" } },
    });
  });

  it("should import from FREEHAND_HOME into the rulesync home", async () => {
    const freehandHome = join(testDir, "custom-freehand");
    process.env.FREEHAND_HOME = freehandHome;
    process.env.HOME_DIR = testDir;
    await writeFileContent(
      join(freehandHome, "config.json"),
      JSON.stringify({ mcp_servers: { files: { command: "npx" } } }),
    );

    const mcp = await FreehandMcp.fromFile({ outputRoot: freehandHome, global: true });
    const rulesyncMcp = mcp.toRulesyncMcp();

    expect(rulesyncMcp.getOutputRoot()).toBe(testDir);
    expect(rulesyncMcp.getMcpServers()).toHaveProperty("files");
  });
});
