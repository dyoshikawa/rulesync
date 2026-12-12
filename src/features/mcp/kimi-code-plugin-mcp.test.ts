import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { KimiCodePluginMcp } from "./kimi-code-plugin-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("KimiCodePluginMcp", () => {
  let testDir: string;
  let pluginRoot: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    pluginRoot = join(testDir, "review-tools");
    await ensureDir(pluginRoot);
  });

  afterEach(async () => {
    await cleanup();
  });

  const buildRulesyncMcp = (mcpServers: Record<string, unknown>) =>
    new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({ mcpServers }),
    });

  it("writes mcpServers into an existing kimi.plugin.json and keeps its other keys", async () => {
    const existing = JSON.stringify({
      name: "review-tools",
      skills: "./skills/",
      mcpServers: { stale: { command: "old" } },
    });
    await writeFileContent(join(pluginRoot, "kimi.plugin.json"), existing);

    const mcp = await KimiCodePluginMcp.fromRulesyncMcp({
      outputRoot: pluginRoot,
      rulesyncMcp: buildRulesyncMcp({ finance: { command: "uvx", args: ["kimi-finance-mcp"] } }),
    });
    mcp.setFileContent(existing);

    expect(mcp.getRelativeFilePath()).toBe("kimi.plugin.json");
    expect(JSON.parse(mcp.getFileContent())).toEqual({
      name: "review-tools",
      skills: "./skills/",
      mcpServers: {
        finance: { transport: "stdio", command: "uvx", args: ["kimi-finance-mcp"] },
      },
    });
    expect(mcp.isDeletable()).toBe(false);
  });

  it("writes into .kimi-plugin/plugin.json when only that manifest exists", async () => {
    await writeFileContent(
      join(pluginRoot, ".kimi-plugin", "plugin.json"),
      JSON.stringify({ name: "review-tools" }),
    );

    const mcp = await KimiCodePluginMcp.fromRulesyncMcp({
      outputRoot: pluginRoot,
      rulesyncMcp: buildRulesyncMcp({ docs: { url: "https://example.com/mcp" } }),
    });

    expect(mcp.getRelativeDirPath()).toBe(".kimi-plugin");
    expect(mcp.getRelativeFilePath()).toBe("plugin.json");
  });

  it("creates kimi.plugin.json named after the plugin directory when there is no manifest", async () => {
    const mcp = await KimiCodePluginMcp.fromRulesyncMcp({
      outputRoot: pluginRoot,
      rulesyncMcp: buildRulesyncMcp({ docs: { url: "https://example.com/mcp" } }),
    });

    expect(JSON.parse(mcp.getFileContent())).toEqual({
      name: "review-tools",
      mcpServers: { docs: { transport: "http", url: "https://example.com/mcp" } },
    });
  });

  it("warns instead of naming a new manifest after an invalid plugin id", async () => {
    const root = join(testDir, "review tools");
    await ensureDir(root);
    const logger = createMockLogger();

    const mcp = await KimiCodePluginMcp.fromRulesyncMcp({
      outputRoot: root,
      rulesyncMcp: buildRulesyncMcp({ docs: { url: "https://example.com/mcp" } }),
      logger,
    });

    expect(JSON.parse(mcp.getFileContent())).not.toHaveProperty("name");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"review tools"'));
  });

  it("produces an empty payload, creating no manifest, when there are no servers", async () => {
    const mcp = await KimiCodePluginMcp.fromRulesyncMcp({
      outputRoot: pluginRoot,
      rulesyncMcp: buildRulesyncMcp({}),
    });

    expect(JSON.parse(mcp.getFileContent())).toEqual({});
    expect(mcp.shouldSkipCreationWhenPayloadEmpty()).toBe(true);
  });

  it("removes mcpServers from an existing manifest when there are no servers", async () => {
    const existing = JSON.stringify({ name: "review-tools", mcpServers: { a: { command: "a" } } });
    await writeFileContent(join(pluginRoot, "kimi.plugin.json"), existing);

    const mcp = await KimiCodePluginMcp.fromRulesyncMcp({
      outputRoot: pluginRoot,
      rulesyncMcp: buildRulesyncMcp({}),
    });
    mcp.setFileContent(existing);

    expect(JSON.parse(mcp.getFileContent())).toEqual({ name: "review-tools" });
  });

  it("warns about a stdio cwd outside the plugin root, which Kimi ignores", async () => {
    const logger = createMockLogger();

    await KimiCodePluginMcp.fromRulesyncMcp({
      outputRoot: pluginRoot,
      rulesyncMcp: buildRulesyncMcp({
        inside: { command: "./bin/server", cwd: "./bin" },
        outside: { command: "server", cwd: "/opt/server" },
      }),
      logger,
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"outside"'));
  });

  it("skips a server without connection fields with a warning, since a plugin has no user server to override", async () => {
    const logger = createMockLogger();

    const mcp = await KimiCodePluginMcp.fromRulesyncMcp({
      outputRoot: pluginRoot,
      rulesyncMcp: buildRulesyncMcp({
        github: { disabled: true },
        finance: { command: "uvx", args: ["kimi-finance-mcp"] },
      }),
      logger,
    });

    expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
      finance: { transport: "stdio", command: "uvx", args: ["kimi-finance-mcp"] },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      'Kimi Code MCP: skipping "github" because it has no command or url; an entry without connection fields is only accepted as a partial override in a project-level mcp.json.',
    );
  });

  it("imports the manifest's mcpServers", async () => {
    await writeFileContent(
      join(pluginRoot, "kimi.plugin.json"),
      JSON.stringify({
        name: "review-tools",
        mcpServers: { finance: { transport: "stdio", command: "uvx", enabled: false } },
      }),
    );

    const mcp = await KimiCodePluginMcp.fromFile({ outputRoot: pluginRoot });
    const imported = JSON.parse(mcp.toRulesyncMcp().getFileContent());

    expect(imported.mcpServers).toEqual({
      finance: { type: "stdio", command: "uvx", disabled: true },
    });
  });
});

describe("KimiCodePluginMcp edge cases", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  it("fails to load, so import skips, when the plugin has no manifest", async () => {
    await expect(KimiCodePluginMcp.fromFile({ outputRoot: testDir })).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("prefers kimi.plugin.json when both manifests exist", async () => {
    await writeFileContent(join(testDir, "kimi.plugin.json"), JSON.stringify({ name: "a" }));
    await writeFileContent(
      join(testDir, ".kimi-plugin", "plugin.json"),
      JSON.stringify({ name: "b" }),
    );

    const mcp = await KimiCodePluginMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: { docs: { url: "https://example.com" } } }),
      }),
    });

    expect(mcp.getRelativeDirPath()).toBe(".");
    expect(mcp.getRelativeFilePath()).toBe("kimi.plugin.json");
  });

  it("warns about a ./ cwd that leaves the plugin root", async () => {
    const logger = createMockLogger();

    await KimiCodePluginMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { escape: { command: "server", cwd: "./../shared" } },
        }),
      }),
      logger,
    });

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"escape"'));
  });

  it("keeps the manifest when its last key is removed", () => {
    expect(
      new KimiCodePluginMcp({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "kimi.plugin.json",
        fileContent: "{}",
      }).shouldRemoveWhenLeftEmpty(),
    ).toBe(false);
  });
});
