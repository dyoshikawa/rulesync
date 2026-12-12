import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { AiderdeskMcp } from "./aiderdesk-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("AiderdeskMcp", () => {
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

  const makeRulesyncMcp = (mcpServers: Record<string, unknown>) =>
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

  it("should use .aider-desk/mcp-servers.json in both scopes", () => {
    const expected = { relativeDirPath: ".aider-desk", relativeFilePath: "mcp-servers.json" };
    expect(AiderdeskMcp.getSettablePaths()).toEqual(expected);
    expect(AiderdeskMcp.getSettablePaths({ global: true })).toEqual(expected);
  });

  it("should convert stdio and remote servers to AiderDesk's shape", async () => {
    const { logger, warn } = makeLogger();
    const mcp = await AiderdeskMcp.fromRulesyncMcp({
      outputRoot: testDir,
      logger,
      rulesyncMcp: makeRulesyncMcp({
        local: {
          type: "stdio",
          command: ["npx", "-y"],
          args: ["@playwright/mcp"],
          env: { DEBUG: "1" },
          scope: "task",
        },
        remote: {
          type: "http",
          url: "https://example.com/mcp",
          headers: { "x-api-key": "secret" },
          timeout: 5000,
        },
        legacy: { httpUrl: "https://example.com/legacy" },
      }),
    });

    expect(mcp.getRelativeDirPath()).toBe(".aider-desk");
    expect(mcp.getRelativeFilePath()).toBe("mcp-servers.json");
    expect(mcp.getJson()).toEqual({
      mcpServers: {
        local: {
          command: "npx",
          args: ["-y", "@playwright/mcp"],
          env: { DEBUG: "1" },
          scope: "task",
        },
        remote: { url: "https://example.com/mcp", headers: { "x-api-key": "secret" } },
        legacy: { url: "https://example.com/legacy" },
      },
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('"remote" sets timeout');
  });

  it("should skip disabled servers and servers with neither a command nor a url", async () => {
    const { logger, warn } = makeLogger();
    const mcp = await AiderdeskMcp.fromRulesyncMcp({
      outputRoot: testDir,
      logger,
      rulesyncMcp: makeRulesyncMcp({
        off: { command: "node", disabled: true },
        empty: { args: ["x"] },
        on: { command: "node" },
      }),
    });

    expect(mcp.getJson()).toEqual({ mcpServers: { on: { command: "node" } } });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("should warn when a server sets both a command and a url", async () => {
    const { logger, warn } = makeLogger();
    const mcp = await AiderdeskMcp.fromRulesyncMcp({
      outputRoot: testDir,
      logger,
      rulesyncMcp: makeRulesyncMcp({
        both: { command: "node", url: "https://example.com/mcp", headers: { a: "b" } },
      }),
    });

    expect(mcp.getJson()).toEqual({ mcpServers: { both: { command: "node" } } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("both a command and a url");
  });

  it("should keep other top-level keys of an existing file", async () => {
    await writeFileContent(
      join(testDir, ".aider-desk", "mcp-servers.json"),
      JSON.stringify({ other: true, mcpServers: { old: { command: "old" } } }),
    );

    const mcp = await AiderdeskMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({ on: { command: "node" } }),
    });

    expect(mcp.getJson()).toEqual({ other: true, mcpServers: { on: { command: "node" } } });
  });

  it("should import the servers of an existing file", async () => {
    await writeFileContent(
      join(testDir, ".aider-desk", "mcp-servers.json"),
      JSON.stringify({
        mcpServers: { local: { command: "npx", args: ["-y", "x"] }, remote: { url: "https://e" } },
      }),
    );

    const mcp = await AiderdeskMcp.fromFile({ outputRoot: testDir });
    const json = JSON.parse(mcp.toRulesyncMcp().getFileContent());

    expect(json.mcpServers).toEqual({
      local: { command: "npx", args: ["-y", "x"] },
      remote: { url: "https://e" },
    });
  });

  it("should return an empty server map when the file is missing", async () => {
    const mcp = await AiderdeskMcp.fromFile({ outputRoot: testDir });
    expect(mcp.getJson()).toEqual({ mcpServers: {} });
  });

  it("should delete only the project file", () => {
    const params = {
      outputRoot: testDir,
      relativeDirPath: ".aider-desk",
      relativeFilePath: "mcp-servers.json",
    };
    expect(AiderdeskMcp.forDeletion(params).isDeletable()).toBe(true);
    expect(AiderdeskMcp.forDeletion({ ...params, global: true }).isDeletable()).toBe(false);
  });
});
