import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, fileExists, readFileContent, writeFileContent } from "../../utils/file.js";
import {
  COPILOTCLI_PLUGIN_MANIFEST_SCHEMA_URL,
  ensureCopilotcliPluginManifests,
  resolveCopilotcliPluginMcpSchemaUrl,
} from "./copilotcli-plugin-manifest.js";

describe("ensureCopilotcliPluginManifests", () => {
  it("writes an Agent Plugins manifest named after the plugin directory when none exists", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const pluginRoot = join(testDir, "review-tools");
      await ensureDir(pluginRoot);

      const result = await ensureCopilotcliPluginManifests({
        outputRoots: [pluginRoot],
        dryRun: false,
        logger: createMockLogger(),
      });

      expect(result).toEqual({
        count: 1,
        paths: ["plugin.json"],
        hasDiff: true,
        sourceLoadFailed: false,
      });
      expect(JSON.parse(await readFileContent(join(pluginRoot, "plugin.json")))).toEqual({
        $schema: COPILOTCLI_PLUGIN_MANIFEST_SCHEMA_URL,
        name: "review-tools",
      });
    } finally {
      await cleanup();
    }
  });

  it("normalizes the directory name and warns", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const pluginRoot = join(testDir, "My_Tools");
      await ensureDir(pluginRoot);
      const logger = createMockLogger();

      await ensureCopilotcliPluginManifests({ outputRoots: [pluginRoot], dryRun: false, logger });

      expect(JSON.parse(await readFileContent(join(pluginRoot, "plugin.json"))).name).toBe(
        "my-tools",
      );
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"my-tools"'));
    } finally {
      await cleanup();
    }
  });

  it("writes nothing when no valid name can be derived", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const pluginRoot = join(testDir, "a+b");
      await ensureDir(pluginRoot);
      const logger = createMockLogger();

      const result = await ensureCopilotcliPluginManifests({
        outputRoots: [pluginRoot],
        dryRun: false,
        logger,
      });

      expect(result.count).toBe(0);
      expect(await fileExists(join(pluginRoot, "plugin.json"))).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Cannot derive"));
    } finally {
      await cleanup();
    }
  });

  it("leaves an existing Agent Plugins manifest untouched without warnings", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const pluginRoot = join(testDir, "review-tools");
      const existing = JSON.stringify({
        $schema: COPILOTCLI_PLUGIN_MANIFEST_SCHEMA_URL,
        name: "custom",
        description: "Hand-authored",
      });
      await writeFileContent(join(pluginRoot, "plugin.json"), existing);
      const logger = createMockLogger();

      const result = await ensureCopilotcliPluginManifests({
        outputRoots: [pluginRoot],
        dryRun: false,
        logger,
      });

      expect(result).toEqual({ count: 0, paths: [], hasDiff: false, sourceLoadFailed: false });
      expect(await readFileContent(join(pluginRoot, "plugin.json"))).toBe(existing);
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  it("warns about an existing legacy manifest without rewriting it", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const pluginRoot = join(testDir, "review-tools");
      const existing = '{ "name": "review-tools" }';
      await writeFileContent(join(pluginRoot, "plugin.json"), existing);
      const logger = createMockLogger();

      await ensureCopilotcliPluginManifests({ outputRoots: [pluginRoot], dryRun: false, logger });

      expect(await readFileContent(join(pluginRoot, "plugin.json"))).toBe(existing);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("legacy plugin"));
    } finally {
      await cleanup();
    }
  });

  it("warns that a manifest with an unsupported Agent Plugins version is rejected", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const pluginRoot = join(testDir, "review-tools");
      const existing = JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/9.0.0/plugin.schema.json",
        name: "review-tools",
      });
      await writeFileContent(join(pluginRoot, "plugin.json"), existing);
      const logger = createMockLogger();

      await ensureCopilotcliPluginManifests({ outputRoots: [pluginRoot], dryRun: false, logger });

      expect(await readFileContent(join(pluginRoot, "plugin.json"))).toBe(existing);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("rejects the plugin"));
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("legacy plugin"));
    } finally {
      await cleanup();
    }
  });

  it("accepts a 1.1.0 manifest without a warning", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const pluginRoot = join(testDir, "review-tools");
      await writeFileContent(
        join(pluginRoot, "plugin.json"),
        JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
          name: "review-tools",
        }),
      );
      const logger = createMockLogger();

      await ensureCopilotcliPluginManifests({ outputRoots: [pluginRoot], dryRun: false, logger });

      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  it("warns about a manifest with a byte order mark without rewriting it", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const pluginRoot = join(testDir, "review-tools");
      const content = `\uFEFF${JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name: "review-tools",
      })}`;
      await writeFileContent(join(pluginRoot, "plugin.json"), content);
      const logger = createMockLogger();

      await ensureCopilotcliPluginManifests({ outputRoots: [pluginRoot], dryRun: false, logger });

      expect(await readFileContent(join(pluginRoot, "plugin.json"))).toBe(content);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("byte order mark"));
    } finally {
      await cleanup();
    }
  });

  it("warns about an unparseable manifest without rewriting it", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const pluginRoot = join(testDir, "review-tools");
      await writeFileContent(join(pluginRoot, "plugin.json"), "{ broken");
      const logger = createMockLogger();

      await ensureCopilotcliPluginManifests({ outputRoots: [pluginRoot], dryRun: false, logger });

      expect(await readFileContent(join(pluginRoot, "plugin.json"))).toBe("{ broken");
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("not a JSON object"));
    } finally {
      await cleanup();
    }
  });

  it("warns when two output roots name the same plugin", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const first = join(testDir, "a", "my-tools");
      const second = join(testDir, "b", "My_Tools");
      await ensureDir(first);
      await ensureDir(second);
      const logger = createMockLogger();

      await ensureCopilotcliPluginManifests({
        outputRoots: [first, second],
        dryRun: false,
        logger,
      });

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("both name the plugin"));
    } finally {
      await cleanup();
    }
  });

  it("writes nothing in dry-run mode but reports the manifest", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const pluginRoot = join(testDir, "review-tools");
      await ensureDir(pluginRoot);

      const result = await ensureCopilotcliPluginManifests({
        outputRoots: [pluginRoot],
        dryRun: true,
        logger: createMockLogger(),
      });

      expect(result.count).toBe(1);
      expect(await fileExists(join(pluginRoot, "plugin.json"))).toBe(false);
    } finally {
      await cleanup();
    }
  });
});

describe("resolveCopilotcliPluginMcpSchemaUrl", () => {
  it("defaults to the 1.0.0 mcp schema without a manifest", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      expect(await resolveCopilotcliPluginMcpSchemaUrl(testDir)).toBe(
        "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      );
    } finally {
      await cleanup();
    }
  });

  it("follows a 1.1.0 manifest", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      await writeFileContent(
        join(testDir, "plugin.json"),
        JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
          name: "x",
        }),
      );
      expect(await resolveCopilotcliPluginMcpSchemaUrl(testDir)).toBe(
        "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
      );
    } finally {
      await cleanup();
    }
  });

  it("falls back to the 1.0.0 mcp schema for an unsupported version", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      await writeFileContent(
        join(testDir, "plugin.json"),
        JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/9.0.0/plugin.schema.json",
          name: "x",
        }),
      );
      expect(await resolveCopilotcliPluginMcpSchemaUrl(testDir)).toBe(
        "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      );
    } finally {
      await cleanup();
    }
  });
});
