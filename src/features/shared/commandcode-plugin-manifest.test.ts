import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, readFileContent, writeFileContent } from "../../utils/file.js";
import { ensureCommandcodePluginManifests } from "./commandcode-plugin-manifest.js";

const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";

describe("ensureCommandcodePluginManifests", () => {
  it("writes an Agent Plugins 1.0.0 manifest named after the plugin directory", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const pluginRoot = join(testDir, "Review_Tools");
      await ensureDir(pluginRoot);
      const logger = createMockLogger();

      const result = await ensureCommandcodePluginManifests({
        outputRoots: [pluginRoot],
        dryRun: false,
        logger,
      });

      expect(result).toEqual({
        count: 1,
        paths: ["plugin.json"],
        hasDiff: true,
        sourceLoadFailed: false,
      });
      expect(JSON.parse(await readFileContent(join(pluginRoot, "plugin.json")))).toEqual({
        $schema: PLUGIN_SCHEMA,
        name: "review-tools",
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("The Command Code plugin directory"),
      );
    } finally {
      await cleanup();
    }
  });

  it("leaves an existing 1.0.0 manifest untouched without warnings", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const content = JSON.stringify({ $schema: PLUGIN_SCHEMA, name: "x", version: "1.2.3" });
      await writeFileContent(join(testDir, "plugin.json"), content);
      const logger = createMockLogger();

      const result = await ensureCommandcodePluginManifests({
        outputRoots: [testDir],
        dryRun: false,
        logger,
      });

      expect(result.count).toBe(0);
      expect(await readFileContent(join(testDir, "plugin.json"))).toBe(content);
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  it("warns that Command Code refuses a manifest without the Agent Plugins schema", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      await writeFileContent(join(testDir, "plugin.json"), JSON.stringify({ name: "x" }));
      const logger = createMockLogger();

      await ensureCommandcodePluginManifests({ outputRoots: [testDir], dryRun: false, logger });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Command Code refuses the plugin"),
      );
    } finally {
      await cleanup();
    }
  });

  it("warns that Command Code rejects a manifest of another Agent Plugins version", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      await writeFileContent(
        join(testDir, "plugin.json"),
        JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
          name: "x",
        }),
      );
      const logger = createMockLogger();

      await ensureCommandcodePluginManifests({ outputRoots: [testDir], dryRun: false, logger });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("which Command Code does not support"),
      );
    } finally {
      await cleanup();
    }
  });
});
