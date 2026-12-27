import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { MODELS_SOURCE } from "../../test-utils/models-fixtures.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, fileExists, readFileContent, writeFileContent } from "../../utils/file.js";
import { ModelsProcessor } from "./models-processor.js";
import { OpencodeModels } from "./opencode-models.js";

describe("ModelsProcessor", () => {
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

  it("loads nothing without a source file", async () => {
    const logger = createMockLogger();
    const processor = new ModelsProcessor({
      outputRoot: testDir,
      inputRoots: [join(testDir, ".rulesync")],
      toolTarget: "opencode",
      logger,
    });
    expect(await processor.loadRulesyncFiles()).toEqual([]);
    expect(processor.hasRulesyncSourceLoadFailure()).toBe(false);
  });

  it("records a malformed source file as a load failure", async () => {
    await ensureDir(join(testDir, ".rulesync"));
    await writeFileContent(
      join(testDir, ".rulesync", "models.jsonc"),
      JSON.stringify({ providers: "nope" }),
    );
    const processor = new ModelsProcessor({
      outputRoot: testDir,
      inputRoots: [join(testDir, ".rulesync")],
      toolTarget: "opencode",
      logger: createMockLogger(),
    });
    expect(await processor.loadRulesyncFiles()).toEqual([]);
    expect(processor.hasRulesyncSourceLoadFailure()).toBe(true);
  });

  it("generates opencode.jsonc from the source file", async () => {
    await ensureDir(join(testDir, ".rulesync"));
    await writeFileContent(
      join(testDir, ".rulesync", "models.jsonc"),
      JSON.stringify(MODELS_SOURCE),
    );
    const processor = new ModelsProcessor({
      outputRoot: testDir,
      inputRoots: [join(testDir, ".rulesync")],
      toolTarget: "opencode",
      logger: createMockLogger(),
    });
    const toolFiles = await processor.convertRulesyncFilesToToolFiles(
      await processor.loadRulesyncFiles(),
    );
    expect(toolFiles[0]).toBeInstanceOf(OpencodeModels);
    expect((await processor.writeAiFiles(toolFiles)).count).toBe(1);
    const written = JSON.parse(await readFileContent(join(testDir, "opencode.jsonc")));
    expect(written.model).toBe("local/qwen3-coder");
    expect(written.providers.local.settings.baseURL).toBe("http://127.0.0.1:5678/v1");
  });

  it("warns when a target other than opencode gets a provider with `discovery`", async () => {
    await ensureDir(join(testDir, ".rulesync"));
    await writeFileContent(
      join(testDir, ".rulesync", "models.jsonc"),
      JSON.stringify({
        providers: {
          gw: {
            api: "https://gw.example/v1",
            npm: "@ai-sdk/openai-compatible",
            discovery: { format: "openai" },
          },
        },
      }),
    );
    const logger = createMockLogger();
    const processor = new ModelsProcessor({
      outputRoot: testDir,
      inputRoots: [join(testDir, ".rulesync")],
      toolTarget: "qwencode",
      logger,
    });
    await processor.convertRulesyncFilesToToolFiles(await processor.loadRulesyncFiles());
    const warnings = vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
    expect(
      warnings.some(
        (message) =>
          message.includes('provider "gw" sets `discovery`') &&
          message.includes("the `qwencode` target ignores it"),
      ),
    ).toBe(true);
  });

  it("imports opencode.json back through the processor", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ providers: { local: { settings: { baseURL: "http://x/v1" } } } }),
    );
    const processor = new ModelsProcessor({
      outputRoot: testDir,
      toolTarget: "opencode",
      logger: createMockLogger(),
    });
    const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(
      await processor.loadToolFiles(),
    );
    expect(rulesyncFiles).toHaveLength(1);
    expect(rulesyncFiles[0]?.getRelativePathFromCwd()).toBe(join(".rulesync", "models.jsonc"));
  });

  it("imports nothing from a config without providers or a default", async () => {
    await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ theme: "dark" }));
    const processor = new ModelsProcessor({
      outputRoot: testDir,
      toolTarget: "opencode",
      logger: createMockLogger(),
    });
    expect(
      await processor.convertToolFilesToRulesyncFiles(await processor.loadToolFiles()),
    ).toEqual([]);
    expect(await fileExists(join(testDir, ".rulesync", "models.jsonc"))).toBe(false);
  });

  it("supports both OpenCode generations, Factory Droid, Junie and Qwen Code in both scopes, Goose, Hermes Agent and Pi globally, and rejects other targets", () => {
    expect(ModelsProcessor.getToolTargets({ global: true })).toEqual([
      "factorydroid",
      "goose",
      "hermesagent",
      "junie",
      "opencode",
      "opencodev1",
      "pi",
      "qwencode",
    ]);
    expect(ModelsProcessor.getToolTargets()).toEqual([
      "factorydroid",
      "junie",
      "opencode",
      "opencodev1",
      "qwencode",
    ]);
    expect(() => new ModelsProcessor({ toolTarget: "cursor", logger: createMockLogger() })).toThrow(
      /Invalid tool target for ModelsProcessor/,
    );
  });
});
