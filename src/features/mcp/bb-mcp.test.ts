import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { BbMcp } from "./bb-mcp.js";
import { ClaudecodeMcp } from "./claudecode-mcp.js";
import { CodebuddyMcp } from "./codebuddy-mcp.js";
import { McpProcessor } from "./mcp-processor.js";
import { QoderMcp } from "./qoder-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("BbMcp", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  const servers = {
    fs: { type: "stdio", command: "npx", args: ["-y", "fs-server"], env: { A: "${A:-1}" } },
    remote: { type: "http", url: "https://example.com/mcp" },
  };

  const makeRulesyncMcp = (mcpServers: Record<string, unknown> = servers) =>
    new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({ mcpServers }),
    });

  const makeLogger = () => {
    const warn = vi.fn();
    return { logger: { warn } as unknown as Logger, warn };
  };

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  it("should use the project-root .mcp.json", () => {
    expect(BbMcp.getSettablePaths()).toEqual({
      relativeDirPath: ".",
      relativeFilePath: ".mcp.json",
    });
  });

  it("should be registered for project scope only", () => {
    expect(McpProcessor.getToolTargets()).toContain("bb");
    expect(McpProcessor.getToolTargets({ global: true })).not.toContain("bb");
  });

  it("should write the .mcp.json byte-identical to the claudecode target", async () => {
    await writeFileContent(join(testDir, ".mcp.json"), JSON.stringify({ other: true }));

    const bb = await BbMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp(),
    });
    const claudecode = await ClaudecodeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp(),
    });

    expect(bb.getFileContent()).toBe(claudecode.getFileContent());
    expect(JSON.parse(bb.getFileContent())).toEqual({ other: true, mcpServers: servers });
    expect(bb.isDeletable()).toBe(true);
  });

  it("should refuse to rewrite an unparseable or non-object .mcp.json", async () => {
    await writeFileContent(join(testDir, ".mcp.json"), "{ not json");
    await expect(
      BbMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp: makeRulesyncMcp() }),
    ).rejects.toThrow(/Failed to parse bb MCP config/);

    await writeFileContent(join(testDir, ".mcp.json"), "[]");
    await expect(
      BbMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp: makeRulesyncMcp() }),
    ).rejects.toThrow(/expected a JSON object at the root/);
  });

  it("should warn about, but still write, a server named bb-bridge", async () => {
    const { logger, warn } = makeLogger();
    const mcp = await BbMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({ "bb-bridge": { command: "node" } }),
      logger,
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('"bb-bridge"');
    expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
      "bb-bridge": { command: "node" },
    });
  });

  it("should not warn when no server is named bb-bridge", async () => {
    const { logger, warn } = makeLogger();
    await BbMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp: makeRulesyncMcp(), logger });

    expect(warn).not.toHaveBeenCalled();
  });

  it("should warn about, but still write, servers bb's schema skips", async () => {
    const skipped = {
      streamable: { type: "streamable-http", url: "https://example.com/mcp" },
      bareUrl: { url: "https://example.com/mcp" },
      ws: { type: "ws", url: "wss://example.com/mcp" },
      emptyArrayCommand: { command: [] },
      numericEnv: { command: "node", env: { PORT: 3000 } },
      numericHeader: { type: "http", url: "https://example.com/mcp", headers: { X: 1 } },
    };
    const { logger, warn } = makeLogger();
    const mcp = await BbMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({ ...servers, ...skipped }),
      logger,
    });

    const messages = warn.mock.calls.map((call) => String(call[0]));
    expect(messages).toHaveLength(Object.keys(skipped).length);
    for (const name of Object.keys(skipped)) {
      expect(messages.some((m) => m.includes(`"${name}"`) && m.includes("skipped by bb"))).toBe(
        true,
      );
    }
    expect(Object.keys(JSON.parse(mcp.getFileContent()).mcpServers)).toEqual([
      ...Object.keys(servers),
      ...Object.keys(skipped),
    ]);
  });

  it("should split an array command into command and args without a warning", async () => {
    const { logger, warn } = makeLogger();
    const mcp = await BbMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({
        arrayCommand: { command: ["npx", "-y", "server"], args: ["--port", "1"] },
      }),
      logger,
    });

    expect(warn).not.toHaveBeenCalled();
    expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
      arrayCommand: { command: "npx", args: ["-y", "server", "--port", "1"] },
    });
  });

  it("should warn that bb ignores disabled: true", async () => {
    const { logger, warn } = makeLogger();
    const mcp = await BbMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({ off: { command: "node", disabled: true } }),
      logger,
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("`disabled: true`");
    expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
      off: { command: "node", disabled: true },
    });
  });

  it("should import servers back into the canonical shape", async () => {
    await writeFileContent(
      join(testDir, ".mcp.json"),
      JSON.stringify({ other: true, mcpServers: servers }),
    );

    const mcp = await BbMcp.fromFile({ outputRoot: testDir });

    expect(mcp.toRulesyncMcp().getMcpServers()).toEqual(servers);
  });

  it("should import the shared .mcp.json exactly as the codebuddy and qoder targets do", async () => {
    await writeFileContent(
      join(testDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { ...servers, broken: "not-a-server" } }).replace(
        '"broken"',
        '"__proto__":{"command":"evil"},"broken"',
      ),
    );

    const imported = await Promise.all(
      [BbMcp, CodebuddyMcp, QoderMcp].map(async (tool) =>
        (await tool.fromFile({ outputRoot: testDir })).toRulesyncMcp().getMcpServers(),
      ),
    );

    expect(imported).toEqual([servers, servers, servers]);
  });

  it("should start from an empty server map when .mcp.json is missing", async () => {
    const mcp = await BbMcp.fromFile({ outputRoot: testDir });

    expect(mcp.getJson()).toEqual({ mcpServers: {} });
  });
});
