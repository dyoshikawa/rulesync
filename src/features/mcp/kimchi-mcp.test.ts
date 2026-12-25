import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { KimchiMcp } from "./kimchi-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

const GLOBAL_DIR = join(".config", "kimchi", "harness");

describe("KimchiMcp", () => {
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

  const generate = async (
    mcpServers: Record<string, unknown>,
    { global = false }: { global?: boolean } = {},
  ) => {
    const logger = createMockLogger();
    const mcp = await KimchiMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers }),
      }),
      global,
      logger,
    });
    return { mcp, warnings: logger.warn.mock.calls.map(([message]) => String(message)) };
  };

  it("should use .kimchi/mcp.json and the harness mcp.json", () => {
    expect(KimchiMcp.getSettablePaths()).toEqual({
      relativeDirPath: ".kimchi",
      relativeFilePath: "mcp.json",
    });
    expect(KimchiMcp.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: GLOBAL_DIR,
      relativeFilePath: "mcp.json",
    });
  });

  it("should write servers in Kimchi's shape, with disabled and never enabled", async () => {
    const { mcp } = await generate({
      local: {
        type: "stdio",
        command: "npx",
        args: ["-y", "server"],
        env: { TOKEN: "${TOKEN}" },
        timeout: 5000,
        enabledTools: ["search"],
        disabledTools: ["delete"],
      },
      remote: {
        type: "http",
        url: "https://example.com/mcp",
        headers: { A: "b" },
        disabled: true,
      },
      sse: { type: "sse", url: "https://example.com/sse" },
    });

    expect(JSON.parse(mcp.getFileContent())).toEqual({
      mcpServers: {
        local: {
          command: "npx",
          args: ["-y", "server"],
          env: { TOKEN: "${TOKEN}" },
          requestTimeoutMs: 5000,
          includeTools: ["search"],
          excludeTools: ["delete"],
        },
        remote: { url: "https://example.com/mcp", headers: { A: "b" }, disabled: true },
        sse: { url: "https://example.com/sse" },
      },
    });
    expect(mcp.getFileContent()).not.toContain('"enabled"');
  });

  it("should join oauth.scopes into the scope Kimchi reads", async () => {
    const { mcp } = await generate({
      a: { url: "https://a.example", oauth: { clientId: "id", scopes: ["read", "write"] } },
      b: { url: "https://b.example", oauth: { scope: "mine", scopes: ["read"] } },
    });
    const { mcpServers } = JSON.parse(mcp.getFileContent());
    expect(mcpServers.a.oauth).toEqual({ clientId: "id", scope: "read write" });
    expect(mcpServers.b.oauth).toEqual({ scope: "mine" });
  });

  it("should name an env or headers value Kimchi would run, without showing it", async () => {
    const { warnings } = await generate({
      a: { command: "x", env: { TOKEN: "!print-secret", ESCAPED: "!!literal" } },
      b: { url: "https://b.example", headers: { Authorization: "!print-token" } },
    });
    const text = warnings.join("\n");
    expect(text).toContain("env.TOKEN");
    expect(text).toContain("headers.Authorization");
    expect(text).not.toContain("ESCAPED");
    expect(text).not.toContain("print-secret");
  });

  it("should write an override entry for a server another file defines", async () => {
    const { mcp } = await generate({ shared: { disabled: true } });
    expect(JSON.parse(mcp.getFileContent())).toEqual({
      mcpServers: { shared: { disabled: true } },
    });

    const imported = JSON.parse(mcp.toRulesyncMcp().getFileContent());
    expect(imported.mcpServers).toEqual({});
    expect(imported.kimchi).toEqual({ mcpServers: { shared: { disabled: true } } });
  });

  it("should skip servers Kimchi cannot run", async () => {
    const { mcp, warnings } = await generate({
      socket: { type: "ws", url: "wss://example.com" },
      empty: { type: "stdio" },
      nothing: {},
      noTools: { command: "x", enabledTools: [] },
    });
    expect(JSON.parse(mcp.getFileContent())).toEqual({});
    for (const name of ["socket", "empty", "nothing", "noTools"]) {
      expect(warnings.join("\n")).toContain(name);
    }
  });

  it("should keep the other keys and comments of an existing file", async () => {
    await writeFileContent(
      join(testDir, ".kimchi", "mcp.json"),
      '{\n  // team limit\n  "settings": { "toolPrefix": "none" },\n  "mcpServers": { "old": { "command": "old" } },\n}\n',
    );
    const { mcp } = await generate({ fresh: { command: "fresh" } });
    expect(mcp.getFileContent()).toContain("// team limit");
    expect(mcp.getFileContent()).toContain('"toolPrefix": "none"');
    expect(mcp.getFileContent()).toContain('"fresh"');
    expect(mcp.getFileContent()).not.toContain('"old"');
  });

  it("should refuse a file that does not parse", async () => {
    await writeFileContent(join(testDir, ".kimchi", "mcp.json"), "{ not json");
    await expect(generate({ fresh: { command: "fresh" } })).rejects.toThrow();
  });

  it("should name the servers it removes from the user file", async () => {
    await writeFileContent(
      join(testDir, GLOBAL_DIR, "mcp.json"),
      JSON.stringify({ mcpServers: { studio: { command: "studio" } } }),
    );
    const { warnings } = await generate({ fresh: { command: "fresh" } }, { global: true });
    expect(warnings.join("\n")).toContain("studio");
  });

  it("should import servers and the older mcp-servers spelling", async () => {
    await writeFileContent(
      join(testDir, ".kimchi", "mcp.json"),
      JSON.stringify({
        "mcp-servers": {
          a: {
            command: "a",
            enabled: false,
            requestTimeoutMs: 1000,
            includeTools: ["x"],
            excludeTools: ["y"],
          },
        },
      }),
    );
    const mcp = await KimchiMcp.fromFile({ outputRoot: testDir });
    expect(JSON.parse(mcp.toRulesyncMcp().getFileContent()).mcpServers).toEqual({
      a: { command: "a", timeout: 1000, enabledTools: ["x"], disabledTools: ["y"] },
    });
  });

  it("should take only its servers out of the project file on removal", () => {
    const file = KimchiMcp.forDeletion({
      outputRoot: testDir,
      relativeDirPath: ".kimchi",
      relativeFilePath: "mcp.json",
    });
    expect(file.isDeletable()).toBe(true);
    const servers = { mcpServers: { a: { command: "a" } } };
    const kept = file.composeContentAfterRemoval({
      existingContent: JSON.stringify({ settings: { toolPrefix: "none" }, ...servers }),
    });
    expect(kept.action).toBe("rewrite");
    expect(JSON.parse((kept as { content: string }).content)).toEqual({
      settings: { toolPrefix: "none" },
    });
    expect(file.composeContentAfterRemoval({ existingContent: JSON.stringify(servers) })).toEqual({
      action: "delete",
    });
    expect(file.composeContentAfterRemoval({ existingContent: "{ not json" })).toEqual({
      action: "keep",
    });
  });

  it("should never delete the user file", () => {
    const file = KimchiMcp.forDeletion({
      outputRoot: testDir,
      relativeDirPath: GLOBAL_DIR,
      relativeFilePath: "mcp.json",
      global: true,
    });
    expect(file.isDeletable()).toBe(false);
  });
});
