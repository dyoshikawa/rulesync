import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, fileExists, readFileContent, writeFileContent } from "../../utils/file.js";
import { ModelsProcessor } from "./models-processor.js";
import {
  OpencodeModels,
  toOpencodeDefault,
  toOpencodeV1ApiKey,
  toOpencodeV1Providers,
  toOpencodeV2Package,
  toOpencodeV2Providers,
} from "./opencode-models.js";
import { Opencodev1Models } from "./opencodev1-models.js";
import {
  forTargetModelConfig,
  RulesyncModels,
  RulesyncModelsFileSchema,
} from "./rulesync-models.js";

const SOURCE = {
  providers: {
    local: {
      name: "Local models",
      npm: "@ai-sdk/openai-compatible",
      api: "http://127.0.0.1:5678/v1",
      env: ["LOCAL_MODELS_KEY"],
      models: {
        "qwen3-coder": {
          id: "ollama/qwen3-coder:30b",
          name: "Qwen3 Coder 30B",
          limit: { context: 131072, output: 16384 },
          tool_call: true,
          reasoning: false,
          modalities: { input: ["text"], output: ["text"] },
        },
      },
    },
  },
  default: { provider: "local", model: "qwen3-coder" },
  opencodev1: { default: { provider: "opencode-go", model: "glm-5.3" } },
};

function rulesyncModels(outputRoot: string, source: unknown = SOURCE): RulesyncModels {
  return new RulesyncModels({
    outputRoot,
    relativeDirPath: ".rulesync",
    relativeFilePath: "models.jsonc",
    fileContent: JSON.stringify(source),
  });
}

