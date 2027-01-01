import { join } from "node:path";

import { load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { DshMcp } from "./dsh-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

const PATCH_PATH = [".dsh", "cordis.patch.yml"] as const;

// Upstream `apps/cli/config/examples/mcp-memory/mcp-reference-memory.cordis.yml`
// plus a non-MCP insert row and an id-targeted patch.
const USER_PATCH = [
  "# Machine-local preferences",
  "- insert:",
  "    - id: my-plugin",
  "      name: '@example/other-plugin'",
  "      config:",
  "        root: !!js process.cwd()",
  "    - id: memory-mcp-reference",
  "      name: '@deepseek-ai/dsh-mcp-client'",
  "      config:",
  "        serverName: reference_memory",
  "        transport: stdio",
  "        command: mcp-server-memory",
  "        cwd: !!js process.cwd()",
  "        env:",
  "          MEMORY_FILE_PATH: !!js process.env.MEMORY_FILE_PATH?.trim() || 'memory.jsonl'",
  "          PLAIN: value",
  "        toolCallTimeoutMs: 90000",
  "        reconnect:",
  "          enabled: false",
  "- id: web-settings",
  "  config:",
  "    port: 3080",
].join("\n");

const createRulesyncMcp = (testDir: string, mcpServers: Record<string, unknown>) =>
  new RulesyncMcp({
    outputRoot: testDir,
    relativeDirPath: ".rulesync",
    relativeFilePath: "mcp.json",
    fileContent: JSON.stringify({ mcpServers }),
  });

describe("DshMcp", () => {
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

  it("targets the home-level cordis.patch.yml", () => {
    expect(DshMcp.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ".dsh",
      relativeFilePath: "cordis.patch.yml",
    });
  });

  it("targets the root of DSH_HOME when that is set, creating no file for no server", async () => {
    vi.stubEnv("DSH_HOME", join(testDir, "harness"));
    try {
      const mcp = await DshMcp.fromRulesyncMcp({
        outputRoot: join(testDir, "harness"),
        rulesyncMcp: createRulesyncMcp(testDir, {}),
        global: true,
      });
      expect(mcp.getRelativePathFromCwd()).toBe("cordis.patch.yml");
      expect(mcp.shouldSkipCreationWhenPayloadEmpty()).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the row of the hooks feature when it replaces or removes its own", async () => {
    const hooksRow = "    - id: rulesync-hooks\n      name: ./plugins/rulesync-hooks.mjs\n";
    await writeFileContent(
      join(testDir, ...PATCH_PATH),
      `- insert:\n${hooksRow}    - id: mcp-old\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: old\n`,
    );
    const dshMcp = await DshMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: createRulesyncMcp(testDir, {}),
      global: true,
    });
    expect(dshMcp.getFileContent()).toBe(`- insert:\n${hooksRow}`);
  });

  it("is global-only", async () => {
    const rulesyncMcp = createRulesyncMcp(testDir, {});
    await expect(DshMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp })).rejects.toThrow(
      /global-only/,
    );
    await expect(DshMcp.fromFile({ outputRoot: testDir })).rejects.toThrow(/global-only/);
  });

  it("writes stdio and streamable-http rows into a new file", async () => {
    const rulesyncMcp = createRulesyncMcp(testDir, {
      github: {
        type: "stdio",
        command: ["npx", "-y"],
        args: ["@modelcontextprotocol/server-github"],
        env: { GITHUB_TOKEN: "token" },
        cwd: "/work",
        disabled: true,
        failOnStartupError: true,
      },
      web: {
        type: "streamable-http",
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer x" },
      },
    });

    const dshMcp = await DshMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, global: true });

    expect(dshMcp.getRelativeDirPath()).toBe(".dsh");
    expect(dshMcp.getFileContent()).toBe(
      [
        "- insert:",
        "    - id: mcp-github",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      disabled: true",
        "      config:",
        "        serverName: github",
        "        transport: stdio",
        "        command: npx",
        "        args:",
        "          - -y",
        "          - '@modelcontextprotocol/server-github'",
        "        env:",
        "          GITHUB_TOKEN: token",
        "        cwd: /work",
        "        failOnStartupError: true",
        "    - id: mcp-web",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config:",
        "        serverName: web",
        "        transport: streamable-http",
        "        url: https://example.com/mcp",
        "        headers:",
        "          Authorization: Bearer x",
        "",
      ].join("\n"),
    );
  });

  it("replaces MCP rows in place and preserves every other patch entry and !!js tag", async () => {
    await writeFileContent(join(testDir, ...PATCH_PATH), USER_PATCH);
    const rulesyncMcp = createRulesyncMcp(testDir, {
      reference_memory: { command: "mcp-server-memory", args: ["--new"] },
      extra: { url: "https://example.com/mcp" },
    });

    const dshMcp = await DshMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, global: true });

    expect(dshMcp.getFileContent()).toBe(
      [
        "- insert:",
        "    - id: my-plugin",
        "      name: '@example/other-plugin'",
        "      config:",
        "        root: !!js process.cwd()",
        // The existing id is kept, so patches targeting it still apply.
        "    - id: memory-mcp-reference",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config:",
        "        serverName: reference_memory",
        "        transport: stdio",
        "        command: mcp-server-memory",
        "        args:",
        "          - --new",
        "    - id: mcp-extra",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config:",
        "        serverName: extra",
        "        transport: streamable-http",
        "        url: https://example.com/mcp",
        "- id: web-settings",
        "  config:",
        "    port: 3080",
        "",
      ].join("\n"),
    );
  });

  it("removes stale MCP rows and drops an insert entry they leave empty", async () => {
    await writeFileContent(
      join(testDir, ...PATCH_PATH),
      [
        "- insert:",
        "    - id: mcp-old",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config: { serverName: old, transport: stdio, command: old }",
        "- id: web-settings",
        "  disabled: true",
      ].join("\n"),
    );
    const rulesyncMcp = createRulesyncMcp(testDir, {});

    const dshMcp = await DshMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, global: true });

    expect(dshMcp.getFileContent()).toBe(["- id: web-settings", "  disabled: true", ""].join("\n"));
  });

  it("appends a new insert entry when the file has no MCP rows", async () => {
    await writeFileContent(
      join(testDir, ...PATCH_PATH),
      ["- id: web-settings", "  config:", "    port: !!js ctx.webStartup.port ?? 3080"].join("\n"),
    );
    const rulesyncMcp = createRulesyncMcp(testDir, { local: { command: "server" } });

    const dshMcp = await DshMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, global: true });

    expect(dshMcp.getFileContent()).toBe(
      [
        "- id: web-settings",
        "  config:",
        "    port: !!js ctx.webStartup.port ?? 3080",
        "- insert:",
        "    - id: mcp-local",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config:",
        "        serverName: local",
        "        transport: stdio",
        "        command: server",
        "",
      ].join("\n"),
    );
  });

  it("keeps each server in the entry that held it and appends new servers to a top-level insert", async () => {
    await writeFileContent(
      join(testDir, ...PATCH_PATH),
      [
        "- id: tools-group",
        "  insert:",
        "    - id: mcp-a",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config: { serverName: a, transport: stdio, command: old }",
        "- insert:",
        "    - id: mcp-b",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config: { serverName: b, transport: stdio, command: old }",
      ].join("\n"),
    );
    const rulesyncMcp = createRulesyncMcp(testDir, {
      a: { command: "a" },
      b: { command: "b" },
      c: { command: "c" },
    });

    const dshMcp = await DshMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, global: true });

    const entries = load(dshMcp.getFileContent()) as Array<{ id?: string; insert: unknown[] }>;
    expect(entries.map((entry) => entry.id)).toEqual(["tools-group", undefined]);
    expect(entries[0]?.insert).toEqual([
      expect.objectContaining({ id: "mcp-a", config: expect.objectContaining({ command: "a" }) }),
    ]);
    expect(entries[1]?.insert).toEqual([
      expect.objectContaining({ id: "mcp-b" }),
      expect.objectContaining({ id: "mcp-c" }),
    ]);
  });

  it("keeps an entry's other keys when its last MCP row is removed", async () => {
    await writeFileContent(
      join(testDir, ...PATCH_PATH),
      [
        "- id: tools-group",
        "  disabled: true",
        "  insert:",
        "    - id: mcp-old",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config: { serverName: old, transport: stdio, command: old }",
      ].join("\n"),
    );
    const rulesyncMcp = createRulesyncMcp(testDir, {});

    const dshMcp = await DshMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, global: true });

    expect(dshMcp.getFileContent()).toBe(["- id: tools-group", "  disabled: true", ""].join("\n"));
  });

  it("keeps a reused id that a top-level patch entry targets", async () => {
    await writeFileContent(
      join(testDir, ...PATCH_PATH),
      [
        "- insert:",
        "    - id: mcp-a",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config: { serverName: a, transport: stdio, command: old }",
        "- id: mcp-a",
        "  disabled: true",
      ].join("\n"),
    );
    const rulesyncMcp = createRulesyncMcp(testDir, { a: { command: "a" } });

    const dshMcp = await DshMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, global: true });

    const [entry, patch] = load(dshMcp.getFileContent()) as Array<{
      id?: string;
      insert?: Array<{ id: string }>;
    }>;
    expect(entry?.insert?.map((row) => row.id)).toEqual(["mcp-a"]);
    expect(patch).toEqual({ id: "mcp-a", disabled: true });
  });

  it("never writes two rows with the same id", async () => {
    await writeFileContent(
      join(testDir, ...PATCH_PATH),
      [
        "- id: mcp-d",
        "  disabled: true",
        "- insert:",
        "    - id: mcp-c",
        "      name: '@example/other-plugin'",
        "    - id: mcp-a",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config: { serverName: b, transport: stdio, command: old }",
      ].join("\n"),
    );
    const rulesyncMcp = createRulesyncMcp(testDir, {
      a: { command: "a" },
      b: { command: "b" },
      c: { command: "c" },
      d: { command: "d" },
    });

    const dshMcp = await DshMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, global: true });

    const [, entry] = load(dshMcp.getFileContent()) as Array<{
      insert: Array<{ id: string; config?: { serverName: string } }>;
    }>;
    expect(entry?.insert.map((row) => [row.id, row.config?.serverName])).toEqual([
      ["mcp-c", undefined],
      // b keeps the id of its existing row, so a falls back to a suffixed id.
      ["mcp-a", "b"],
      ["mcp-a-2", "a"],
      ["mcp-c-2", "c"],
      // `mcp-d` is the target of a top-level patch entry.
      ["mcp-d-2", "d"],
    ]);
  });

  it("leaves a file without MCP rows untouched when there are no servers", async () => {
    const content = "# Machine-local preferences\n- id: web-settings\n  config: { port: 3080 }\n";
    await writeFileContent(join(testDir, ...PATCH_PATH), content);
    const rulesyncMcp = createRulesyncMcp(testDir, {});

    const dshMcp = await DshMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, global: true });

    expect(dshMcp.getFileContent()).toBe(content);
  });

  it("skips servers dsh cannot load, with a warning", async () => {
    const logger = createMockLogger();
    const rulesyncMcp = createRulesyncMcp(testDir, {
      "bad.name": { command: "server" },
      legacy: { type: "sse", url: "https://example.com/sse" },
      socket: { url: "wss://example.com/mcp" },
      ok: { command: "server" },
    });

    const dshMcp = await DshMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      global: true,
      logger,
    });

    expect(dshMcp.getFileContent()).toContain("serverName: ok");
    expect(dshMcp.getFileContent()).not.toMatch(/bad\.name|legacy|socket/);
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });

  it("refuses to overwrite a file whose root is not a list", async () => {
    await writeFileContent(join(testDir, ...PATCH_PATH), "key: value\n");
    const rulesyncMcp = createRulesyncMcp(testDir, { ok: { command: "server" } });

    await expect(
      DshMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, global: true }),
    ).rejects.toThrow(/must be a YAML list/);
  });

  it("imports MCP rows, dropping !!js map values and keeping dsh-only fields in the dsh block", async () => {
    await writeFileContent(
      join(testDir, ...PATCH_PATH),
      [
        "- insert:",
        "    - id: memory-mcp-reference",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config:",
        "        serverName: reference_memory",
        "        transport: stdio",
        "        command: mcp-server-memory",
        "        env:",
        "          MEMORY_FILE_PATH: !!js process.env.MEMORY_FILE_PATH?.trim() || 'memory.jsonl'",
        "          PLAIN: value",
        "        headers:",
        "          Ignored: !!js 'x'",
        "        toolCallTimeoutMs: 90000",
        "        reconnect:",
        "          enabled: false",
      ].join("\n"),
    );

    const dshMcp = await DshMcp.fromFile({ outputRoot: testDir, global: true });
    const imported = JSON.parse(dshMcp.toRulesyncMcp().getFileContent());

    expect(imported.mcpServers).toEqual({
      reference_memory: {
        type: "stdio",
        command: "mcp-server-memory",
        env: { PLAIN: "value" },
      },
    });
    expect(imported.dsh.mcpServers.reference_memory).toEqual({
      type: "stdio",
      command: "mcp-server-memory",
      env: { PLAIN: "value" },
      toolCallTimeoutMs: 90000,
      reconnect: { enabled: false },
    });
  });

  it("skips importing a row whose core or dsh-only fields hold a !!js expression", async () => {
    await writeFileContent(
      join(testDir, ...PATCH_PATH),
      [
        USER_PATCH,
        "- insert:",
        "    - id: mcp-args",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config: { serverName: args, transport: stdio, command: server, args: [a, !!js 'b'] }",
        "    - id: mcp-toggle",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      disabled: !!js process.env.CI === '1'",
        "      config: { serverName: toggle, transport: stdio, command: server }",
        "    - id: mcp-remote",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config: { serverName: remote, transport: streamable-http, url: !!js 'https://x' }",
        "    - id: mcp-transport",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config: { serverName: transport, transport: !!js 'stdio', command: server }",
        "    - id: mcp-retry",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config:",
        "        serverName: retry",
        "        transport: stdio",
        "        command: server",
        "        reconnect: { enabled: true, maxAttempts: !!js 3 + 1 }",
        "    - id: mcp-dynamic",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config: { serverName: !!js 'dynamic', transport: stdio, command: server }",
        "    - id: mcp-plain",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config: { serverName: plain, transport: stdio, command: server }",
      ].join("\n"),
    );
    const logger = createMockLogger();

    const dshMcp = await DshMcp.fromFile({ outputRoot: testDir, global: true, logger });
    const imported = JSON.parse(dshMcp.toRulesyncMcp().getFileContent());

    // reference_memory has `cwd: !!js process.cwd()`.
    expect(Object.keys(imported.mcpServers)).toEqual(["plain"]);
    expect(logger.warn).toHaveBeenCalledTimes(7);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"reference_memory"'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("`reconnect`"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"mcp-dynamic"'));
  });

  it("imports a streamable-http row as canonical http", async () => {
    await writeFileContent(
      join(testDir, ...PATCH_PATH),
      [
        "- insert:",
        "    - id: mcp-web",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      disabled: true",
        "      config:",
        "        serverName: web",
        "        transport: streamable-http",
        "        url: https://example.com/mcp",
        "        headers: { Authorization: Bearer x }",
      ].join("\n"),
    );

    const dshMcp = await DshMcp.fromFile({ outputRoot: testDir, global: true });
    const imported = JSON.parse(dshMcp.toRulesyncMcp().getFileContent());

    expect(imported.mcpServers).toEqual({
      web: {
        type: "http",
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer x" },
        disabled: true,
      },
    });
    expect(imported.dsh).toBeUndefined();
  });

  it("writes the newer dsh-only keys and dshOauth, never canonical oauth", async () => {
    const rulesyncMcp = createRulesyncMcp(testDir, {
      big: {
        type: "stdio",
        command: "server",
        toolLoading: "on-demand",
        startupTimeoutMs: 20000,
        closeTimeoutMs: 3000,
        expandTemplates: true,
        catalogDescriptionMaxLength: 80,
      },
      remote: {
        type: "http",
        url: "https://example.com/mcp",
        oauth: { clientId: "claude-client", callbackPort: 8080 },
        dshOauth: { credentialKey: "mcp-client/remote", clientId: "dsh-client" },
      },
      claude: {
        type: "http",
        url: "https://example.com/other",
        oauth: { clientId: "claude-client" },
      },
    });
    const logger = createMockLogger();

    const dshMcp = await DshMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      global: true,
      logger,
    });

    expect(dshMcp.getFileContent()).toBe(
      [
        "- insert:",
        "    - id: mcp-big",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      inject:",
        "        - credentials",
        "      config:",
        "        serverName: big",
        "        transport: stdio",
        "        command: server",
        "        startupTimeoutMs: 20000",
        "        closeTimeoutMs: 3000",
        "        expandTemplates: true",
        "        toolLoading: on-demand",
        "        catalogDescriptionMaxLength: 80",
        "    - id: mcp-remote",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      inject:",
        "        - credentials",
        "      config:",
        "        serverName: remote",
        "        transport: streamable-http",
        "        url: https://example.com/mcp",
        "        oauth:",
        "          credentialKey: mcp-client/remote",
        "          clientId: dsh-client",
        "    - id: mcp-claude",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config:",
        "        serverName: claude",
        "        transport: streamable-http",
        "        url: https://example.com/other",
        "",
      ].join("\n"),
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("drops an invalid toolLoading and a dshOauth dsh would refuse, with a warning", async () => {
    const rulesyncMcp = createRulesyncMcp(testDir, {
      local: {
        command: "server",
        toolLoading: "lazy",
        dshOauth: { credentialKey: "mcp-client/local" },
      },
      bearer: {
        type: "http",
        url: "https://example.com/mcp",
        headers: { authorization: "Bearer x" },
        dshOauth: { credentialKey: "mcp-client/bearer" },
      },
    });
    const logger = createMockLogger();

    const dshMcp = await DshMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      global: true,
      logger,
    });
    const rows = (load(dshMcp.getFileContent()) as Array<{ insert: unknown[] }>)[0]?.insert;

    expect(rows).toEqual([
      {
        id: "mcp-local",
        name: "@deepseek-ai/dsh-mcp-client",
        config: { serverName: "local", transport: "stdio", command: "server" },
      },
      {
        id: "mcp-bearer",
        name: "@deepseek-ai/dsh-mcp-client",
        config: {
          serverName: "bearer",
          transport: "streamable-http",
          url: "https://example.com/mcp",
          headers: { authorization: "Bearer x" },
        },
      },
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('toolLoading "lazy"'));
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("OAuth only on Streamable HTTP servers"),
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Authorization header"));
  });

  it("drops dsh-only values and OAuth settings dsh's schema refuses, with a warning", async () => {
    const rulesyncMcp = createRulesyncMcp(testDir, {
      typed: {
        command: "server",
        startupTimeoutMs: "20000",
        closeTimeoutMs: 0,
        failOnStartupError: 1,
        maxInstructionBytes: 1.5,
        catalogDescriptionMaxLength: 3,
        reconnect: false,
        toolCallTimeoutMs: 90000,
      },
      key: {
        type: "http",
        url: "https://example.com/a",
        dshOauth: { credentialKey: "grants/key" },
      },
      client: {
        type: "http",
        url: "https://example.com/b",
        dshOauth: { credentialKey: "mcp-client/client", clientId: " " },
      },
      scoped: {
        type: "http",
        url: "https://example.com/c",
        dshOauth: { credentialKey: "mcp-client/scoped", scope: ["read"] },
      },
      timed: {
        type: "http",
        url: "https://example.com/d",
        dshOauth: { credentialKey: "mcp-client/timed", authorizationTimeoutMs: 0 },
      },
    });
    const logger = createMockLogger();

    const dshMcp = await DshMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      global: true,
      logger,
    });
    const rows = (load(dshMcp.getFileContent()) as Array<{ insert: unknown[] }>)[0]?.insert;

    expect(rows).toEqual([
      {
        id: "mcp-typed",
        name: "@deepseek-ai/dsh-mcp-client",
        config: {
          serverName: "typed",
          transport: "stdio",
          command: "server",
          toolCallTimeoutMs: 90000,
        },
      },
      {
        id: "mcp-key",
        name: "@deepseek-ai/dsh-mcp-client",
        config: { serverName: "key", transport: "streamable-http", url: "https://example.com/a" },
      },
      {
        id: "mcp-client",
        name: "@deepseek-ai/dsh-mcp-client",
        config: {
          serverName: "client",
          transport: "streamable-http",
          url: "https://example.com/b",
        },
      },
      {
        id: "mcp-scoped",
        name: "@deepseek-ai/dsh-mcp-client",
        config: {
          serverName: "scoped",
          transport: "streamable-http",
          url: "https://example.com/c",
        },
      },
      {
        id: "mcp-timed",
        name: "@deepseek-ai/dsh-mcp-client",
        config: {
          serverName: "timed",
          transport: "streamable-http",
          url: "https://example.com/d",
        },
      },
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(10);
    for (const fragment of [
      'startupTimeoutMs "20000"',
      "closeTimeoutMs 0",
      "failOnStartupError 1",
      "maxInstructionBytes 1.5",
      "catalogDescriptionMaxLength 3",
      "reconnect false",
      'credentialKey must be a string starting with "mcp-client/"',
      "clientId must be a non-blank string",
      "scope must be a string",
      "authorizationTimeoutMs must be a number from 1 to 2147483647",
    ]) {
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(fragment));
    }
  });

  it("keeps an existing row's inject and adds credentials when the row needs it", async () => {
    await writeFileContent(
      join(testDir, ...PATCH_PATH),
      [
        "- insert:",
        "    - id: mcp-remote",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      inject: [logger]",
        "      config: { serverName: remote, transport: streamable-http, url: https://x/old }",
        "    - id: mcp-plain",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      inject: { logger: { required: true } }",
        "      config: { serverName: plain, transport: stdio, command: old }",
      ].join("\n"),
    );
    const rulesyncMcp = createRulesyncMcp(testDir, {
      remote: {
        type: "http",
        url: "https://x/new",
        dshOauth: { credentialKey: "mcp-client/remote" },
      },
      plain: { command: "server" },
    });

    let expected: unknown;
    for (let round = 0; round < 2; round++) {
      const generated = await DshMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });
      const entries = load(generated.getFileContent());
      expected ??= entries;
      expect(entries).toEqual(expected);
      expect(entries).toEqual([
        {
          insert: [
            {
              id: "mcp-remote",
              name: "@deepseek-ai/dsh-mcp-client",
              inject: ["logger", "credentials"],
              config: {
                serverName: "remote",
                transport: "streamable-http",
                url: "https://x/new",
                oauth: { credentialKey: "mcp-client/remote" },
              },
            },
            {
              id: "mcp-plain",
              name: "@deepseek-ai/dsh-mcp-client",
              inject: { logger: { required: true } },
              config: { serverName: "plain", transport: "stdio", command: "server" },
            },
          ],
        },
      ]);
      await writeFileContent(join(testDir, ...PATCH_PATH), generated.getFileContent());
    }
  });

  it("adds credentials to an object-form inject and warns about any other form", async () => {
    await writeFileContent(
      join(testDir, ...PATCH_PATH),
      [
        "- insert:",
        "    - id: mcp-mapped",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      inject: { logger: { required: true } }",
        "      config: { serverName: mapped, transport: streamable-http, url: https://x/a }",
        "    - id: mcp-dynamic",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      inject: !!js process.env.INJECT",
        "      config: { serverName: dynamic, transport: streamable-http, url: https://x/b }",
      ].join("\n"),
    );
    const rulesyncMcp = createRulesyncMcp(testDir, {
      mapped: { type: "http", url: "https://x/a", dshOauth: { credentialKey: "mcp-client/a" } },
      dynamic: { type: "http", url: "https://x/b", dshOauth: { credentialKey: "mcp-client/b" } },
    });
    const logger = createMockLogger();

    const generated = await DshMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp,
      global: true,
      logger,
    });

    expect(generated.getFileContent()).toContain(
      [
        "      inject:",
        "        logger:",
        "          required: true",
        "        credentials: {}",
      ].join("\n"),
    );
    expect(generated.getFileContent()).toContain("      inject: !!js process.env.INJECT");
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"dynamic"'));
  });

  it("imports the newer dsh-only keys and oauth into the dsh block and regenerates them stably", async () => {
    const patch = [
      "- insert:",
      "    - id: mcp-remote",
      "      name: '@deepseek-ai/dsh-mcp-client'",
      "      inject:",
      "        - credentials",
      "      config:",
      "        serverName: remote",
      "        transport: streamable-http",
      "        url: https://example.com/mcp",
      "        toolCallTimeoutMs: 90000",
      "        startupTimeoutMs: 20000",
      "        closeTimeoutMs: 3000",
      "        catalogDescriptionMaxLength: 80",
      "        expandTemplates: true",
      "        toolLoading: on-demand",
      "        oauth:",
      "          credentialKey: mcp-client/remote",
      "          scope: read",
      "",
    ].join("\n");
    await writeFileContent(join(testDir, ...PATCH_PATH), patch);

    const imported = JSON.parse(
      (await DshMcp.fromFile({ outputRoot: testDir, global: true }))
        .toRulesyncMcp()
        .getFileContent(),
    );

    expect(imported.mcpServers).toEqual({
      remote: { type: "http", url: "https://example.com/mcp" },
    });
    expect(imported.dsh.mcpServers.remote).toEqual({
      type: "http",
      url: "https://example.com/mcp",
      toolCallTimeoutMs: 90000,
      startupTimeoutMs: 20000,
      closeTimeoutMs: 3000,
      catalogDescriptionMaxLength: 80,
      expandTemplates: true,
      toolLoading: "on-demand",
      dshOauth: { credentialKey: "mcp-client/remote", scope: "read" },
    });

    // Generate twice from the imported source: nothing is lost or grows.
    const source = new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify(imported),
    }).forTarget({ toolTarget: "dsh", global: true });
    for (let round = 0; round < 2; round++) {
      const generated = await DshMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: source,
        global: true,
      });
      expect(load(generated.getFileContent())).toEqual(load(patch));
      await writeFileContent(join(testDir, ...PATCH_PATH), generated.getFileContent());
    }
  });

  it("skips importing a row whose oauth holds a !!js expression", async () => {
    await writeFileContent(
      join(testDir, ...PATCH_PATH),
      [
        "- insert:",
        "    - id: mcp-remote",
        "      name: '@deepseek-ai/dsh-mcp-client'",
        "      config:",
        "        serverName: remote",
        "        transport: streamable-http",
        "        url: https://example.com/mcp",
        "        oauth: { credentialKey: !!js process.env.KEY }",
      ].join("\n"),
    );
    const logger = createMockLogger();

    const dshMcp = await DshMcp.fromFile({ outputRoot: testDir, global: true, logger });
    const imported = JSON.parse(dshMcp.toRulesyncMcp().getFileContent());

    expect(imported.mcpServers).toEqual({});
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("`oauth`"));
  });

  describe("server rows", () => {
    const CLIENT = "@deepseek-ai/dsh-mcp-client";
    const SERVER = "@deepseek-ai/dsh-mcp-manager/server";

    type Row = { id: string; name: string; config: Record<string, unknown> } & Record<
      string,
      unknown
    >;

    const stdio = (serverName: string, extra: Record<string, unknown> = {}) => ({
      serverName,
      transport: "stdio",
      command: "run",
      ...extra,
    });

    const generate = async ({
      servers,
      rowKind,
      logger = createMockLogger(),
    }: {
      servers: Record<string, unknown>;
      rowKind?: string;
      logger?: ReturnType<typeof createMockLogger>;
    }) => {
      const dshMcp = await DshMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: createRulesyncMcp(testDir, servers),
        global: true,
        logger,
        ...(rowKind !== undefined && { featureOptions: { rowKind } }),
      });
      const content = dshMcp.getFileContent();
      await writeFileContent(join(testDir, ...PATCH_PATH), content);
      return content;
    };

    const writeEntries = (entries: unknown[]) =>
      writeFileContent(join(testDir, ...PATCH_PATH), JSON.stringify(entries));

    const rowsOf = (content: string) =>
      (load(content) as { insert?: Row[] }[]).flatMap((entry) => entry.insert ?? []);

    const importServers = async (logger = createMockLogger()) => {
      const dshMcp = await DshMcp.fromFile({ outputRoot: testDir, global: true, logger });
      return JSON.parse(dshMcp.toRulesyncMcp().getFileContent());
    };

    const SERVERS = {
      local: {
        type: "stdio",
        command: "run",
        args: ["-y"],
        env: { TOKEN: "${credential:LOCAL_TOKEN}" },
        cwd: "/work",
        expandTemplates: true,
        disabled: true,
        toolLoading: "on-demand",
      },
      remote: {
        type: "http",
        url: "https://example.com/mcp",
        headers: { "X-Team": "a" },
        dshOauth: { credentialKey: "mcp-client/remote", scope: "read" },
        reconnect: { enabled: false },
        failOnStartupError: false,
      },
    };

    it("are written for rowKind server, with the settings of a client row", async () => {
      const logger = createMockLogger();
      const content = await generate({ servers: SERVERS, rowKind: "server", logger });
      expect(load(content)).toEqual([
        {
          insert: [
            {
              id: "rulesync-mcp-local",
              name: SERVER,
              disabled: true,
              config: {
                serverName: "local",
                transport: "stdio",
                command: "run",
                args: ["-y"],
                env: { TOKEN: "${credential:LOCAL_TOKEN}" },
                cwd: "/work",
                toolLoading: "on-demand",
              },
            },
            {
              id: "rulesync-mcp-remote",
              name: SERVER,
              config: {
                serverName: "remote",
                transport: "streamable-http",
                url: "https://example.com/mcp",
                headers: { "X-Team": "a" },
                reconnect: { enabled: false },
                oauth: { credentialKey: "mcp-client/remote", scope: "read" },
              },
            },
          ],
        },
      ]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("only in a profile that loads @deepseek-ai/dsh-mcp-manager"),
      );

      // Nothing new to say, and nothing to change, the second time.
      const again = createMockLogger();
      expect(await generate({ servers: SERVERS, rowKind: "server", logger: again })).toBe(content);
      expect(again.warn).not.toHaveBeenCalled();
    });

    it("do not ask for a manager row the file has, and leave it alone", async () => {
      const manager = {
        id: "mcp-manager",
        name: "@deepseek-ai/dsh-mcp-manager",
        inject: ["credentials"],
      };
      await writeEntries([{ insert: [manager] }]);
      const logger = createMockLogger();
      await generate({ servers: { a: { command: "run" } }, rowKind: "server", logger });
      expect(logger.warn).not.toHaveBeenCalled();
      const content = await generate({ servers: {} });
      expect(rowsOf(content)).toEqual([manager]);
    });

    it("rejects an unknown rowKind", async () => {
      await expect(generate({ servers: {}, rowKind: "both" })).rejects.toThrow(
        /`rowKind` must be either "client" or "server"/,
      );
    });

    it("replace client rows where they stand, and are replaced again, without leftovers", async () => {
      const other = { id: "other", name: "@example/other" };
      const theirs = { id: "mcp-server-theirs", name: SERVER, config: stdio("theirs") };
      await writeEntries([
        {
          insert: [
            { id: "my-id", name: CLIENT, inject: ["timer"], config: stdio("a") },
            other,
            { id: "mcp-gone", name: CLIENT, config: stdio("gone") },
            theirs,
          ],
        },
      ]);
      const servers = { a: { command: "run" }, b: { command: "run" } };

      const toServer = rowsOf(await generate({ servers, rowKind: "server" }));
      expect(toServer).toEqual([
        { id: "rulesync-mcp-a", name: SERVER, inject: ["timer"], config: stdio("a") },
        other,
        theirs,
        { id: "rulesync-mcp-b", name: SERVER, config: stdio("b") },
      ]);

      const toClient = rowsOf(await generate({ servers }));
      expect(toClient.map((row) => [row.name, row.config?.serverName])).toEqual([
        [CLIENT, "a"],
        ["@example/other", undefined],
        [SERVER, "theirs"],
        [CLIENT, "b"],
      ]);
      expect(toClient[2]).toEqual(theirs);

      expect(rowsOf(await generate({ servers, rowKind: "server" }))).toEqual(toServer);

      // Servers that are gone lose their row under either setting.
      expect(rowsOf(await generate({ servers: {} }))).toEqual([other, theirs]);
    });

    it("keep the client row's own settings when switching back", async () => {
      const first = await generate({ servers: SERVERS });
      await generate({ servers: SERVERS, rowKind: "server" });
      const configs = (content: string) => rowsOf(content).map(({ id: _id, ...row }) => row);
      expect(configs(await generate({ servers: SERVERS }))).toEqual(configs(first));
    });

    it("leave a server to the row the user wrote for it", async () => {
      const theirs = { id: "mcp-server-a", name: SERVER, config: stdio("a", { command: "mine" }) };
      await writeEntries([{ insert: [theirs] }]);
      for (const rowKind of ["server", "client"]) {
        const logger = createMockLogger();
        const content = await generate({ servers: { a: { command: "run" } }, rowKind, logger });
        expect(rowsOf(content)).toEqual([theirs]);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"mcp-server-a"'));
      }
    });

    it("keep the client row beside the user's server row by default, as before", async () => {
      const theirs = { id: "mcp-server-a", name: SERVER, config: stdio("a") };
      const ours = { id: "mcp-a", name: CLIENT, config: stdio("a") };
      await writeEntries([{ insert: [theirs, ours] }]);
      expect(rowsOf(await generate({ servers: { a: { command: "run" } } }))).toEqual([
        theirs,
        ours,
      ]);
      expect(
        rowsOf(await generate({ servers: { a: { command: "run" } }, rowKind: "server" })),
      ).toEqual([theirs]);
    });

    it("do not count a disabled row of the user as the enabled server", async () => {
      const theirs = { id: "x", name: SERVER, disabled: true, config: stdio("a") };
      await writeEntries([{ insert: [theirs] }]);
      expect(
        rowsOf(await generate({ servers: { a: { command: "run" } }, rowKind: "server" })),
      ).toEqual([theirs, { id: "rulesync-mcp-a", name: SERVER, config: stdio("a") }]);
    });

    it.each([
      ["maxInstructionBytes", { command: "run", maxInstructionBytes: 10 }, "maxInstructionBytes"],
      ["a strict startup", { command: "run", failOnStartupError: true }, "failOnStartupError"],
      [
        "a literal ${...}",
        { command: "run", env: { A: "private-${HOME}" } },
        "credential template",
      ],
      [
        "an unexpanded template",
        { type: "http", url: "https://e.com", headers: { A: "${credential:X}" } },
        "credential template",
      ],
    ])("are not used for a server with %s", async (_label, server, reason) => {
      const logger = createMockLogger();
      const content = await generate({ servers: { a: server }, rowKind: "server", logger });
      expect(content).toBe(await generate({ servers: { a: server } }));
      expect(rowsOf(content)[0]).toMatchObject({ id: "mcp-a", name: CLIENT });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(reason));
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("private-"));
    });

    it("are not used for a second enabled server with the same credential key", async () => {
      const server = {
        type: "http",
        url: "https://example.com/mcp",
        dshOauth: { credentialKey: "mcp-client/shared" },
      };
      const rows = rowsOf(
        await generate({
          servers: { off: { ...server, disabled: true }, a: server, b: server },
          rowKind: "server",
        }),
      );
      expect(rows.map((row) => row.name)).toEqual([SERVER, SERVER, CLIENT]);
    });

    it("are not used where the client row is in a group or targeted by id", async () => {
      const entries = [
        { id: "agent-group", insert: [{ id: "mcp-a", name: CLIENT, config: stdio("a") }] },
        { insert: [{ id: "mcp-b", name: CLIENT, config: stdio("b") }] },
        { id: "mcp-b", disabled: true },
      ];
      await writeEntries(entries);
      const logger = createMockLogger();
      const servers = { a: { command: "run" }, b: { command: "run" } };
      expect(load(await generate({ servers, rowKind: "server", logger }))).toEqual(entries);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("inserted into a group"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("targets its row by id"));
    });

    it("keep a disabled client row disabled after importing the user's enabled row", async () => {
      const off = { id: "mcp-foo", name: CLIENT, disabled: true, config: stdio("foo") };
      const theirs = { id: "mine", name: SERVER, config: stdio("foo") };
      await writeEntries([{ insert: [off, theirs] }]);
      const { mcpServers } = await importServers();
      expect(mcpServers).toEqual({ foo: { type: "stdio", command: "run" } });
      expect(rowsOf(await generate({ servers: mcpServers }))).toEqual([off, theirs]);
      expect(rowsOf(await generate({ servers: mcpServers }))).toEqual([off, theirs]);
      expect(rowsOf(await generate({ servers: mcpServers, rowKind: "server" }))).toEqual([theirs]);
    });

    it("count a row that a patch entry disables as disabled", async () => {
      const theirs = { id: "mine", name: SERVER, config: stdio("a") };
      const client = { id: "mcp-b", name: CLIENT, config: stdio("b") };
      const patches = [
        { id: "mine", disabled: true },
        { id: "mcp-b", name: CLIENT, disabled: true },
        { id: "mcp-b", name: "@example/other", disabled: false },
      ];
      await writeEntries([{ insert: [theirs, client] }, ...patches]);
      expect((await importServers()).mcpServers).toEqual({
        a: { type: "stdio", command: "run", disabled: true },
        b: { type: "stdio", command: "run", disabled: true },
      });
      // The row never runs, so the server is written beside it.
      const content = await generate({ servers: { a: { command: "run" } }, rowKind: "server" });
      expect(load(content)).toEqual([
        { insert: [theirs, { id: "rulesync-mcp-a", name: SERVER, config: stdio("a") }] },
        ...patches,
      ]);
    });

    it("follow the order of patch entries, which can enable a row again", async () => {
      await writeEntries([
        { id: "mine", disabled: true },
        { insert: [{ id: "mine", name: SERVER, disabled: true, config: stdio("a") }] },
        { id: "mine", disabled: false },
      ]);
      expect((await importServers()).mcpServers).toEqual({ a: { type: "stdio", command: "run" } });
    });

    it("count a config that a patch entry replaces as the row's own", async () => {
      const oauth = { credentialKey: "mcp-client/new" };
      const web = { serverName: "new", transport: "streamable-http", url: "https://e.com", oauth };
      const old = { ...web, serverName: "old", oauth: { credentialKey: "mcp-client/old" } };
      await writeEntries([
        { insert: [{ id: "mine", name: SERVER, config: old }] },
        { insert: [{ id: "mcp-c", name: CLIENT, config: stdio("c") }] },
        { id: "mine", config: web },
        { id: "mcp-c", config: stdio("c", { command: "patched" }) },
      ]);
      const { mcpServers } = await importServers();
      expect(mcpServers).toEqual({
        new: { type: "http", url: "https://e.com" },
        c: { type: "stdio", command: "patched" },
      });

      const remote = (key: string) => ({
        type: "http",
        url: "https://example.com/mcp",
        dshOauth: { credentialKey: `mcp-client/${key}` },
      });
      const servers = { old: { command: "run" }, new: { command: "run" }, x: remote("new") };
      const rows = rowsOf(
        await generate({ servers: { ...servers, y: remote("old") }, rowKind: "server" }),
      );
      expect(rows.slice(1).map((row) => [row.name, row.config.serverName])).toEqual([
        [SERVER, "old"],
        [CLIENT, "x"],
        [SERVER, "y"],
      ]);
    });

    it("stay Rulesync's own when a patch entry replaces their config", async () => {
      const patch = { id: "rulesync-mcp-a", config: stdio("b") };
      await writeEntries([
        { insert: [{ id: "rulesync-mcp-a", name: SERVER, config: stdio("a") }] },
        patch,
      ]);
      const servers = { b: { command: "run" } };
      const content = await generate({ servers, rowKind: "server" });
      expect(load(content)).toEqual([
        patch,
        { insert: [{ id: "rulesync-mcp-b", name: SERVER, config: stdio("b") }] },
      ]);
    });

    describe("with a patched config on a row of Rulesync's own", () => {
      const own = (name: string, extra: object = {}) => ({
        id: `rulesync-mcp-${name}`,
        name: SERVER,
        config: stdio(name),
        ...extra,
      });
      const run = { command: "run" };
      const namesOf = (content: string) =>
        rowsOf(content).map((row) => [row.name, row.config.serverName]);

      const url = "https://example.com/mcp";
      const http = (name: string, key: string) => ({
        serverName: name,
        transport: "streamable-http",
        url,
        oauth: { credentialKey: `mcp-client/${key}` },
      });
      const remote = (key: string) => ({
        type: "http",
        url,
        dshOauth: { credentialKey: `mcp-client/${key}` },
      });
      const mine = (config: object, extra: object = {}) => ({
        id: "mine",
        name: SERVER,
        ...extra,
        config,
      });
      const patchA = (extra: object) => ({ id: "rulesync-mcp-a", ...extra });
      const manager = (server: object) => ({
        id: "mcp-manager",
        config: { servers: { b: { transport: "stdio", command: "x", ...server } } },
      });

      // Per case: the servers, the file, the rows of every run, its warnings.
      it.each<[string, Record<string, unknown>, unknown[], [string, string][], RegExp[]]>([
        [
          "the user's row has the patched name",
          { a: run },
          [{ insert: [mine(stdio("b")), own("a")] }, patchA({ config: stdio("b") })],
          [["mine", SERVER]],
          [/"a": not writing it, because .* gives its row the name "b", and .*"mine"/],
        ],
        [
          "the user's rows have the patched name and its own",
          { a: run },
          [
            { insert: [mine(stdio("a")), mine(stdio("b"), { id: "m2" }), own("a")] },
            patchA({ config: stdio("b") }),
          ],
          [
            ["mine", SERVER],
            ["m2", SERVER],
          ],
          [/"a": not writing it, because .* gives its row the name "b", and .*"m2"/],
        ],
        [
          "the manager declares the patched name",
          { a: run },
          [{ insert: [own("a")] }, manager({}), patchA({ config: stdio("b") })],
          [],
          [/"a": not writing it, because .* the name "b", and the `servers` map/],
        ],
        [
          "the manager has the patched name switched off",
          { a: run },
          [{ insert: [own("a")] }, manager({ enabled: false }), patchA({ config: stdio("b") })],
          [["rulesync-mcp-a", CLIENT]],
          [/"a": writing a .* because the manager's `servers` map holds its name/],
        ],
        [
          "two rows are patched to one name",
          { a: run, b: run },
          [
            { insert: [own("a"), own("b")] },
            patchA({ config: stdio("x") }),
            { id: "rulesync-mcp-b", config: stdio("x") },
          ],
          [["rulesync-mcp-a", SERVER]],
          [/"b": not writing it, because .* the row of "a" the name "x"/],
        ],
        [
          "the patched key is the user's",
          { a: remote("old") },
          [
            { insert: [mine(http("m", "k")), own("a", { config: http("a", "old") })] },
            patchA({ config: http("a", "k") }),
          ],
          [
            ["mine", SERVER],
            ["rulesync-mcp-a", CLIENT],
          ],
          [/"a": writing a .* because its dshOauth.credentialKey belongs/],
        ],
        [
          "a client row that becomes a server row is patched to a name",
          { a: run, b: run },
          [{ insert: [own("a", { name: CLIENT }), own("b")] }, patchA({ config: stdio("b") })],
          [["rulesync-mcp-a", SERVER]],
          [/"b": not writing it, because .* the row of "a" the name "b"/],
        ],
        [
          "a client row that becomes a server row is patched to a key",
          { a: remote("old"), b: remote("k") },
          [
            { insert: [own("a", { name: CLIENT, config: http("a", "old") })] },
            patchA({ config: http("a", "k") }),
          ],
          [
            ["rulesync-mcp-a", SERVER],
            ["mcp-b", CLIENT],
          ],
          [/"b": writing a .* because its dshOauth.credentialKey belongs/],
        ],
        [
          "the user's row has the name a patch gives a client row",
          { a: run },
          [
            { insert: [mine(stdio("b")), { id: "files", name: CLIENT, config: stdio("a") }] },
            { id: "files", config: stdio("b") },
          ],
          [
            ["mine", SERVER],
            ["files", CLIENT],
          ],
          [
            /"a": dsh refuses a second .* the id "files" gives its row the name "b", and .*"mine"/,
            /"a": writing a .* targets its row by id/,
          ],
        ],
        [
          "a client row is patched to the name of another server",
          { a: run, b: run },
          [
            { insert: [{ id: "mcp-a", name: CLIENT, config: stdio("a") }, own("b")] },
            { id: "mcp-a", config: stdio("b") },
          ],
          [["mcp-a", CLIENT]],
          [
            /"b": not writing it, because .* the row of "a" the name "b"/,
            /"a": writing a .* targets its row by id/,
          ],
        ],
        [
          "two client rows are patched to one name",
          { a: run, b: run },
          [
            {
              insert: [
                { id: "mcp-a", name: CLIENT, config: stdio("a") },
                { id: "mcp-b", name: CLIENT, config: stdio("b") },
              ],
            },
            { id: "mcp-a", config: stdio("x") },
            { id: "mcp-b", config: stdio("x") },
          ],
          [
            ["mcp-a", CLIENT],
            ["mcp-b", CLIENT],
          ],
          [
            /"b": dsh refuses a second .* the row of "a" the name "x"/,
            /"a": writing a .* targets its row by id/,
            /"b": writing a .* targets its row by id/,
          ],
        ],
        [
          "a client row is patched to a key a server row has",
          { a: remote("old"), b: remote("k") },
          [
            { insert: [{ id: "mcp-a", name: CLIENT, config: http("a", "old") }] },
            { id: "mcp-a", config: http("a", "k") },
          ],
          [
            ["mcp-a", CLIENT],
            ["rulesync-mcp-b", SERVER],
          ],
          [/"a": writing a .* targets its row by id/],
        ],
        [
          "the user's row and the patched one are both disabled",
          { a: run },
          [
            { insert: [mine(stdio("a"), { disabled: true }), own("a")] },
            patchA({ disabled: true }),
          ],
          [
            ["mine", SERVER],
            ["rulesync-mcp-a", SERVER],
          ],
          [],
        ],
      ])("give the same result in every run when %s", async (_label, servers, entries, ...want) => {
        await writeEntries(entries);
        const [rows, warnings] = want;
        const contents = new Set<string>();
        for (let count = 0; count < 4; count += 1) {
          const logger = createMockLogger();
          const content = await generate({ servers, rowKind: "server", logger });
          contents.add(content);
          expect(rowsOf(content).map((row) => [row.id, row.name])).toEqual(rows);
          const clashes = logger.warn.mock.calls
            .map(([message]) => String(message))
            .filter((message) => !message.includes("rows connect only in a profile"));
          expect(clashes).toEqual(warnings.map((pattern) => expect.stringMatching(pattern)));
        }
        expect(contents.size).toBe(1);
      });

      it("write a server again once the patch or the other row is gone", async () => {
        const patch = patchA({ config: stdio("b") });
        await writeEntries([patch]);
        // The id the patch targets is not given to a new row.
        const again = await generate({ servers: { a: run }, rowKind: "server" });
        expect(rowsOf(again).map((row) => row.id)).toEqual(["rulesync-mcp-a-2"]);
        await writeEntries([{ insert: [mine(stdio("b"))] }]);
        const free = await generate({ servers: { a: run }, rowKind: "server" });
        expect(rowsOf(free).map((row) => row.id)).toEqual(["mine", "rulesync-mcp-a"]);
      });

      it("are not left out for a patch left from a server named like a second id", async () => {
        const theirs = mine(stdio("foo"));
        const left = { id: "rulesync-mcp-a-2", config: stdio("foo") };
        await writeEntries([{ insert: [theirs] }, left]);
        const logger = createMockLogger();
        const content = await generate({ servers: { a: run }, rowKind: "server", logger });
        expect(load(content)).toEqual([{ insert: [theirs, own("a")] }, left]);
        expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("not writing it"));

        // With the first id taken it can be the second one, and the warning says which.
        await writeEntries([{ insert: [theirs] }, patchA({ disabled: false }), left]);
        expect(rowsOf(await generate({ servers: { a: run }, rowKind: "server", logger }))).toEqual([
          theirs,
        ]);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringMatching(/"a": not writing it, .* the id "rulesync-mcp-a-2" gives .* "foo"/),
        );
      });

      it.each<[string, Record<string, unknown>, unknown[], string[]]>([
        [
          "the user's row has the name",
          { a: run },
          [
            { insert: [mine(stdio("foo")), own("a", { id: "rulesync-mcp-a-2", inject: ["x"] })] },
            { id: "rulesync-mcp-a-2", config: stdio("foo") },
          ],
          ["mine", "rulesync-mcp-a"],
        ],
        [
          "another row is patched to the name",
          { b: run, a: run },
          [
            { insert: [own("b"), own("a", { id: "rulesync-mcp-a-2" })] },
            { id: "rulesync-mcp-b", config: stdio("foo") },
            { id: "rulesync-mcp-a-2", config: stdio("foo") },
          ],
          ["rulesync-mcp-b", "rulesync-mcp-a"],
        ],
      ])(
        "write a row with a patched second id under the free first one at once when %s",
        async (_label, servers, entries, ids) => {
          await writeEntries(entries);
          const logger = createMockLogger();
          const first = await generate({ servers, rowKind: "server", logger });
          expect(rowsOf(first).map((row) => row.id)).toEqual(ids);
          // All that changed is the id.
          const [{ insert }] = entries as [{ insert: Row[] }];
          expect(rowsOf(first)).toEqual(insert.map((row, at) => ({ ...row, id: ids[at] })));
          expect(logger.warn).toHaveBeenCalledWith(
            expect.stringMatching(/"a": giving its row the id "rulesync-mcp-a", .* name "foo"/),
          );
          expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("not writing it"));
          const again = createMockLogger();
          expect(await generate({ servers, rowKind: "server", logger: again })).toBe(first);
          expect(again.warn).not.toHaveBeenCalledWith(expect.stringContaining("giving its row"));
        },
      );

      it("do not take the name the patch gives that row", async () => {
        const patch = { id: "rulesync-mcp-a", config: stdio("b") };
        await writeEntries([{ insert: [own("a"), own("b")] }, patch]);
        const logger = createMockLogger();
        const servers = { b: run, a: run, c: run };
        const content = await generate({ servers, rowKind: "server", logger });
        expect(load(content)).toEqual([{ insert: [own("a"), own("c")] }, patch]);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringMatching(/"b": not writing it, because .* the row of "a" the name "b"/),
        );
      });

      it("may swap names, or free one with a patch that does not count", async () => {
        const insert = [own("a"), own("b")];
        for (const patches of [
          [
            { id: "rulesync-mcp-a", config: stdio("b") },
            { id: "rulesync-mcp-b", config: stdio("a") },
          ],
          [{ id: "rulesync-mcp-a", disabled: true, config: stdio("b") }],
          [{ id: "rulesync-mcp-a", name: CLIENT, config: stdio("b") }],
        ]) {
          await writeEntries([{ insert }, ...patches]);
          const content = await generate({ servers: { a: run, b: run }, rowKind: "server" });
          expect(load(content)).toEqual([{ insert }, ...patches]);
        }
      });

      it("give way to the user's row of the patched name", async () => {
        const theirs = { id: "mine", name: SERVER, config: stdio("b") };
        const patch = { id: "rulesync-mcp-a", config: stdio("b") };
        await writeEntries([{ insert: [theirs, own("a")] }, patch]);
        const content = await generate({ servers: { a: run }, rowKind: "server" });
        expect(load(content)).toEqual([{ insert: [theirs] }, patch]);
      });

      it("do not take the credential key the patch gives that row", async () => {
        const config = http("a", "new");
        await writeEntries([{ insert: [own("a")] }, { id: "rulesync-mcp-a", config }]);
        const servers = { b: remote("new"), a: remote("old"), c: remote("old") };
        const content = await generate({ servers, rowKind: "server" });
        expect(namesOf(content)).toEqual([
          [SERVER, "a"],
          [CLIENT, "b"],
          [SERVER, "c"],
        ]);
      });
    });

    it("tell the user's row from Rulesync's by the row, not by its id", async () => {
      const ours = { id: "rulesync-mcp-a", name: SERVER, config: stdio("a") };
      const theirs = {
        id: "rulesync-mcp-a",
        name: SERVER,
        config: stdio("b", { command: "mine" }),
      };
      await writeEntries([{ insert: [ours, theirs] }]);
      const servers = { a: { command: "run" }, b: { command: "run" } };
      const content = await generate({ servers, rowKind: "server" });
      expect(rowsOf(content).map((row) => row.config.serverName)).toEqual(["a", "b"]);
      expect(rowsOf(content)[1]).toEqual(theirs);
      expect(await generate({ servers, rowKind: "server" })).toBe(content);
    });

    it.each(["!!js 'env.CONFIG'", "{ serverName: !!js 'env.NAME', transport: stdio, command: x }"])(
      "leave a name to the user's row whose config a patch replaces with %s",
      async (config) => {
        const content = [
          "- insert:",
          "    - id: mine",
          `      name: "${SERVER}"`,
          "      config: { serverName: a, transport: stdio, command: run }",
          "- id: mine",
          `  config: ${config}`,
          "",
        ].join("\n");
        await writeFileContent(join(testDir, ".dsh", "cordis.patch.yml"), content);
        const logger = createMockLogger();
        const servers = { a: { command: "run" } };
        expect(await generate({ servers, rowKind: "server", logger })).toBe(content);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"mine"'));
      },
    );

    it("are skipped on import with a warning when a patched config has no name", async () => {
      await writeEntries([
        {
          insert: [
            { id: "mcp-a", name: CLIENT, config: stdio("a") },
            { id: "mine", name: SERVER, config: stdio("b") },
          ],
        },
        { id: "mcp-a", config: { command: "x" } },
        { id: "mine", config: null },
      ]);
      const logger = createMockLogger();
      expect((await importServers(logger)).mcpServers).toEqual({});
      expect(logger.warn.mock.calls.map(([message]) => String(message))).toEqual([
        expect.stringMatching(/"mcp-a" because .*no `serverName`.*will remove the row/),
        expect.stringMatching(/"mine" because .*no `serverName`.*stays as it is/),
      ]);
    });

    it("are skipped on import when a patch entry holds a !!js expression", async () => {
      const file = join(testDir, ".dsh", "cordis.patch.yml");
      const row = (id: string, name: string, serverName: string) =>
        `    - { id: ${id}, name: "${name}", config: { serverName: ${serverName}, transport: stdio, command: run } }`;
      await writeFileContent(
        file,
        [
          "- insert:",
          row("mcp-a", CLIENT, "a"),
          row("mine", SERVER, "b"),
          row("rulesync-mcp-c", SERVER, "c"),
          "- { id: mcp-a, disabled: !!js 'env.OFF' }",
          "- { id: mine, disabled: !!js 'env.OFF' }",
          "- { id: rulesync-mcp-c, config: !!js 'env.CONFIG' }",
          "",
        ].join("\n"),
      );
      const logger = createMockLogger();
      expect((await importServers(logger)).mcpServers).toEqual({});
      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      expect(warnings).toEqual([
        expect.stringMatching(/"a" because its `disabled`.*next generate will remove the row/),
        expect.stringMatching(/"b" because its `disabled`.*stays as it is/),
        expect.stringMatching(/"rulesync-mcp-c" because its `config`.*will remove the row/),
      ]);
    });

    describe.each([
      [
        "a manager row",
        (servers: unknown) => [
          { insert: [{ id: "m", name: "@deepseek-ai/dsh-mcp-manager", config: { servers } }] },
        ],
      ],
      [
        "a patch of the profile's manager row",
        (servers: unknown) => [{ id: "mcp-manager", config: { servers } }],
      ],
    ])("with servers in %s", (_label, toEntries) => {
      const remote = (key: string) => ({
        type: "http",
        url: "https://example.com/mcp",
        dshOauth: { credentialKey: key },
      });

      it("do not repeat a name or a credential key of that map", async () => {
        const entries = toEntries({
          on: { transport: "stdio", command: "x" },
          off: { transport: "stdio", command: "x", enabled: false },
          web: {
            transport: "streamable-http",
            url: "https://e.com",
            oauth: { credentialKey: "mcp-client/k" },
          },
        });
        await writeEntries(entries);
        const servers = {
          on: { command: "run" },
          off: { command: "run" },
          b: remote("mcp-client/k"),
          c: remote("mcp-client/other"),
        };
        const logger = createMockLogger();
        const rows = rowsOf(await generate({ servers, rowKind: "server", logger }));
        expect(rows.slice(-3).map((row) => [row.name, row.config.serverName])).toEqual([
          [CLIENT, "off"],
          [CLIENT, "b"],
          [SERVER, "c"],
        ]);
        expect(rows.some((row) => row.config.serverName === "on")).toBe(false);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringMatching(/"on": not writing it, because the `servers` map/),
        );
      });

      it("still write every client row by default", async () => {
        await writeEntries(toEntries({ on: { transport: "stdio", command: "x" } }));
        const logger = createMockLogger();
        const rows = rowsOf(await generate({ servers: { on: { command: "run" } }, logger }));
        expect(rows.at(-1)).toEqual({ id: "mcp-on", name: CLIENT, config: stdio("on") });
        expect(logger.warn).toHaveBeenCalledTimes(1);
      });
    });

    it("replace a client row that has no id", async () => {
      await writeEntries([{ insert: [{ name: CLIENT, config: stdio("a") }] }]);
      const servers = { a: { command: "run" } };
      expect(rowsOf(await generate({ servers, rowKind: "server" }))).toEqual([
        { id: "rulesync-mcp-a", name: SERVER, config: stdio("a") },
      ]);
    });

    it("are imported like client rows, and written back the same", async () => {
      const content = await generate({ servers: SERVERS, rowKind: "server" });
      const imported = await importServers();
      expect(imported.mcpServers).toEqual({
        local: {
          type: "stdio",
          command: "run",
          args: ["-y"],
          env: { TOKEN: "${credential:LOCAL_TOKEN}" },
          cwd: "/work",
          disabled: true,
        },
        remote: { type: "http", url: "https://example.com/mcp", headers: { "X-Team": "a" } },
      });
      expect(imported.dsh.mcpServers).toEqual({
        local: { ...imported.mcpServers.local, toolLoading: "on-demand", expandTemplates: true },
        remote: {
          ...imported.mcpServers.remote,
          reconnect: { enabled: false },
          dshOauth: { credentialKey: "mcp-client/remote", scope: "read" },
        },
      });
      expect(await generate({ servers: imported.dsh.mcpServers, rowKind: "server" })).toBe(content);
    });

    it("are imported whoever wrote them, skipping one dsh refuses", async () => {
      await writeEntries([
        {
          insert: [
            { id: "mcp-server-a", name: SERVER, config: stdio("a") },
            { id: "mcp-server-b", name: SERVER, config: stdio("b", { enabled: false }) },
            { id: "mcp-c", name: CLIENT, config: stdio("c", { command: "client" }) },
            { id: "mcp-server-c", name: SERVER, disabled: true, config: stdio("c") },
            { id: "mcp-d", name: CLIENT, disabled: true, config: stdio("d") },
            { id: "mcp-server-d", name: SERVER, config: stdio("d", { command: "server" }) },
          ],
        },
      ]);
      const logger = createMockLogger();
      expect((await importServers(logger)).mcpServers).toEqual({
        a: { type: "stdio", command: "run" },
        c: { type: "stdio", command: "client" },
        d: { type: "stdio", command: "server" },
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/"b" because it is a server row that sets `enabled`.*stays as it is/),
      );
    });
  });

  it("is never deleted", () => {
    const dshMcp = DshMcp.forDeletion({
      outputRoot: testDir,
      relativeDirPath: ".dsh",
      relativeFilePath: "cordis.patch.yml",
      global: true,
    });
    expect(dshMcp.isDeletable()).toBe(false);
  });
});
