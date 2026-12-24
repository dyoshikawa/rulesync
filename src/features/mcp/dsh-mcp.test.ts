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