describe("models", () => {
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

  describe("RulesyncModels", () => {
    it("accepts a models.dev-shaped source file and rejects bad shapes", () => {
      expect(RulesyncModelsFileSchema.safeParse(SOURCE).success).toBe(true);
      expect(
        RulesyncModelsFileSchema.safeParse({
          providers: { local: { models: { m: { id: "m", limit: { context: "lots" } } } } },
        }).success,
      ).toBe(false);
      expect(RulesyncModelsFileSchema.safeParse({ default: { provider: "x" } }).success).toBe(
        false,
      );
    });

    it("rejects a source file with prototype pollution keys", () => {
      expect(
        () =>
          new RulesyncModels({
            outputRoot: testDir,
            relativeDirPath: ".rulesync",
            relativeFilePath: "models.jsonc",
            fileContent: '{"providers":{"__proto__":{"models":{}}}}',
            validate: true,
          }),
      ).toThrow();
    });

    it("resolves the tool-scoped override block", () => {
      const config = RulesyncModelsFileSchema.parse({
        ...SOURCE,
        opencode: {
          providers: { local: { name: "Override", models: {} } },
        },
      });
      expect(forTargetModelConfig({ config, toolTarget: "opencodev1" }).default).toEqual({
        provider: "opencode-go",
        model: "glm-5.3",
      });
      const opencode = forTargetModelConfig({ config, toolTarget: "opencode" });
      expect(opencode.default).toEqual(SOURCE.default);
      // A provider named in the block replaces the shared one wholesale.
      expect(opencode.providers.local).toEqual({ name: "Override", models: {} });
    });
  });

  describe("OpenCode V2 mapping", () => {
    it("maps providers to the native V2 shape with env names, never a key", () => {
      const out = toOpencodeV2Providers(SOURCE.providers);
      expect(out).toEqual({
        local: {
          name: "Local models",
          env: ["LOCAL_MODELS_KEY"],
          package: "aisdk:@ai-sdk/openai-compatible",
          settings: { baseURL: "http://127.0.0.1:5678/v1" },
          models: {
            "qwen3-coder": {
              modelID: "ollama/qwen3-coder:30b",
              name: "Qwen3 Coder 30B",
              capabilities: {
                tools: true,
                input: ["text"],
                output: ["text"],
                reasoning: { supported: false },
              },
              limit: { context: 131072, output: 16384 },
            },
          },
        },
      });
    });

    it("prefixes only AI SDK packages", () => {
      expect(toOpencodeV2Package("@ai-sdk/openai")).toBe("aisdk:@ai-sdk/openai");
      expect(toOpencodeV2Package("@acme/opencode-provider")).toBe("@acme/opencode-provider");
      expect(toOpencodeV2Package(undefined)).toBeUndefined();
    });

    it("omits modelID when the model id matches its key", () => {
      const out = toOpencodeV2Providers({ p: { models: { m: { id: "m" } } } });
      expect(out.p?.models).toEqual({ m: {} });
    });

    it("joins the default as <provider>/<model>", () => {
      expect(toOpencodeDefault(SOURCE.default)).toBe("local/qwen3-coder");
      expect(toOpencodeDefault(undefined)).toBeUndefined();
    });

    it("patches only providers/model and keeps every other key", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ mcp: { a: {} }, provider: { legacy: {} }, model: "old/x" }),
      );
      const toolModels = await OpencodeModels.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModels(testDir),
        logger: createMockLogger(),
      });
      expect(toolModels.getRelativeFilePath()).toBe("opencode.json");
      const written = JSON.parse(toolModels.getFileContent());
      expect(written.mcp).toEqual({ a: {} });
      // The V1 map is not the V2 writer's to remove.
      expect(written.provider).toEqual({ legacy: {} });
      expect(written.model).toBe("local/qwen3-coder");
      expect(written.providers.local.env).toEqual(["LOCAL_MODELS_KEY"]);
      expect(JSON.stringify(written)).not.toContain("apiKey");
    });

    it("retracts the default model and empty providers when the source declares none", async () => {
      await writeFileContent(
        join(testDir, "opencode.jsonc"),
        JSON.stringify({ theme: "dark", providers: { old: {} }, model: "old/x" }),
      );
      const toolModels = await OpencodeModels.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModels(testDir, { providers: {} }),
        logger: createMockLogger(),
      });
      expect(toolModels.getRelativeFilePath()).toBe("opencode.jsonc");
      expect(JSON.parse(toolModels.getFileContent())).toEqual({ theme: "dark" });
    });

    it("writes the global config under ~/.config/opencode", () => {
      expect(OpencodeModels.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: join(".config", "opencode"),
        relativeFilePath: "opencode.json",
      });
      expect(OpencodeModels.getSettablePaths()).toEqual({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
      });
    });

    it("is never deletable", () => {
      expect(
        OpencodeModels.forDeletion({
          outputRoot: testDir,
          relativeDirPath: ".",
          relativeFilePath: "opencode.json",
        }).isDeletable(),
      ).toBe(false);
    });

    it("round-trips V2 and V1 provider maps back into the canonical source", async () => {
      await writeFileContent(
        join(testDir, "opencode.jsonc"),
        JSON.stringify({
          providers: {
            local: {
              name: "Local models",
              env: ["LOCAL_MODELS_KEY"],
              package: "aisdk:@ai-sdk/openai-compatible",
              settings: { baseURL: "http://127.0.0.1:5678/v1" },
              models: {
                "qwen3-coder": {
                  modelID: "ollama/qwen3-coder:30b",
                  capabilities: { tools: true, input: ["text"], reasoning: { supported: true } },
                  limit: { context: 131072, output: 16384 },
                },
              },
            },
          },
          provider: {
            legacy: {
              npm: "@ai-sdk/openai",
              options: { baseURL: "https://legacy.example/v1", apiKey: "{env:LEGACY_KEY}" },
              models: { m: { tool_call: false } },
            },
            literal: { options: { apiKey: "sk-literal-secret" } },
          },
          model: "local/qwen3-coder#high",
        }),
      );
      const toolModels = await OpencodeModels.fromFile({ outputRoot: testDir });
      expect(toolModels.hasModelsContent()).toBe(true);
      const json = toolModels.toRulesyncModels().getJson();
      expect(json.providers.local).toEqual({
        name: "Local models",
        api: "http://127.0.0.1:5678/v1",
        env: ["LOCAL_MODELS_KEY"],
        npm: "@ai-sdk/openai-compatible",
        models: {
          "qwen3-coder": {
            id: "ollama/qwen3-coder:30b",
            limit: { context: 131072, output: 16384 },
            tool_call: true,
            reasoning: true,
            modalities: { input: ["text"] },
          },
        },
      });
      expect(json.providers.legacy).toEqual({
        api: "https://legacy.example/v1",
        env: ["LEGACY_KEY"],
        npm: "@ai-sdk/openai",
        models: { m: { id: "m", tool_call: false } },
      });
      // A literal key is never carried into the source file.
      expect(json.providers.literal).toEqual({});
      expect(JSON.stringify(json)).not.toContain("sk-literal-secret");
      expect(json.default).toEqual({ provider: "local", model: "qwen3-coder" });
    });

    it("reports no models content for an unrelated config", async () => {
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ theme: "dark" }));
      const toolModels = await OpencodeModels.fromFile({ outputRoot: testDir });
      expect(toolModels.hasModelsContent()).toBe(false);
    });
  });

  describe("OpenCode V1 mapping", () => {
    it("maps providers with {env:VAR} keys and never a literal key", () => {
      const out = toOpencodeV1Providers(SOURCE.providers);
      expect(out.local).toEqual({
        npm: "@ai-sdk/openai-compatible",
        name: "Local models",
        options: { baseURL: "http://127.0.0.1:5678/v1", apiKey: "{env:LOCAL_MODELS_KEY}" },
        models: {
          "qwen3-coder": {
            id: "ollama/qwen3-coder:30b",
            name: "Qwen3 Coder 30B",
            limit: { context: 131072, output: 16384 },
            tool_call: true,
            reasoning: false,
            modalities: { input: ["text"], output: ["text"] },
          },
        },
      });
      expect(toOpencodeV1ApiKey(undefined)).toBeUndefined();
      expect(toOpencodeV1ApiKey([])).toBeUndefined();
    });

    it("writes the V1 provider map and the opencodev1 default", async () => {
      const toolModels = await Opencodev1Models.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModels(testDir),
        logger: createMockLogger(),
      });
      // No existing file: the preferred JSONC spelling is created.
      expect(toolModels.getRelativeFilePath()).toBe("opencode.jsonc");
      const written = JSON.parse(toolModels.getFileContent());
      expect(written.providers).toBeUndefined();
      expect(written.provider.local.options.apiKey).toBe("{env:LOCAL_MODELS_KEY}");
      expect(written.model).toBe("opencode-go/glm-5.3");
    });
  });

  describe("ModelsProcessor", () => {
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
      await writeFileContent(join(testDir, ".rulesync", "models.jsonc"), JSON.stringify(SOURCE));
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

    it("supports both OpenCode generations and rejects other targets", () => {
      expect(ModelsProcessor.getToolTargets({ global: true })).toEqual(["opencode", "opencodev1"]);
      expect(ModelsProcessor.getToolTargets()).toEqual(["opencode", "opencodev1"]);
      expect(
        () => new ModelsProcessor({ toolTarget: "cursor", logger: createMockLogger() }),
      ).toThrow(/Invalid tool target for ModelsProcessor/);
    });
  });
});
