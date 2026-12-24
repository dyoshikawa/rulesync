import { join } from "node:path";

import * as smolToml from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeVibeConfigFragment } from "../../test-utils/vibe-config-fragment.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import { VibeMcp } from "./vibe-mcp.js";

const buildRulesyncMcp = ({
  testDir,
  servers,
}: {
  testDir: string;
  servers: Record<string, Record<string, unknown>>;
}): RulesyncMcp =>
  new RulesyncMcp({
    outputRoot: testDir,
    relativeDirPath: ".rulesync",
    relativeFilePath: "mcp.json",
    fileContent: JSON.stringify({ mcpServers: servers }),
  });

describe("VibeMcp", () => {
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

  it("should export rulesync MCP servers as Vibe mcp_servers and preserve config keys", async () => {
    await ensureDir(join(testDir, ".vibe"));
    await writeFileContent(
      join(testDir, ".vibe", "config.toml"),
      [
        'active_model = "devstral"',
        'enabled_tools = ["read_file"]',
        "",
        "[tools.bash]",
        'permission = "ask"',
      ].join("\n"),
    );

    const rulesyncMcp = new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({
        mcpServers: {
          local: {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            env: { NODE_ENV: "test" },
            startup_timeout_sec: 5,
          },
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer token" },
            api_key_env: "MCP_TOKEN",
            api_key_header: "Authorization",
            api_key_format: "Bearer {token}",
          },
        },
      }),
    });

    const vibeMcp = await VibeMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
    const parsed = smolToml.parse(vibeMcp.getFileContent()) as any;

    expect(parsed.active_model).toBe("devstral");
    expect(parsed.enabled_tools).toEqual(["read_file"]);
    expect(parsed.tools.bash.permission).toBe("ask");
    expect(parsed.mcp_servers).toMatchObject([
      {
        name: "local",
        transport: "stdio",
        command: "node",
        args: ["server.js"],
        env: { NODE_ENV: "test" },
        startup_timeout_sec: 5,
      },
      {
        name: "remote",
        transport: "http",
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer token" },
        api_key_env: "MCP_TOKEN",
        api_key_header: "Authorization",
        api_key_format: "Bearer {token}",
      },
    ]);
  });

  it("should import Vibe mcp_servers into rulesync mcpServers", () => {
    const fileContent = [
      "[[mcp_servers]]",
      'name = "fetch"',
      'transport = "http"',
      'url = "https://example.com/mcp"',
      'headers = { Authorization = "Bearer token" }',
      "tool_timeout_sec = 30",
      "",
      "[[mcp_servers]]",
      'name = "local"',
      'transport = "stdio"',
      'command = "node"',
      'args = ["server.js"]',
      'env = { NODE_ENV = "test" }',
    ].join("\n");

    const vibeMcp = new VibeMcp({
      outputRoot: testDir,
      relativeDirPath: ".vibe",
      relativeFilePath: "config.toml",
      fileContent,
    });

    const rulesyncMcp = vibeMcp.toRulesyncMcp();
    const parsed = JSON.parse(rulesyncMcp.getFileContent());

    expect(parsed.mcpServers).toMatchObject({
      fetch: {
        type: "http",
        transport: "http",
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer token" },
        tool_timeout_sec: 30,
      },
      local: {
        type: "stdio",
        transport: "stdio",
        command: "node",
        args: ["server.js"],
        env: { NODE_ENV: "test" },
      },
    });
  });

  it("should emit stdio cwd and round-trip it on import", async () => {
    const rulesyncMcp = new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({
        mcpServers: {
          local: {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            cwd: "/srv/project",
          },
        },
      }),
    });

    const vibeMcp = await VibeMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
    const parsed = smolToml.parse(vibeMcp.getFileContent()) as any;
    expect(parsed.mcp_servers[0].cwd).toBe("/srv/project");

    // Round-trips back into the canonical schema on import.
    const imported = JSON.parse(vibeMcp.toRulesyncMcp().getFileContent());
    expect(imported.mcpServers.local.cwd).toBe("/srv/project");
  });

  it("should emit a structured auth block and suppress legacy static-auth keys", async () => {
    const rulesyncMcp = new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({
        mcpServers: {
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            // Legacy top-level static-auth keys must not be emitted alongside an
            // explicit `auth` block (upstream rejects the mix).
            headers: { Authorization: "Bearer legacy" },
            api_key_env: "LEGACY_TOKEN",
            auth: {
              type: "oauth",
              scopes: ["read", "write"],
              client_id: "abc123",
              redirect_port: 47823,
            },
          },
        },
      }),
    });

    const vibeMcp = await VibeMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
    const parsed = smolToml.parse(vibeMcp.getFileContent()) as any;
    const server = parsed.mcp_servers[0];

    expect(server.auth).toMatchObject({
      type: "oauth",
      scopes: ["read", "write"],
      client_id: "abc123",
      redirect_port: 47823,
    });
    expect(server.headers).toBeUndefined();
    expect(server.api_key_env).toBeUndefined();

    // The auth block round-trips on import.
    const imported = JSON.parse(vibeMcp.toRulesyncMcp().getFileContent());
    expect(imported.mcpServers.remote.auth.type).toBe("oauth");
  });

  it("should pass through and round-trip a static auth block", async () => {
    const rulesyncMcp = new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({
        mcpServers: {
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            auth: {
              type: "static",
              headers: { "X-Custom": "value" },
              api_key_env: "MCP_TOKEN",
              api_key_header: "Authorization",
              api_key_format: "Bearer {token}",
            },
          },
        },
      }),
    });

    const vibeMcp = await VibeMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
    const parsed = smolToml.parse(vibeMcp.getFileContent()) as any;
    expect(parsed.mcp_servers[0].auth).toMatchObject({
      type: "static",
      api_key_env: "MCP_TOKEN",
    });

    const imported = JSON.parse(vibeMcp.toRulesyncMcp().getFileContent());
    expect(imported.mcpServers.remote.auth).toMatchObject({
      type: "static",
      api_key_env: "MCP_TOKEN",
    });
  });

  it("should not be deletable because config.toml is shared", () => {
    const vibeMcp = VibeMcp.forDeletion({
      outputRoot: testDir,
      relativeDirPath: ".vibe",
      relativeFilePath: "config.toml",
    });

    expect(vibeMcp.isDeletable()).toBe(false);
  });

  it("should preserve the keys a user sets through Vibe's /mcp panel", async () => {
    // `mcp_servers` is replaced as a whole array on each generate, so a toggle
    // the user made in the TUI has to be carried over explicitly.
    await ensureDir(join(testDir, ".vibe"));
    await writeFileContent(
      join(testDir, ".vibe", "config.toml"),
      [
        "[[mcp_servers]]",
        'name = "srv"',
        'transport = "stdio"',
        'command = "node"',
        "disabled = true",
        'disabled_tools = ["danger"]',
        "sampling_enabled = true",
        'prompt = "Use sparingly"',
      ].join("\n"),
    );

    const vibeMcp = await VibeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({ testDir, servers: { srv: { command: "node" } } }),
    });

    const server = (smolToml.parse(vibeMcp.getFileContent()) as any).mcp_servers[0];
    expect(server).toMatchObject({
      name: "srv",
      command: "node",
      disabled: true,
      disabled_tools: ["danger"],
      sampling_enabled: true,
      prompt: "Use sparingly",
    });
  });

  it("should let the rulesync source override a user toggle", async () => {
    await ensureDir(join(testDir, ".vibe"));
    await writeFileContent(
      join(testDir, ".vibe", "config.toml"),
      ["[[mcp_servers]]", 'name = "srv"', 'command = "node"', "disabled = true"].join("\n"),
    );

    const vibeMcp = await VibeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({
        testDir,
        servers: { srv: { command: "node", disabled: false } },
      }),
    });

    const server = (smolToml.parse(vibeMcp.getFileContent()) as any).mcp_servers[0];
    expect(server.disabled).toBe(false);
  });

  it("should map disabled_tools to the canonical disabledTools in both directions", async () => {
    const vibeMcp = await VibeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({
        testDir,
        servers: { srv: { command: "node", disabledTools: ["danger"] } },
      }),
    });

    const server = (smolToml.parse(vibeMcp.getFileContent()) as any).mcp_servers[0];
    expect(server.disabled_tools).toEqual(["danger"]);
    expect(server.disabledTools).toBeUndefined();

    const imported = JSON.parse(vibeMcp.toRulesyncMcp().getFileContent());
    expect(imported.mcpServers.srv.disabledTools).toEqual(["danger"]);
  });

  it("should preserve servers added outside rulesync (vibe mcp add) after the managed entries", async () => {
    await ensureDir(join(testDir, ".vibe"));
    await writeFileContent(
      join(testDir, ".vibe", "config.toml"),
      [
        "[[mcp_servers]]",
        'name = "added-by-vibe-mcp-add"',
        'transport = "streamable_http"',
        'url = "https://example.com/mcp"',
        "",
        "[[mcp_servers]]",
        'name = "managed"',
        'command = "old-command"',
      ].join("\n"),
    );

    const vibeMcp = await VibeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({
        testDir,
        servers: { managed: { command: "node" } },
      }),
    });

    const servers = (smolToml.parse(vibeMcp.getFileContent()) as any).mcp_servers;
    expect(servers.map((server: any) => server.name)).toEqual(["managed", "added-by-vibe-mcp-add"]);
    expect(servers[0].command).toBe("node");
    expect(servers[1].url).toBe("https://example.com/mcp");
  });

  it("should retract an empty mcp_servers instead of writing mcp_servers = [], keeping sibling keys", async () => {
    await ensureDir(join(testDir, ".vibe"));
    await writeFileContent(
      join(testDir, ".vibe", "config.toml"),
      ['active_model = "devstral"', "mcp_servers = []"].join("\n"),
    );

    const vibeMcp = await VibeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({ testDir, servers: {} }),
    });

    expect(smolToml.parse(vibeMcp.getFileContent())).toEqual({ active_model: "devstral" });
  });

  it("should not add mcp_servers to a config.toml that has none when no server is defined", async () => {
    await ensureDir(join(testDir, ".vibe"));
    await writeFileContent(join(testDir, ".vibe", "config.toml"), 'active_model = "devstral"\n');

    const vibeMcp = await VibeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({ testDir, servers: {} }),
    });

    expect(smolToml.parse(vibeMcp.getFileContent())).toEqual({ active_model: "devstral" });
  });

  it("should keep the mcp_servers array when only unmanaged servers remain", async () => {
    await ensureDir(join(testDir, ".vibe"));
    await writeFileContent(
      join(testDir, ".vibe", "config.toml"),
      [
        "[[mcp_servers]]",
        'name = "added-by-vibe-mcp-add"',
        'transport = "streamable_http"',
        'url = "https://example.com/mcp"',
      ].join("\n"),
    );

    const vibeMcp = await VibeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({ testDir, servers: {} }),
    });

    const servers = (smolToml.parse(vibeMcp.getFileContent()) as any).mcp_servers;
    expect(servers.map((server: any) => server.name)).toEqual(["added-by-vibe-mcp-add"]);
  });
});

