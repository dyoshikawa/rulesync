import { join } from "node:path";

import { load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { McpProcessor } from "./mcp-processor.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import { WarpfactoryMcp } from "./warpfactory-mcp.js";

const FACTORY_YAML = `schemaVersion: v1alpha1
name: payments
repositories:
  - owner: acme
    name: payments-service
workerDefaults:
  model: auto
mcpServers:
  linear:
    warpId: linear
  old:
    command: old-server
`;

describe("WarpfactoryMcp", () => {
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

  const factoryYamlPath = () => join(testDir, "factory", "factory.yaml");

  const buildRulesyncMcp = (mcpServers: Record<string, unknown>): RulesyncMcp =>
    new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({ mcpServers }),
    });

  const documentOf = (mcp: WarpfactoryMcp): Record<string, unknown> =>
    load(mcp.getFileContent()) as Record<string, unknown>;

  it("should point to factory/factory.yaml and be a project-only target", () => {
    expect(WarpfactoryMcp.getSettablePaths()).toEqual({
      relativeDirPath: "factory",
      relativeFilePath: "factory.yaml",
    });
    expect(McpProcessor.getToolTargets()).toContain("warpfactory");
    expect(McpProcessor.getToolTargets({ global: true })).not.toContain("warpfactory");
  });

  it("should never delete or create factory.yaml", () => {
    const mcp = WarpfactoryMcp.forDeletion({
      outputRoot: testDir,
      relativeDirPath: "factory",
      relativeFilePath: "factory.yaml",
    });
    expect(mcp.isDeletable()).toBe(false);
    expect(mcp.shouldSkipCreationWhenPayloadEmpty()).toBe(true);
    expect(mcp.shouldRemoveWhenLeftEmpty()).toBe(false);
  });

  it("should write stdio and url servers into mcpServers and keep the other keys", async () => {
    await writeFileContent(factoryYamlPath(), FACTORY_YAML);

    const mcp = await WarpfactoryMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({
        dbt: {
          type: "stdio",
          command: "uvx",
          args: ["dbt-mcp"],
          env: { DBT_SERVICE_TOKEN: "{{DBT_SERVICE_TOKEN}}" },
        },
        git: { command: ["uvx", "mcp-server-git"] },
        internal: {
          type: "http",
          url: "https://mcp.internal.example/mcp",
          headers: { Authorization: "Bearer {{INTERNAL_MCP_TOKEN}}" },
        },
      }),
    });

    const document = documentOf(mcp);
    expect(document.schemaVersion).toBe("v1alpha1");
    expect(document.name).toBe("payments");
    expect(document.repositories).toEqual([{ owner: "acme", name: "payments-service" }]);
    expect(document.workerDefaults).toEqual({ model: "auto" });
    // The Warp-managed server is carried over; the stale stdio one is replaced.
    expect(document.mcpServers).toEqual({
      linear: { warpId: "linear" },
      dbt: {
        command: "uvx",
        args: ["dbt-mcp"],
        env: { DBT_SERVICE_TOKEN: "{{DBT_SERVICE_TOKEN}}" },
      },
      git: { command: "uvx", args: ["mcp-server-git"] },
      internal: {
        url: "https://mcp.internal.example/mcp",
        headers: { Authorization: "Bearer {{INTERNAL_MCP_TOKEN}}" },
      },
    });
  });

  it("should replace a warpId entry when a rulesync server has the same name", async () => {
    await writeFileContent(factoryYamlPath(), FACTORY_YAML);

    const mcp = await WarpfactoryMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({ linear: { url: "https://mcp.linear.app/mcp" } }),
    });

    expect(documentOf(mcp).mcpServers).toEqual({
      linear: { url: "https://mcp.linear.app/mcp" },
    });
  });

  it("should keep every undeclared server with preserveUnowned", async () => {
    await writeFileContent(factoryYamlPath(), FACTORY_YAML);

    const mcp = await WarpfactoryMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({ git: { command: "uvx", args: ["mcp-server-git"] } }),
      preserveUnowned: true,
    });

    expect(documentOf(mcp).mcpServers).toEqual({
      linear: { warpId: "linear" },
      old: { command: "old-server" },
      git: { command: "uvx", args: ["mcp-server-git"] },
    });
  });

  it("should retract mcpServers when nothing is left to write", async () => {
    await writeFileContent(
      factoryYamlPath(),
      "schemaVersion: v1alpha1\nname: payments\nrepositories: []\nmcpServers:\n  old:\n    command: old-server\n",
    );

    const mcp = await WarpfactoryMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({}),
    });

    expect(documentOf(mcp)).toEqual({
      schemaVersion: "v1alpha1",
      name: "payments",
      repositories: [],
    });
  });

  it.each([
    ["one reference", "extends: platform/org-defaults\n", 1],
    ["a list", "extends: [platform/org-defaults]\n", 1],
    ["no extends", "", 0],
    [
      "servers of its own",
      "extends: platform/org-defaults\nmcpServers:\n  a:\n    command: a\n",
      0,
    ],
  ])(
    "should warn when it adds mcpServers beside inherited settings (%s)",
    async (_, extra, warnings) => {
      const base = "schemaVersion: v1alpha1\nname: payments\nrepositories: []\n";
      await writeFileContent(factoryYamlPath(), base + extra);
      const logger = createMockLogger();
      const generate = () =>
        WarpfactoryMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: buildRulesyncMcp({ docs: { command: "docs-server" } }),
          logger,
        });
      const mcp = await generate();

      expect(documentOf(mcp).mcpServers).toEqual({ docs: { command: "docs-server" } });
      expect(logger.warn).toHaveBeenCalledTimes(warnings);
      if (warnings > 0) {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringMatching(/adding mcpServers .*`extends`.* replaces the whole inherited/),
        );
      }

      // The key is the file's own from now on.
      await writeFileContent(factoryYamlPath(), mcp.getFileContent());
      await generate();
      expect(logger.warn).toHaveBeenCalledTimes(warnings);
    },
  );

  it("should not warn about inherited settings when no server is written", async () => {
    await writeFileContent(factoryYamlPath(), "name: payments\nextends: platform/org-defaults\n");
    const logger = createMockLogger();
    await WarpfactoryMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({}),
      logger,
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should not write factory.yaml when it does not exist, with a warning", async () => {
    const logger = createMockLogger();

    const mcp = await WarpfactoryMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({ git: { command: "uvx" } }),
      logger,
    });

    expect(mcp.getFileContent()).toBe("");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("does not exist"));
  });

  it("should not warn about a missing factory.yaml when there is no server", async () => {
    const logger = createMockLogger();

    await WarpfactoryMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({}),
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should skip servers a factory cannot express and drop unsupported keys", async () => {
    await writeFileContent(factoryYamlPath(), FACTORY_YAML);
    const logger = createMockLogger();

    const mcp = await WarpfactoryMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({
        off: { command: "off-server", disabled: true },
        socket: { url: "wss://example.com/mcp" },
        both: { command: "both-server", url: "https://example.com/mcp" },
        tuned: { command: "tuned-server", cwd: "./api", timeout: 30 },
      }),
      logger,
    });

    expect(documentOf(mcp).mcpServers).toEqual({
      linear: { warpId: "linear" },
      both: { command: "both-server" },
      tuned: { command: "tuned-server" },
    });
    const warnings = logger.warn.mock.calls.map(([message]) => String(message));
    expect(warnings.some((message) => message.includes('"off"'))).toBe(true);
    expect(warnings.some((message) => message.includes("not an http or https URL"))).toBe(true);
    expect(warnings.some((message) => message.includes("both a command and a url"))).toBe(true);
    expect(warnings.some((message) => message.includes('"cwd", "timeout"'))).toBe(true);
  });

  it("should warn about env and header values that are not secret placeholders, without the value", async () => {
    await writeFileContent(factoryYamlPath(), FACTORY_YAML);
    const logger = createMockLogger();

    await WarpfactoryMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({
        gh: {
          command: "gh-mcp",
          env: { GITHUB_TOKEN: "ghp_plain_secret_value", SAFE: "{{GH_TOKEN}}" },
        },
        api: {
          url: "https://mcp.example.com/mcp",
          headers: { Authorization: "Bearer ${API_TOKEN}", "X-Key": "{{API_KEY}}" },
        },
      }),
      logger,
    });

    const warnings = logger.warn.mock.calls.map(([message]) => String(message));
    expect(warnings).toHaveLength(2);
    expect(warnings.some((m) => m.includes('env "GITHUB_TOKEN"') && m.includes('"gh"'))).toBe(true);
    expect(
      warnings.some((m) => m.includes('headers "Authorization"') && m.includes("does not expand")),
    ).toBe(true);
    for (const message of warnings) {
      expect(message).not.toContain("ghp_plain_secret_value");
      expect(message).not.toContain("${API_TOKEN}");
    }
  });

  it("should accept an auth scheme word before a placeholder but not a literal beside one", async () => {
    await writeFileContent(factoryYamlPath(), FACTORY_YAML);
    const logger = createMockLogger();

    await WarpfactoryMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({
        api: {
          url: "https://mcp.example.com/mcp",
          headers: {
            Authorization: "Bearer {{API_TOKEN}}",
            "Proxy-Authorization": "basic {{PROXY_CREDENTIALS}}",
            "X-Token": "Token {{X_TOKEN}}",
            "X-Mixed": "Bearer sk-plain {{SUFFIX}}",
            "X-Scheme-Only": "Bearer",
          },
        },
      }),
      logger,
    });

    const warnings = logger.warn.mock.calls.map(([message]) => String(message));
    expect(warnings).toHaveLength(2);
    expect(warnings.some((m) => m.includes('headers "X-Mixed"'))).toBe(true);
    expect(warnings.some((m) => m.includes('headers "X-Scheme-Only"'))).toBe(true);
  });

  it("should keep a warpId entry when the same-named source server is skipped", async () => {
    await writeFileContent(factoryYamlPath(), FACTORY_YAML);

    const mcp = await WarpfactoryMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: buildRulesyncMcp({ linear: { command: "linear-mcp", disabled: true } }),
      logger: createMockLogger(),
    });

    expect(documentOf(mcp).mcpServers).toEqual({ linear: { warpId: "linear" } });
  });

  it("should not import an entry with warpId even when it also sets a command", async () => {
    await writeFileContent(
      factoryYamlPath(),
      "schemaVersion: v1alpha1\nname: payments\nrepositories: []\nmcpServers:\n  mixed:\n    warpId: abc\n    command: run-me\n",
    );
    const logger = createMockLogger();
    const mcp = await WarpfactoryMcp.fromFile({ outputRoot: testDir, logger });

    expect(mcp.toRulesyncMcp().getJson().mcpServers).toEqual({});
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Warp-managed server"));
  });

  it("should refuse to rewrite a factory.yaml whose root is not a mapping", async () => {
    await writeFileContent(factoryYamlPath(), "- not\n- a mapping\n");

    await expect(
      WarpfactoryMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({ git: { command: "uvx" } }),
      }),
    ).rejects.toThrow();
  });

  it("should import stdio and url servers and leave warpId servers out", async () => {
    await writeFileContent(
      factoryYamlPath(),
      `${FACTORY_YAML}  remote:\n    url: https://mcp.example.com/mcp\n    headers:\n      Authorization: Bearer {{TOKEN}}\n`,
    );
    const mcp = await WarpfactoryMcp.fromFile({ outputRoot: testDir });

    const json = mcp.toRulesyncMcp().getJson();
    expect(json.mcpServers).toEqual({
      old: { command: "old-server" },
      remote: {
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer {{TOKEN}}" },
      },
    });
  });
});
