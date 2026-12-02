import { join } from "node:path";

import * as smolToml from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { makiGlobalConfigDir } from "../../constants/maki-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { MakiMcp } from "./maki-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

const buildRulesyncMcp = (mcpServers: Record<string, unknown>): RulesyncMcp =>
  new RulesyncMcp({
    outputRoot: "/mock",
    relativeDirPath: ".rulesync",
    relativeFilePath: "mcp.json",
    fileContent: JSON.stringify({ mcpServers }),
  });

describe("MakiMcp", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  it("should use .maki/mcp.toml and the user mcp.toml, and never delete them", () => {
    expect(MakiMcp.getSettablePaths()).toEqual({
      relativeDirPath: ".maki",
      relativeFilePath: "mcp.toml",
    });
    expect(MakiMcp.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: makiGlobalConfigDir(),
      relativeFilePath: "mcp.toml",
    });
    const params = { outputRoot: testDir, relativeDirPath: ".maki", relativeFilePath: "mcp.toml" };
    expect(MakiMcp.forDeletion(params).isDeletable()).toBe(false);
  });

  it("should write stdio and http servers in Maki's shape", async () => {
    const logger = createMockLogger();
    const mcp = await MakiMcp.fromRulesyncMcp({
      outputRoot: testDir,
      logger,
      rulesyncMcp: buildRulesyncMcp({
        filesystem: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        },
        github: {
          type: "stdio",
          command: ["gh", "mcp-server"],
          env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" },
          disabled: true,
          cwd: "/x",
        },
        analytics: {
          type: "http",
          url: "https://mcp.example.com/mcp",
          headers: { Authorization: "Bearer ${ANALYTICS_TOKEN}" },
        },
        legacy: { type: "sse", url: "https://mcp.example.com/sse" },
        socket: { type: "ws", url: "wss://mcp.example.com" },
        "bad.name": { command: "x" },
        bad__name: { command: "x" },
        my_server: { command: "x" },
        bash: { command: "x" },
        ["x".repeat(65)]: { command: "x" },
        literal: { command: "run", args: ["--token", "${TOKEN}"] },
        "remote-literal": { type: "http", url: "https://mcp.example.com/${TENANT}/mcp" },
      }),
    });

    expect(smolToml.parse(mcp.getFileContent())).toEqual({
      mcp: {
        filesystem: {
          command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        },
        github: {
          command: ["gh", "mcp-server"],
          environment: { GITHUB_TOKEN: "${GITHUB_TOKEN}" },
          enabled: false,
        },
        analytics: {
          url: "https://mcp.example.com/mcp",
          headers: { Authorization: "Bearer ${ANALYTICS_TOKEN}" },
        },
        literal: { command: ["run", "--token", "${TOKEN}"] },
        "remote-literal": { url: "https://mcp.example.com/${TENANT}/mcp" },
      },
    });
    const warnings = logger.warn.mock.calls.map(([message]) => String(message)).join("\n");
    expect(warnings).toContain("legacy");
    expect(warnings).toContain("socket");
    expect(warnings).toContain("bad.name");
    expect(warnings).toContain("bad__name");
    expect(warnings).toContain("my_server");
    expect(warnings).toContain('"bash"');
    expect(warnings).toMatch(/literal.*command holds a \$\{VAR\} reference/);
    expect(warnings).toMatch(/remote-literal.*url holds a \$\{VAR\} reference/);
    expect(warnings).toContain("dropping cwd");
  });

  it("should keep other top-level keys and unmanaged server keys across regenerations", async () => {
    const filePath = join(testDir, ".maki", "mcp.toml");
    await writeFileContent(
      filePath,
      [
        "defer_tools = 30",
        "",
        "[mcp.acme]",
        'url = "https://mcp.acme.example.com/mcp"',
        "timeout = 10000",
        'ca_file = "~/certs/corp-ca.pem"',
        'oauth = { client_id = "acme-client" }',
        "",
        "[mcp.moved]",
        'url = "https://old.example.com/mcp"',
        'oauth = { client_id = "old" }',
        "",
        "[mcp.stale]",
        'command = ["old"]',
        "",
      ].join("\n"),
    );
    const rulesyncMcp = buildRulesyncMcp({
      acme: { type: "http", url: "https://mcp.acme.example.com/mcp" },
      moved: { type: "http", url: "https://new.example.com/mcp" },
    });

    const first = await MakiMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
    await writeFileContent(filePath, first.getFileContent());
    const second = await MakiMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

    expect(second.getFileContent()).toBe(first.getFileContent());
    expect(smolToml.parse(second.getFileContent())).toEqual({
      defer_tools: 30,
      mcp: {
        acme: {
          url: "https://mcp.acme.example.com/mcp",
          timeout: 10000,
          ca_file: "~/certs/corp-ca.pem",
          oauth: { client_id: "acme-client" },
        },
        moved: { url: "https://new.example.com/mcp" },
      },
    });
  });

  it("should drop the mcp table but keep other keys when no server is declared", async () => {
    await writeFileContent(
      join(testDir, ".maki", "mcp.toml"),
      'defer_tools = 5\n\n[mcp.old]\ncommand = ["old"]\n',
    );
    const mcp = await MakiMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({}),
    });
    expect(smolToml.parse(mcp.getFileContent())).toEqual({ defer_tools: 5 });
  });

  it("should refuse to rewrite a file that does not parse", async () => {
    await writeFileContent(join(testDir, ".maki", "mcp.toml"), "[mcp\nbroken");
    await expect(
      MakiMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp: buildRulesyncMcp({}) }),
    ).rejects.toThrow("Failed to parse Maki config");
  });

  it("should import servers without oauth or ca_file", async () => {
    await writeFileContent(
      join(testDir, ".maki", "mcp.toml"),
      [
        "defer_tools = 30",
        "[mcp.filesystem]",
        'command = ["npx", "-y", "pkg", "/tmp"]',
        'environment = { A = "${A}" }',
        "enabled = false",
        "[mcp.acme]",
        'url = "https://mcp.acme.example.com/mcp"',
        'headers = { X = "y" }',
        'oauth = { client_secret = "hidden" }',
        'ca_file = "/certs/ca.pem"',
        "[mcp.empty]",
        "timeout = 1",
      ].join("\n"),
    );
    const mcp = await MakiMcp.fromFile({ outputRoot: testDir });
    expect(mcp.toRulesyncMcp().getMcpServers()).toEqual({
      filesystem: {
        type: "stdio",
        command: "npx",
        args: ["-y", "pkg", "/tmp"],
        env: { A: "${A}" },
        disabled: true,
      },
      acme: { type: "http", url: "https://mcp.acme.example.com/mcp", headers: { X: "y" } },
    });
  });
});