describe("VibeMcp user config fragments (~/.vibe/config.d, Vibe v3.2.4+)", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  const writeFragment = (fileName: string, lines: string[]): Promise<void> =>
    writeVibeConfigFragment({ homeDir: testDir, fileName, lines });

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
  });

  afterEach(async () => {
    await cleanup();
  });

  it("imports fragment servers in file-name order below config.toml, merged by name", async () => {
    await ensureDir(join(testDir, ".vibe"));
    await writeFileContent(
      join(testDir, ".vibe", "config.toml"),
      ["[[mcp_servers]]", 'name = "shared"', 'transport = "stdio"', 'command = "from-config"'].join(
        "\n",
      ),
    );
    await writeFragment("20-late.toml", [
      "[[mcp_servers]]",
      'name = "fragment"',
      'transport = "stdio"',
      'command = "late"',
    ]);
    await writeFragment("10-early.toml", [
      "[[mcp_servers]]",
      'name = "fragment"',
      'transport = "stdio"',
      'command = "early"',
      "",
      "[[mcp_servers]]",
      'name = "shared"',
      'transport = "stdio"',
      'command = "from-fragment"',
    ]);
    // Skipped by Vibe: hidden, and not `.toml`.
    await writeFragment(".hidden.toml", ["[[mcp_servers]]", 'name = "hidden"', 'command = "x"']);
    await writeFragment("notes.txt", ["[[mcp_servers]]", 'name = "text"', 'command = "x"']);
    const logger = createMockLogger();

    const vibeMcp = await VibeMcp.fromFile({ outputRoot: testDir, global: true, logger });

    const servers = vibeMcp.toRulesyncMcp().getMcpServers();
    expect(Object.keys(servers)).toEqual(["fragment", "shared"]);
    expect(servers.fragment?.command).toBe("late");
    expect(servers.shared?.command).toBe("from-config");
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = String(logger.warn.mock.calls[0]?.[0]);
    expect(message).toContain('"fragment" ("20-late.toml")');
    // config.toml's own `shared` is the one imported, so it is not reported.
    expect(message).not.toContain('"shared"');
  });

  it("imports fragment servers when there is no config.toml", async () => {
    await writeFragment("10-a.toml", ["[[mcp_servers]]", 'name = "fragment"', 'command = "x"']);

    const vibeMcp = await VibeMcp.fromFile({ outputRoot: testDir, global: true });

    expect(Object.keys(vibeMcp.toRulesyncMcp().getMcpServers())).toEqual(["fragment"]);
  });

  it("does not warn about a fragment entry equal to the one generated", async () => {
    await writeFragment("10-a.toml", [
      "[[mcp_servers]]",
      'name = "managed"',
      'command = "same"',
      'transport = "stdio"',
    ]);
    const logger = createMockLogger();

    await VibeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({ testDir, servers: { managed: { command: "same" } } }),
      global: true,
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("does not read fragments in project mode", async () => {
    await writeFragment("10-a.toml", ["[[mcp_servers]]", 'name = "fragment"', 'command = "x"']);

    const vibeMcp = await VibeMcp.fromFile({ outputRoot: testDir });

    expect(vibeMcp.toRulesyncMcp().getMcpServers()).toEqual({});
  });

  it("reports a fragment that is not valid TOML on import", async () => {
    await writeFragment("10-bad.toml", ["[[mcp_servers]"]);

    await expect(VibeMcp.fromFile({ outputRoot: testDir, global: true })).rejects.toThrow(
      /Invalid Vibe config fragment .*10-bad\.toml.*line 1, column/,
    );
  });

  it("does not quote a malformed fragment's lines, which may hold a secret", async () => {
    await writeFragment("10-bad.toml", [
      "[[mcp_servers]]",
      'name = "remote"',
      'headers = { Authorization = "Bearer secret-token" ',
    ]);

    const error = await VibeMcp.fromFile({ outputRoot: testDir, global: true }).catch(
      (caught: unknown) => caught,
    );

    expect(String(error)).toContain("10-bad.toml");
    expect(String(error)).not.toContain("secret-token");
  });

  it("warns on generate about fragment servers rulesync does not declare", async () => {
    await writeFragment("10-a.toml", [
      "[[mcp_servers]]",
      'name = "managed"',
      'command = "old"',
      "",
      "[[mcp_servers]]",
      'name = "leftover"',
      'command = "x"',
    ]);
    const logger = createMockLogger();

    const vibeMcp = await VibeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({ testDir, servers: { managed: { command: "new" } } }),
      global: true,
      logger,
    });

    // Only config.toml is written; the fragment is left alone.
    expect(smolToml.parse(vibeMcp.getFileContent()).mcp_servers).toEqual([
      { name: "managed", transport: "stdio", command: "new" },
    ]);
    const warnings = logger.warn.mock.calls.map(([message]) => String(message));
    expect(warnings).toEqual([
      expect.stringContaining('"leftover" ("10-a.toml") in ~/.vibe/config.d/ are not declared'),
      expect.stringContaining('"managed" ("10-a.toml") in ~/.vibe/config.d/ are also declared'),
    ]);
    expect(warnings[0]).not.toContain('"managed"');
    expect(warnings[1]).not.toContain('"leftover"');
  });

  it("warns instead of failing generate when a fragment cannot be read", async () => {
    await writeFragment("10-bad.toml", ["[[mcp_servers]"]);
    const logger = createMockLogger();

    await VibeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({ testDir, servers: { managed: { command: "new" } } }),
      global: true,
      logger,
    });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Could not read the Vibe config fragments"),
    );
  });
});
