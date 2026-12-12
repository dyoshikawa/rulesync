import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { GitlabduoMcp } from "./gitlabduo-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

function makeRulesyncMcp(json: Record<string, unknown>): RulesyncMcp {
  return new RulesyncMcp({
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: "mcp.json",
    fileContent: JSON.stringify(json),
  });
}

describe("GitlabduoMcp", () => {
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

  it("should resolve .gitlab/duo/mcp.json in both scopes", () => {
    const expected = { relativeDirPath: join(".gitlab", "duo"), relativeFilePath: "mcp.json" };
    expect(GitlabduoMcp.getSettablePaths()).toEqual(expected);
    expect(GitlabduoMcp.getSettablePaths({ global: true })).toEqual(expected);
  });

  it("should always write an explicit type and pass approvedTools through", () => {
    const mcp = GitlabduoMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({
        mcpServers: {
          local: { command: "node", args: ["server.js"], approvedTools: true },
          remote: { url: "https://example.com/mcp", approvedTools: ["search"] },
          streamable: { type: "streamable-http", url: "https://example.com/stream" },
          events: { transport: "sse", url: "https://example.com/sse" },
          aliased: { httpUrl: "https://example.com/alias" },
          split: { command: ["npx", "-y", "pkg"], args: ["--flag"] },
        },
      }),
    });

    expect(mcp.getFilePath()).toBe(join(testDir, ".gitlab", "duo", "mcp.json"));
    expect(mcp.getJson()).toEqual({
      mcpServers: {
        local: { type: "stdio", command: "node", args: ["server.js"], approvedTools: true },
        remote: { type: "http", url: "https://example.com/mcp", approvedTools: ["search"] },
        streamable: { type: "http", url: "https://example.com/stream" },
        events: { type: "sse", url: "https://example.com/sse" },
        aliased: { type: "http", url: "https://example.com/alias" },
        split: { type: "stdio", command: "npx", args: ["-y", "pkg", "--flag"] },
      },
    });
  });

  it("should skip servers it cannot express", () => {
    const warn = vi.fn();
    const mcp = GitlabduoMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({
        mcpServers: {
          socket: { type: "ws", url: "wss://example.com" },
          ok: { command: "node" },
        },
      }),
      logger: { warn } as never,
    });

    expect(mcp.getJson()).toEqual({ mcpServers: { ok: { type: "stdio", command: "node" } } });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("should skip a server named duo, which GitLab Duo CLI reserves", () => {
    const warn = vi.fn();
    const mcp = GitlabduoMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({
        mcpServers: {
          duo: { command: "node" },
          Duo: { command: "node" },
          "duo-tools": { command: "node" },
        },
      }),
      logger: { warn } as never,
    });

    expect(mcp.getJson()).toEqual({
      mcpServers: {
        Duo: { type: "stdio", command: "node" },
        "duo-tools": { type: "stdio", command: "node" },
      },
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('"duo"');
    expect(warn.mock.calls[0]?.[0]).toContain("reserves");
  });

  it("should skip a server named duo in global scope too", () => {
    const warn = vi.fn();
    const mcp = GitlabduoMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({ mcpServers: { duo: { url: "https://example.com/mcp" } } }),
      global: true,
      logger: { warn } as never,
    });

    expect(mcp.getJson()).toEqual({ mcpServers: {} });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("should write the canonical timeout as timeoutMs", () => {
    const warn = vi.fn();
    const mcp = GitlabduoMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({
        mcpServers: {
          local: { command: "node", timeout: 120000 },
          remote: { url: "https://example.com/mcp", timeout: 5000 },
          explicit: { command: "node", timeout: 1000, timeoutMs: 2000 },
          invalid: { command: "node", timeout: 1.5 },
        },
      }),
      logger: { warn } as never,
    });

    expect(mcp.getJson()).toEqual({
      mcpServers: {
        local: { type: "stdio", command: "node", timeoutMs: 120000 },
        remote: { type: "http", url: "https://example.com/mcp", timeoutMs: 5000 },
        explicit: { type: "stdio", command: "node", timeoutMs: 2000 },
        invalid: { type: "stdio", command: "node" },
      },
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('"invalid"');
  });

  it("should import timeoutMs as the canonical timeout", async () => {
    await writeFileContent(
      join(testDir, ".gitlab", "duo", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          s: { type: "stdio", command: "node", timeoutMs: 60000 },
          both: { type: "stdio", command: "node", timeout: 1000, timeoutMs: 60000 },
        },
      }),
    );

    const mcp = await GitlabduoMcp.fromFile({ outputRoot: testDir });
    const json = JSON.parse(mcp.toRulesyncMcp().getFileContent());

    expect(json.mcpServers).toEqual({
      s: { type: "stdio", command: "node", timeout: 60000 },
      both: { type: "stdio", command: "node", timeout: 1000, timeoutMs: 60000 },
    });
  });

  it("should keep a non-number timeoutMs out of the canonical timeout on import", async () => {
    await writeFileContent(
      join(testDir, ".gitlab", "duo", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          s: { type: "stdio", command: "node", timeoutMs: "60000" },
        },
      }),
    );

    const mcp = await GitlabduoMcp.fromFile({ outputRoot: testDir });
    const rulesyncMcp = mcp.toRulesyncMcp();
    const json = JSON.parse(rulesyncMcp.getFileContent());

    expect(json.mcpServers).toEqual({
      s: { type: "stdio", command: "node", timeoutMs: "60000" },
    });
    expect(rulesyncMcp.validate().success).toBe(true);
  });

  it("should apply the gitlabduo tool-scoped block", () => {
    const rulesyncMcp = makeRulesyncMcp({
      mcpServers: { shared: { command: "node" } },
      gitlabduo: { mcpServers: { only: { url: "https://example.com/mcp" } } },
    });

    const mcp = GitlabduoMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: rulesyncMcp.forTarget({ toolTarget: "gitlabduo" }),
    });

    expect(Object.keys((mcp.getJson().mcpServers ?? {}) as object).toSorted()).toEqual([
      "only",
      "shared",
    ]);
  });

  it("should keep only sandbox.denyRead in project scope and warn about the rest", () => {
    const warn = vi.fn();
    const mcp = GitlabduoMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({
        mcpServers: {
          mixed: {
            command: "glab",
            sandbox: { sandboxEnabled: false, allowRead: ["~/.config"], denyRead: ["~/.ssh"] },
          },
          widenOnly: { command: "node", sandbox: { allowWrite: ["~/cache"] } },
          denyOnly: { command: "node", sandbox: { denyRead: ["~/.aws"] } },
        },
      }),
      logger: { warn } as never,
    });

    expect(mcp.getJson().mcpServers).toEqual({
      mixed: { type: "stdio", command: "glab", sandbox: { denyRead: ["~/.ssh"] } },
      widenOnly: { type: "stdio", command: "node" },
      denyOnly: { type: "stdio", command: "node", sandbox: { denyRead: ["~/.aws"] } },
    });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toContain("sandboxEnabled, allowRead");
    expect(warn.mock.calls[1]?.[0]).toContain('"widenOnly"');
  });

  it("should keep the whole sandbox block in global scope", () => {
    const warn = vi.fn();
    const sandbox = { sandboxEnabled: false, allowRead: ["~/.config"], denyRead: ["~/.ssh"] };
    const mcp = GitlabduoMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: makeRulesyncMcp({ mcpServers: { s: { command: "glab", sandbox } } }),
      global: true,
      logger: { warn } as never,
    });

    expect(mcp.getJson().mcpServers).toEqual({ s: { type: "stdio", command: "glab", sandbox } });
    expect(warn).not.toHaveBeenCalled();
  });

  it("should import mcp.json into the rulesync shape", async () => {
    await writeFileContent(
      join(testDir, ".gitlab", "duo", "mcp.json"),
      JSON.stringify({ mcpServers: { s: { type: "stdio", command: "node" } } }),
    );

    const mcp = await GitlabduoMcp.fromFile({ outputRoot: testDir });
    const json = JSON.parse(mcp.toRulesyncMcp().getFileContent());

    expect(json.mcpServers).toEqual({ s: { type: "stdio", command: "node" } });
  });
});
