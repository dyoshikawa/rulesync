import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import {
  CREDENTIAL_BASE_URLS,
  expectRefusedBaseUrlWarnings,
  MODELS_SOURCE,
  rulesyncModelsFixture,
  warnedMessages,
} from "../../test-utils/models-fixtures.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { readFileContent, writeFileContent } from "../../utils/file.js";
import { ModelsProcessor } from "./models-processor.js";
import { PiModels, PiModelsSettings, toPiDefault, toPiProviders } from "./pi-models.js";

describe("Pi models mapping", () => {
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

  it("maps providers to Pi's shape with a ${VAR} reference, never a key", () => {
    expect(toPiProviders({ providers: MODELS_SOURCE.providers })).toEqual({
      local: {
        name: "Local models",
        baseUrl: "http://127.0.0.1:5678/v1",
        api: "openai-completions",
        apiKey: "${LOCAL_MODELS_KEY}",
        models: [
          {
            id: "ollama/qwen3-coder:30b",
            name: "Qwen3 Coder 30B",
            reasoning: false,
            input: ["text"],
            contextWindow: 131072,
            maxTokens: 16384,
          },
        ],
      },
    });
  });

  it("writes cost only with all four prices and keeps only text and image input", () => {
    const out = toPiProviders({
      providers: {
        p: {
          models: {
            full: {
              id: "full",
              cost: { input: 1, output: 2, cache_read: 0.1, cache_write: 1.5 },
              modalities: { input: ["text", "image", "pdf"] },
            },
            partial: { id: "partial", cost: { input: 1, output: 2 } },
          },
        },
      },
    });
    expect(out.p?.models).toEqual([
      {
        id: "full",
        input: ["text", "image"],
        cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.5 },
      },
      { id: "partial" },
    ]);
  });

  it("warns and writes no api for a package without a Pi equivalent", () => {
    const logger = createMockLogger();
    const out = toPiProviders({
      providers: { b: { npm: "@ai-sdk/amazon-bedrock", api: "https://example.com" } },
      logger,
    });
    expect(out.b).toEqual({ baseUrl: "https://example.com" });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("@ai-sdk/amazon-bedrock"));
  });

  it("resolves a declared model key to its id for defaultModel", () => {
    expect(
      toPiDefault({
        defaultValue: { provider: "local", model: "qwen3-coder" },
        providers: MODELS_SOURCE.providers,
      }),
    ).toEqual({ defaultProvider: "local", defaultModel: "ollama/qwen3-coder:30b" });
    expect(
      toPiDefault({
        defaultValue: { provider: "anthropic", model: "claude-sonnet-5" },
        providers: MODELS_SOURCE.providers,
      }),
    ).toEqual({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-5" });
  });

  it("generates models.json keeping other keys, and the default in settings.json", async () => {
    await writeFileContent(
      join(testDir, ".pi", "agent", "models.json"),
      JSON.stringify({ $schema: "pinned", providers: { stale: { baseUrl: "x" } } }),
    );
    await writeFileContent(
      join(testDir, ".pi", "agent", "settings.json"),
      JSON.stringify({ theme: "dark", defaultTools: ["read"] }),
    );
    const processor = new ModelsProcessor({
      outputRoot: testDir,
      toolTarget: "pi",
      global: true,
      logger: createMockLogger(),
    });
    const files = await processor.convertRulesyncFilesToToolFiles([rulesyncModelsFixture(testDir)]);
    expect(files).toHaveLength(2);
    const [models, settings] = files;
    expect(models).toBeInstanceOf(PiModels);
    expect(settings).toBeInstanceOf(PiModelsSettings);

    const modelsJson = JSON.parse(models!.getFileContent());
    expect(modelsJson.$schema).toBe("pinned");
    expect(Object.keys(modelsJson.providers)).toEqual(["local"]);

    expect(JSON.parse(settings!.getFileContent())).toEqual({
      theme: "dark",
      defaultTools: ["read"],
      defaultProvider: "local",
      defaultModel: "ollama/qwen3-coder:30b",
    });
  });

  it("writes an empty providers map with Pi's $schema and leaves settings alone without a default", async () => {
    const processor = new ModelsProcessor({
      outputRoot: testDir,
      toolTarget: "pi",
      global: true,
      logger: createMockLogger(),
    });
    const files = await processor.convertRulesyncFilesToToolFiles([
      rulesyncModelsFixture(testDir, { providers: {} }),
    ]);
    expect(files).toHaveLength(1);
    expect(JSON.parse(files[0]!.getFileContent())).toEqual({
      $schema: "https://pi.dev/schemas/models.schema.json",
      providers: {},
    });
  });

  it("uses the pi override block", async () => {
    const processor = new ModelsProcessor({
      outputRoot: testDir,
      toolTarget: "pi",
      global: true,
      logger: createMockLogger(),
    });
    const files = await processor.convertRulesyncFilesToToolFiles([
      rulesyncModelsFixture(testDir, {
        ...MODELS_SOURCE,
        pi: { default: { provider: "openai", model: "gpt-6" } },
      }),
    ]);
    const settings = JSON.parse(files[1]!.getFileContent());
    expect(settings).toEqual({ defaultProvider: "openai", defaultModel: "gpt-6" });
  });

  it("imports models.json and the settings default, never a literal key", async () => {
    await writeFileContent(
      join(testDir, ".pi", "agent", "models.json"),
      // Pi strips comments from models.json.
      `// local endpoints
{
  "providers": {
    "ollama": {
      "baseUrl": "http://localhost:11434/v1",
      "api": "openai-completions",
      "apiKey": "$OLLAMA_KEY",
      "models": [{ "id": "qwen2.5-coder:7b", "contextWindow": 32768, "input": ["text", "image"],
        "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 } }]
    },
    "proxy": { "baseUrl": "https://proxy.example.com/v1", "apiKey": "sk-literal" },
    "cmd": { "apiKey": "!pass show key", "api": "custom-api" }
  }
}`,
    );
    await writeFileContent(
      join(testDir, ".pi", "agent", "settings.json"),
      JSON.stringify({ defaultProvider: "ollama", defaultModel: "qwen2.5-coder:7b" }),
    );
    const logger = createMockLogger();
    const toolModels = await PiModels.fromFile({ outputRoot: testDir, global: true, logger });
    expect(toolModels.hasModelsContent()).toBe(true);
    expect(toolModels.toRulesyncModels().getJson()).toEqual({
      providers: {
        ollama: {
          api: "http://localhost:11434/v1",
          env: ["OLLAMA_KEY"],
          npm: "@ai-sdk/openai-compatible",
          models: {
            "qwen2.5-coder:7b": {
              id: "qwen2.5-coder:7b",
              modalities: { input: ["text", "image"] },
              limit: { context: 32768 },
              cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
            },
          },
        },
        proxy: { api: "https://proxy.example.com/v1" },
      },
      default: { provider: "ollama", model: "qwen2.5-coder:7b" },
    });
  });

  it("reads ${VAR} references and reports no content for an empty config", async () => {
    await writeFileContent(
      join(testDir, ".pi", "agent", "models.json"),
      JSON.stringify({ providers: { p: { apiKey: "${P_KEY}" } } }),
    );
    const toolModels = await PiModels.fromFile({ outputRoot: testDir, global: true });
    expect(toolModels.toRulesyncModels().getJson().providers.p?.env).toEqual(["P_KEY"]);

    const empty = await PiModels.fromFile({ outputRoot: join(testDir, "none"), global: true });
    expect(empty.hasModelsContent()).toBe(false);
  });

  it.each(Object.entries(CREDENTIAL_BASE_URLS))(
    "does not import a provider whose baseUrl has %s, which may hold a key",
    async (_, baseUrl) => {
      await writeFileContent(
        join(testDir, ".pi", "agent", "models.json"),
        JSON.stringify({
          providers: {
            corp: {
              baseUrl,
              api: "openai-completions",
              apiKey: "$CORP_KEY",
              models: [{ id: "m1" }],
            },
            local: { baseUrl: "http://localhost:11434/v1", apiKey: "$LOCAL_KEY" },
          },
        }),
      );
      await writeFileContent(
        join(testDir, ".pi", "agent", "settings.json"),
        JSON.stringify({ defaultProvider: "corp", defaultModel: "m1" }),
      );
      const logger = createMockLogger();

      const json = (await PiModels.fromFile({ outputRoot: testDir, global: true, logger }))
        .toRulesyncModels()
        .getJson();

      expect(json.providers).toEqual({
        local: { api: "http://localhost:11434/v1", env: ["LOCAL_KEY"] },
      });
      expect(json.default).toBeUndefined();
      expect(JSON.stringify(json)).not.toContain("LITERAL");
      expectRefusedBaseUrlWarnings({ messages: warnedMessages(logger), providerIds: ["corp"] });
      expect(warnedMessages(logger)).toContain(
        `Pi models: the default model names provider "corp", which is skipped for its base URL, so the default is not imported or converted either.`,
      );
    },
  );

  it("imports a baseUrl whose query value is a `$VAR` reference", async () => {
    await writeFileContent(
      join(testDir, ".pi", "agent", "models.json"),
      JSON.stringify({
        providers: { gw: { baseUrl: "https://gw.example.com/v1?key=$GW_KEY" } },
      }),
    );
    const logger = createMockLogger();

    const json = (await PiModels.fromFile({ outputRoot: testDir, global: true, logger }))
      .toRulesyncModels()
      .getJson();

    expect(json.providers).toEqual({ gw: { api: "https://gw.example.com/v1?key=$GW_KEY" } });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("is global-only", () => {
    expect(ModelsProcessor.getToolTargets()).not.toContain("pi");
    expect(ModelsProcessor.getToolTargets({ global: true })).toContain("pi");
  });

  it("round-trips through generate output", async () => {
    const processor = new ModelsProcessor({
      outputRoot: testDir,
      toolTarget: "pi",
      global: true,
      logger: createMockLogger(),
    });
    const files = await processor.convertRulesyncFilesToToolFiles([rulesyncModelsFixture(testDir)]);
    for (const file of files) {
      await writeFileContent(file.getFilePath(), file.getFileContent());
    }
    expect(
      JSON.parse(await readFileContent(join(testDir, ".pi", "agent", "models.json"))).providers
        .local.apiKey,
    ).toBe("${LOCAL_MODELS_KEY}");
    const imported = (await PiModels.fromFile({ outputRoot: testDir, global: true }))
      .toRulesyncModels()
      .getJson();
    expect(imported.default).toEqual({ provider: "local", model: "ollama/qwen3-coder:30b" });
    expect(imported.providers.local?.models?.["ollama/qwen3-coder:30b"]?.limit).toEqual({
      context: 131072,
      output: 16384,
    });
  });
  it("warns about dropped keys and skips an entry with nothing to import", async () => {
    await writeFileContent(
      join(testDir, ".pi", "agent", "models.json"),
      JSON.stringify({
        providers: {
          literal: { baseUrl: "https://example.com", apiKey: "sk-literal" },
          cmd: { apiKey: "!pass show key", api: "custom-api" },
        },
      }),
    );
    const logger = createMockLogger();
    const toolModels = await PiModels.fromFile({ outputRoot: testDir, global: true, logger });
    expect(toolModels.toRulesyncModels().getJson().providers).toEqual({
      literal: { api: "https://example.com" },
    });
    const warnings = vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
    expect(warnings.some((m) => m.includes('"literal"') && m.includes("apiKey"))).toBe(true);
    expect(warnings.some((m) => m.includes('"custom-api"'))).toBe(true);
    expect(warnings.some((m) => m.includes('"cmd"') && m.includes("skipped"))).toBe(true);
  });

  it("skips providers and models Pi would reject, and empty strings", () => {
    const logger = createMockLogger();
    const out = toPiProviders({
      providers: {
        empty: { name: "Empty" },
        blank: {
          name: "",
          api: "",
          env: ["K"],
          models: { m: { id: "" }, n: { id: "n", name: "" } },
        },
      },
      logger,
    });
    expect(out).toEqual({ blank: { apiKey: "${K}", models: [{ id: "n" }] } });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('provider "empty"'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('model "m"'));
  });

  it("warns when generate removes or replaces hand-written providers", async () => {
    await writeFileContent(
      join(testDir, ".pi", "agent", "models.json"),
      JSON.stringify({
        providers: {
          mine: { baseUrl: "https://mine.example.com" },
          local: { baseUrl: "http://127.0.0.1:5678/v1", headers: { "X-Key": "v" } },
        },
      }),
    );
    const logger = createMockLogger();
    await PiModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir),
      global: true,
      logger,
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("removing provider(s)"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("replacing provider(s)"));
  });

  it("refuses to overwrite an unparseable models.json", async () => {
    await writeFileContent(join(testDir, ".pi", "agent", "models.json"), "{ providers: [");
    await expect(
      PiModels.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir),
        global: true,
        logger: createMockLogger(),
      }),
    ).rejects.toThrow();
  });

  it("does not warn about replaced providers on an unchanged second generate", async () => {
    const first = await PiModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir),
      global: true,
      logger: createMockLogger(),
    });
    await writeFileContent(first.getFilePath(), first.getFileContent());
    const logger = createMockLogger();
    await PiModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir),
      global: true,
      logger,
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  describe("image and classifier models", () => {
    const CLASSIFIER = {
      type: "classifier",
      id: "gemma4",
      api: "openai-decisions",
      contextWindow: 32768,
    };
    const IMAGE = { type: "image", id: "img-1", api: "openrouter-images" };
    const OVERRIDES = {
      imageModelOverrides: { "img-2": { name: "Two" } },
      classifierModelOverrides: { "jev-latest": { name: "Jev" } },
    };
    const writeModels = async (providers: Record<string, unknown>) =>
      await writeFileContent(
        join(testDir, ".pi", "agent", "models.json"),
        JSON.stringify({ providers }),
      );
    const generate = async (json?: Parameters<typeof rulesyncModelsFixture>[1]) => {
      const logger = createMockLogger();
      const file = await PiModels.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir, json),
        global: true,
        logger,
      });
      return { file, providers: JSON.parse(file.getFileContent()).providers, logger };
    };

    it("imports only the chat model of an id shared with a classifier, with a warning", async () => {
      await writeModels({
        home: {
          baseUrl: "http://localhost:4000/v1",
          models: [
            { id: "gemma4", type: "chat", contextWindow: 128000, reasoning: true },
            CLASSIFIER,
            IMAGE,
          ],
        },
      });
      const logger = createMockLogger();
      const json = (await PiModels.fromFile({ outputRoot: testDir, global: true, logger }))
        .toRulesyncModels()
        .getJson();

      expect(json.providers.home?.models).toEqual({
        gemma4: { id: "gemma4", reasoning: true, limit: { context: 128000 } },
      });
      expect(warnedMessages(logger)).toEqual([
        expect.stringContaining('"gemma4" ("classifier"), "img-1" ("image")'),
      ]);
    });

    it("keeps them and their overrides on generate, and is stable on the second run", async () => {
      await writeModels({
        local: {
          baseUrl: "http://127.0.0.1:5678/v1",
          headers: { "X-Key": "v" },
          models: [IMAGE, { id: "stale-chat" }, CLASSIFIER],
          ...OVERRIDES,
        },
      });
      const { file, providers } = await generate();

      expect(providers.local.models).toEqual([
        expect.objectContaining({ id: "ollama/qwen3-coder:30b" }),
        IMAGE,
        CLASSIFIER,
      ]);
      expect(providers.local).toMatchObject({ ...OVERRIDES, apiKey: "${LOCAL_MODELS_KEY}" });
      expect(providers.local.headers).toBeUndefined();

      await writeFileContent(file.getFilePath(), file.getFileContent());
      const second = await generate();
      expect(second.file.getFileContent()).toBe(file.getFileContent());
      expect(second.logger.warn).not.toHaveBeenCalled();
    });

    it("keeps an undeclared provider that holds them, without its chat models", async () => {
      await writeModels({
        images: { baseUrl: "https://img.example.com", models: [IMAGE, { id: "chat" }] },
        overrides: OVERRIDES,
        gone: { baseUrl: "https://gone.example.com", models: [{ id: "chat" }] },
      });
      const { providers, logger } = await generate({ providers: {} });

      expect(providers).toEqual({
        images: { baseUrl: "https://img.example.com", models: [IMAGE] },
        overrides: OVERRIDES,
      });
      expect(warnedMessages(logger)).toEqual([
        expect.stringMatching(/removing provider\(s\) .*: gone\.$/),
        expect.stringMatching(/removing the chat models of provider\(s\) .*: images\.$/),
      ]);
    });

    it("does not write a source model of another type as a chat model", () => {
      const logger = createMockLogger();
      const out = toPiProviders({
        providers: { p: { api: "https://x.example.com", models: { "img-1": IMAGE } } },
        logger,
      });
      expect(out.p?.models).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('its type is "image"'));
    });
  });
});
