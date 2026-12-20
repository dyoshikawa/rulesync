import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, readFileContent, writeFileContent } from "../../utils/file.js";
import { ensureCodexcliPluginManifests } from "./codexcli-plugin-manifest.js";

const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";

describe("ensureCodexcliPluginManifests", () => {
  it("writes an Agent Plugins 1.0.0 manifest named after the plugin directory", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const pluginRoot = join(testDir, "review-tools");
      await ensureDir(pluginRoot);
      const logger = createMockLogger();

      const result = await ensureCodexcliPluginManifests({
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
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  it("declares hooks/hooks.json in the com.openai extension when this run generates it", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const pluginRoot = join(testDir, "review-tools");
      await ensureDir(pluginRoot);
      const logger = createMockLogger();

      // Nothing is on disk yet, as under --dry-run or --check.
      await ensureCodexcliPluginManifests({
        outputRoots: [pluginRoot],
        generatedHooksFilePaths: [join(pluginRoot, "hooks", "hooks.json")],
        dryRun: false,
        logger,
      });

      expect(JSON.parse(await readFileContent(join(pluginRoot, "plugin.json")))).toEqual({
        $schema: PLUGIN_SCHEMA,
        name: "review-tools",
        extensions: { "com.openai": { hooks: "./hooks/hooks.json" } },
      });
    } finally {
      await cleanup();
    }
  });

  it("does not declare a hooks file this run does not generate, even when one is on disk", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const pluginRoot = join(testDir, "review-tools");
      await writeFileContent(join(pluginRoot, "hooks", "hooks.json"), '{"hooks":{}}');
      const logger = createMockLogger();

      await ensureCodexcliPluginManifests({
        outputRoots: [pluginRoot],
        generatedHooksFilePaths: [join(testDir, "other", "hooks", "hooks.json")],
        dryRun: false,
        logger,
      });

      expect(JSON.parse(await readFileContent(join(pluginRoot, "plugin.json")))).toEqual({
        $schema: PLUGIN_SCHEMA,
        name: "review-tools",
      });
    } finally {
      await cleanup();
    }
  });

  it("falls back to the hooks file on disk when the run does not generate hooks", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const pluginRoot = join(testDir, "review-tools");
      await writeFileContent(join(pluginRoot, "hooks", "hooks.json"), '{"hooks":{}}');
      const logger = createMockLogger();

      await ensureCodexcliPluginManifests({ outputRoots: [pluginRoot], dryRun: false, logger });

      expect(JSON.parse(await readFileContent(join(pluginRoot, "plugin.json"))).extensions).toEqual(
        { "com.openai": { hooks: "./hooks/hooks.json" } },
      );
    } finally {
      await cleanup();
    }
  });

  it.each([
    ["the path", "./hooks/hooks.json"],
    ["an array holding the path", ["./hooks/other.json", "./hooks/hooks.json"]],
  ])(
    "leaves an existing manifest that declares %s untouched without warnings",
    async (_label, hooks) => {
      const { testDir, cleanup } = await setupTestDirectory();
      try {
        const content = JSON.stringify({
          $schema: PLUGIN_SCHEMA,
          name: "x",
          extensions: { "com.openai": { hooks } },
        });
        await writeFileContent(join(testDir, "plugin.json"), content);
        const logger = createMockLogger();

        const result = await ensureCodexcliPluginManifests({
          outputRoots: [testDir],
          generatedHooksFilePaths: [join(testDir, "hooks", "hooks.json")],
          dryRun: false,
          logger,
        });

        expect(result.count).toBe(0);
        expect(await readFileContent(join(testDir, "plugin.json"))).toBe(content);
        expect(logger.warn).not.toHaveBeenCalled();
      } finally {
        await cleanup();
      }
    },
  );

  it.each([
    ["no extension", undefined],
    ["a path without ./", "hooks/hooks.json"],
    ["another path", "./other/hooks.json"],
    ["an empty array", []],
    ["an inline hooks object", { hooks: { SessionStart: [] } }],
  ])(
    "warns when an existing manifest declares %s instead of the generated hooks",
    async (_label, hooks) => {
      const { testDir, cleanup } = await setupTestDirectory();
      try {
        const content = JSON.stringify({
          $schema: PLUGIN_SCHEMA,
          name: "x",
          ...(hooks !== undefined && { extensions: { "com.openai": { hooks } } }),
        });
        await writeFileContent(join(testDir, "plugin.json"), content);
        const logger = createMockLogger();

        await ensureCodexcliPluginManifests({
          outputRoots: [testDir],
          generatedHooksFilePaths: [join(testDir, "hooks", "hooks.json")],
          dryRun: false,
          logger,
        });

        expect(await readFileContent(join(testDir, "plugin.json"))).toBe(content);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("so Codex does not run"));
      } finally {
        await cleanup();
      }
    },
  );

  it("warns when an existing manifest declares hooks the run no longer generates", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const content = JSON.stringify({
        $schema: PLUGIN_SCHEMA,
        name: "x",
        extensions: { "com.openai": { hooks: "./hooks/hooks.json" } },
      });
      await writeFileContent(join(testDir, "plugin.json"), content);
      const logger = createMockLogger();

      await ensureCodexcliPluginManifests({
        outputRoots: [testDir],
        generatedHooksFilePaths: [],
        dryRun: false,
        logger,
      });

      expect(await readFileContent(join(testDir, "plugin.json"))).toBe(content);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("but the plugin has no hooks file there"),
      );
    } finally {
      await cleanup();
    }
  });

  it("warns that Codex keeps running a stale hooks file the run no longer generates", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const content = JSON.stringify({
        $schema: PLUGIN_SCHEMA,
        name: "x",
        extensions: { "com.openai": { hooks: "./hooks/hooks.json" } },
      });
      await writeFileContent(join(testDir, "plugin.json"), content);
      const staleHooks =
        '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"x"}]}]}}';
      await writeFileContent(join(testDir, "hooks", "hooks.json"), staleHooks);
      const logger = createMockLogger();

      await ensureCodexcliPluginManifests({
        outputRoots: [testDir],
        generatedHooksFilePaths: [],
        dryRun: false,
        logger,
      });

      expect(await readFileContent(join(testDir, "plugin.json"))).toBe(content);
      expect(await readFileContent(join(testDir, "hooks", "hooks.json"))).toBe(staleHooks);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const message = String(logger.warn.mock.calls[0]?.[0]);
      expect(message).toContain("this run generates no hooks file there");
      expect(message).toContain("so Codex keeps running the hooks in it");
      expect(message).toContain("regenerate hooks, or delete the file and remove the declaration");
      expect(message).not.toContain("has no hooks file there");
    } finally {
      await cleanup();
    }
  });

  it.each([
    ["--dry-run", true],
    ["a real run", false],
  ])("says what --delete does to a stale hooks file under %s", async (_label, dryRun) => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const content = JSON.stringify({
        $schema: PLUGIN_SCHEMA,
        name: "x",
        extensions: { "com.openai": { hooks: "./hooks/hooks.json" } },
      });
      await writeFileContent(join(testDir, "plugin.json"), content);
      // A real `--delete` run has already swept the stale file by the time
      // the manifest is checked; a preview leaves it on disk.
      if (dryRun) {
        await writeFileContent(join(testDir, "hooks", "hooks.json"), '{"hooks":{}}');
      }
      const logger = createMockLogger();

      await ensureCodexcliPluginManifests({
        outputRoots: [testDir],
        generatedHooksFilePaths: [],
        deleteOrphans: true,
        dryRun,
        logger,
      });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      const message = String(logger.warn.mock.calls[0]?.[0]);
      expect(message).not.toContain("Codex keeps running");
      if (dryRun) {
        expect(message).toContain(
          "--delete removes it unless another target writes the same path or the hooks source fails to load",
        );
        expect(message).toContain("Codex then reports the missing hooks file");
      } else {
        expect(message).toContain("has no hooks file there, so Codex reports the missing");
      }
    } finally {
      await cleanup();
    }
  });

  it("warns that Codex ignores a manifest without the Agent Plugins schema", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      await writeFileContent(join(testDir, "plugin.json"), JSON.stringify({ name: "x" }));
      const logger = createMockLogger();

      await ensureCodexcliPluginManifests({ outputRoots: [testDir], dryRun: false, logger });

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Codex ignores it"));
    } finally {
      await cleanup();
    }
  });

  it("warns that Codex rejects a manifest of another Agent Plugins version", async () => {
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

      await ensureCodexcliPluginManifests({ outputRoots: [testDir], dryRun: false, logger });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("which Codex does not support"),
      );
    } finally {
      await cleanup();
    }
  });
});
