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
import { fileExists, readFileContent, writeFileContent } from "../../utils/file.js";
import {
  GooseCustomProvider,
  GooseModels,
  mergeGooseProvider,
  toGooseProvider,
} from "./goose-models.js";
import { ModelsProcessor } from "./models-processor.js";

const CONFIG_PATH = join(".config", "goose", "config.yaml");

// `local` is a provider Goose ships, so the Goose tests use another ID.
const GOOSE_SOURCE = {
  providers: { my_local: MODELS_SOURCE.providers.local },
  default: { provider: "my_local", model: "qwen3-coder" },
};
const PROVIDERS_DIR = join(".config", "goose", "custom_providers");

describe("Goose models mapping", () => {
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

  it("maps a provider to a Goose custom provider that names its key's variable", () => {
    expect(toGooseProvider({ id: "my_local", provider: MODELS_SOURCE.providers.local })).toEqual({
      name: "my_local",
      engine: "openai",
      display_name: "Local models",
      api_key_env: "LOCAL_MODELS_KEY",
      base_url: "http://127.0.0.1:5678/v1",
      models: [
        {
          name: "ollama/qwen3-coder:30b",
          context_limit: 131072,
          reasoning: false,
          supports_vision: false,
        },
      ],
      requires_auth: true,
    });
  });

  it("converts per-million prices to Goose's per-token prices only with input and output", () => {
    const entry = toGooseProvider({
      id: "p",
      provider: {
        api: "https://example.com/v1",
        npm: "@ai-sdk/anthropic",
        models: {
          priced: { id: "priced", cost: { input: 3, output: 15, cache_read: 0.3 } },
          partial: { id: "partial", cost: { input: 3 } },
        },
      },
    });
    expect(entry?.engine).toBe("anthropic");
    expect(entry?.models).toEqual([
      {
        name: "priced",
        input_token_cost: 0.000003,
        output_token_cost: 0.000015,
        cache_read_token_cost: 3e-7,
      },
      { name: "partial" },
    ]);
  });

  it("writes no credential requirement without env, and skips providers Goose cannot load", () => {
    expect(toGooseProvider({ id: "open", provider: { api: "http://x/v1" } })).toMatchObject({
      api_key_env: "",
      requires_auth: false,
      engine: "openai",
    });
    const logger = createMockLogger();
    expect(toGooseProvider({ id: "no-url", provider: { env: ["K"] }, logger })).toBeUndefined();
    expect(
      toGooseProvider({ id: "g", provider: { api: "http://x", npm: "@ai-sdk/google" }, logger }),
    ).toBeUndefined();
    expect(
      toGooseProvider({ id: "../evil", provider: { api: "http://x" }, logger }),
    ).toBeUndefined();
    expect(toGooseProvider({ id: "Upper", provider: { api: "http://x" }, logger })).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(4);
  });

  it("writes one provider file per provider and the default into config.yaml", async () => {
    await writeFileContent(
      join(testDir, CONFIG_PATH),
      "GOOSE_MODE: smart_approve\nproviders:\n  anthropic:\n    enabled: true\n    model: claude\n    configured: true\n",
    );
    const processor = new ModelsProcessor({
      outputRoot: testDir,
      toolTarget: "goose",
      global: true,
      logger: createMockLogger(),
    });
    const files = await processor.convertRulesyncFilesToToolFiles([
      rulesyncModelsFixture(testDir, GOOSE_SOURCE),
    ]);
    expect(files[0]).toBeInstanceOf(GooseModels);
    expect(files[1]).toBeInstanceOf(GooseCustomProvider);
    await processor.writeAiFiles(files);

    const provider = JSON.parse(
      await readFileContent(join(testDir, PROVIDERS_DIR, "my_local.json")),
    );
    expect(provider.base_url).toBe("http://127.0.0.1:5678/v1");
    const config = await readFileContent(join(testDir, CONFIG_PATH));
    expect(config).toContain("GOOSE_MODE: smart_approve");
    expect(config).toContain("active_provider: my_local");
    expect(config).toMatch(/anthropic:\n\s+enabled: true\n\s+model: claude/);
    expect(config).toMatch(/my_local:\n\s+enabled: true\n\s+model: ollama\/qwen3-coder:30b/);
  });

  it("leaves config.yaml alone without a default, and never creates it", async () => {
    const source = { providers: GOOSE_SOURCE.providers };
    const processor = new ModelsProcessor({
      outputRoot: testDir,
      toolTarget: "goose",
      global: true,
      logger: createMockLogger(),
    });
    await processor.writeAiFiles(
      await processor.convertRulesyncFilesToToolFiles([rulesyncModelsFixture(testDir, source)]),
    );
    expect(await fileExists(join(testDir, CONFIG_PATH))).toBe(false);
    expect(await fileExists(join(testDir, PROVIDERS_DIR, "my_local.json"))).toBe(true);
  });

  it("keeps the fields of an existing provider file it has no slot for, and warns", async () => {
    await writeFileContent(
      join(testDir, PROVIDERS_DIR, "my_local.json"),
      JSON.stringify({
        name: "my_local",
        engine: "openai",
        base_url: "http://old/v1",
        headers: { "x-client": "abc" },
        timeout_seconds: 30,
        models: [
          { name: "ollama/qwen3-coder:30b", context_limit: 1, request_params: { top_k: 5 } },
          { name: "gone" },
        ],
      }),
    );
    const logger = createMockLogger();
    const [file] = await GooseModels.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncModels: rulesyncModelsFixture(testDir, GOOSE_SOURCE),
      logger,
    });
    const written = JSON.parse(file!.getFileContent());
    expect(written).toMatchObject({
      base_url: "http://127.0.0.1:5678/v1",
      headers: { "x-client": "abc" },
      timeout_seconds: 30,
      api_key_env: "LOCAL_MODELS_KEY",
    });
    expect(written.models).toEqual([
      {
        request_params: { top_k: 5 },
        name: "ollama/qwen3-coder:30b",
        context_limit: 131072,
        reasoning: false,
        supports_vision: false,
      },
    ]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("updating"));
  });

  it("writes dynamic_models: false for a provider with models, so Goose lists the declared ones", async () => {
    const [file] = await GooseModels.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncModels: rulesyncModelsFixture(testDir, GOOSE_SOURCE),
      logger: createMockLogger(),
    });
    expect(JSON.parse(file!.getFileContent())).toMatchObject({ dynamic_models: false });

    // A provider without models is left to Goose's discovery.
    const [open] = await GooseModels.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncModels: rulesyncModelsFixture(testDir, {
        providers: { open: { api: "http://x/v1" } },
      }),
      logger: createMockLogger(),
    });
    expect(JSON.parse(open!.getFileContent())).not.toHaveProperty("dynamic_models");
  });

  it("takes dynamic_models from the goose block, and warns about one on a shared provider", async () => {
    const logger = createMockLogger();
    const files = await GooseModels.getAuxiliaryFiles({
      outputRoot: testDir,
      global: true,
      rulesyncModels: rulesyncModelsFixture(testDir, {
        providers: {
          my_local: MODELS_SOURCE.providers.local,
          shared: { ...MODELS_SOURCE.providers.local, dynamic_models: true },
        },
        goose: {
          providers: { my_local: { ...MODELS_SOURCE.providers.local, dynamic_models: true } },
        },
      }),
      logger,
    });
    const [mine, shared] = files.map((file) => JSON.parse(file.getFileContent()));
    expect(mine.dynamic_models).toBe(true);
    expect(shared.dynamic_models).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('provider "shared" sets `dynamic_models` outside the `goose` block'),
    );
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("keeps the dynamic_models of an existing file unless the goose block sets one", () => {
    const generated = toGooseProvider({ id: "p", provider: MODELS_SOURCE.providers.local })!;
    const existingContent = JSON.stringify({ name: "p", dynamic_models: true });
    expect(
      mergeGooseProvider({ relativePath: "p.json", existingContent, generated }).dynamic_models,
    ).toBe(true);
    expect(
      mergeGooseProvider({
        relativePath: "p.json",
        existingContent,
        generated: { ...generated, dynamic_models: false },
      }).dynamic_models,
    ).toBe(false);
    // Goose writes `null` for a provider it creates; that is no choice to keep.
    expect(
      mergeGooseProvider({
        relativePath: "p.json",
        existingContent: JSON.stringify({ name: "p", dynamic_models: null }),
        generated,
      }).dynamic_models,
    ).toBe(false);
  });

  it("warns when dynamic_models: false meets an empty model list", () => {
    const logger = createMockLogger();
    mergeGooseProvider({
      relativePath: "p.json",
      existingContent: null,
      generated: toGooseProvider({
        id: "p",
        provider: { api: "http://x/v1" },
        dynamicModels: false,
      })!,
      logger,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("sets `dynamic_models: false` but declares no models"),
    );
  });

  it("keeps an auth command instead of writing api_key_env next to it", () => {
    const logger = createMockLogger();
    const merged = mergeGooseProvider({
      relativePath: "p.json",
      existingContent: JSON.stringify({ name: "p", auth: { command: "vault-token" } }),
      generated: toGooseProvider({ id: "p", provider: { api: "http://x/v1", env: ["P_KEY"] } })!,
      logger,
    });
    expect(merged).toMatchObject({ auth: { command: "vault-token" }, api_key_env: "" });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("auth.command"));
  });

  it("strips Anthropic's /v1 from the base URL on generate and adds it back on import", async () => {
    const entry = toGooseProvider({
      id: "mm",
      provider: { api: "https://api.minimax.io/anthropic/v1", npm: "@ai-sdk/anthropic" },
    });
    expect(entry).toMatchObject({
      engine: "anthropic",
      base_url: "https://api.minimax.io/anthropic",
    });
    expect(toGooseProvider({ id: "oa", provider: { api: "https://x.example/v1" } })?.base_url).toBe(
      "https://x.example/v1",
    );

    await writeFileContent(join(testDir, PROVIDERS_DIR, "mm.json"), JSON.stringify(entry));
    const goose = await GooseModels.fromFile({ outputRoot: testDir, global: true });
    expect(goose.toRulesyncModels().getJson().providers.mm).toMatchObject({
      api: "https://api.minimax.io/anthropic/v1",
      npm: "@ai-sdk/anthropic",
    });
  });

  it("skips a provider ID Goose ships, but points a default that names it at Goose's own", async () => {
    const logger = createMockLogger();
    expect(
      toGooseProvider({ id: "openrouter", provider: { api: "http://x/v1" }, logger }),
    ).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Goose ships a provider"));

    await writeFileContent(join(testDir, CONFIG_PATH), "GOOSE_MODE: auto\n");
    const goose = await GooseModels.fromRulesyncModels({
      outputRoot: testDir,
      global: true,
      rulesyncModels: rulesyncModelsFixture(testDir, {
        providers: { anthropic: { env: ["ANTHROPIC_API_KEY"] } },
        default: { provider: "anthropic", model: "claude-sonnet-4-5" },
      }),
      logger,
    });
    expect(goose.getFileContent()).toContain("active_provider: anthropic");
    expect(goose.getFileContent()).toMatch(
      /anthropic:\n\s+enabled: true\n\s+model: claude-sonnet-4-5/,
    );
    expect(
      await GooseModels.getAuxiliaryFiles({
        outputRoot: testDir,
        global: true,
        rulesyncModels: rulesyncModelsFixture(testDir, {
          providers: { anthropic: { env: ["ANTHROPIC_API_KEY"] } },
        }),
        logger,
      }),
    ).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('provider "anthropic" is one Goose ships'),
    );
  });

  it("does not write a default that names a built-in ID declaring its own api", async () => {
    const logger = createMockLogger();
    await writeFileContent(join(testDir, CONFIG_PATH), "GOOSE_MODE: auto\n");
    const goose = await GooseModels.fromRulesyncModels({
      outputRoot: testDir,
      global: true,
      rulesyncModels: rulesyncModelsFixture(testDir, {
        providers: {
          anthropic: {
            api: "https://gw.corp/anthropic/v1",
            npm: "@ai-sdk/anthropic",
            env: ["GW_KEY"],
          },
        },
        default: { provider: "anthropic", model: "claude-sonnet-4-5" },
      }),
      logger,
    });
    expect(goose.getFileContent()).toBe("GOOSE_MODE: auto\n");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'not writing the default model: its provider "anthropic" declares an `api`',
      ),
    );
  });

  it("does not write a default whose provider is skipped for another reason", async () => {
    await writeFileContent(join(testDir, CONFIG_PATH), "GOOSE_MODE: auto\n");
    for (const provider of [{ api: "http://x", npm: "@ai-sdk/google" }, { env: ["K"] }]) {
      const logger = createMockLogger();
      const goose = await GooseModels.fromRulesyncModels({
        outputRoot: testDir,
        global: true,
        rulesyncModels: rulesyncModelsFixture(testDir, {
          providers: { my_gemini: provider },
          default: { provider: "my_gemini", model: "m" },
        }),
        logger,
      });
      expect(goose.getFileContent()).toBe("GOOSE_MODE: auto\n");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'not writing the default model: its provider "my_gemini" is skipped',
        ),
      );
    }
  });

  it("warns when an Anthropic-compatible api does not end in /v1, and strips a trailing /v1/", () => {
    const logger = createMockLogger();
    expect(
      toGooseProvider({
        id: "mm",
        provider: { api: "https://x.example/anthropic/v1/", npm: "@ai-sdk/anthropic" },
        logger,
      })?.base_url,
    ).toBe("https://x.example/anthropic");
    expect(logger.warn).not.toHaveBeenCalled();
    toGooseProvider({
      id: "mm",
      provider: { api: "https://x.example/anthropic", npm: "@ai-sdk/anthropic" },
      logger,
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('does not end in "/v1"'));
  });

  it("imports provider files and the active model back", async () => {
    await writeFileContent(
      join(testDir, CONFIG_PATH),
      "active_provider: corp\nproviders:\n  corp:\n    enabled: true\n    model: gpt-4o\n    configured: true\n",
    );
    await writeFileContent(
      join(testDir, PROVIDERS_DIR, "corp.json"),
      JSON.stringify({
        name: "corp",
        engine: "openai",
        display_name: "Corporate API",
        api_key_env: "CORP_API_KEY",
        base_url: "https://api.example.com/v1",
        models: [
          {
            name: "gpt-4o",
            context_limit: 128000,
            input_token_cost: 0.0000025,
            output_token_cost: 0.00001,
            supports_vision: true,
          },
        ],
      }),
    );
    await writeFileContent(
      join(testDir, PROVIDERS_DIR, "local_ollama.json"),
      JSON.stringify({
        name: "local_ollama",
        engine: "ollama",
        base_url: "http://localhost:11434",
      }),
    );
    await writeFileContent(join(testDir, PROVIDERS_DIR, "broken.json"), '{"api_key": "sk-secret');
    const logger = createMockLogger();
    const goose = await GooseModels.fromFile({ outputRoot: testDir, global: true, logger });
    expect(goose.hasModelsContent()).toBe(true);
    expect(goose.toRulesyncModels().getJson()).toEqual({
      providers: {
        corp: {
          name: "Corporate API",
          api: "https://api.example.com/v1",
          env: ["CORP_API_KEY"],
          npm: "@ai-sdk/openai-compatible",
          models: {
            "gpt-4o": {
              id: "gpt-4o",
              limit: { context: 128000 },
              modalities: { input: ["text", "image"] },
              cost: { input: 2.5, output: 10 },
            },
          },
        },
      },
      default: { provider: "corp", model: "gpt-4o" },
    });
    // The unparseable file and the Ollama-engine provider are each reported,
    // without quoting the unparseable content.
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain("sk-secret");
  });

  it.each(Object.entries(CREDENTIAL_BASE_URLS))(
    "does not import a provider whose base_url has %s, which may hold a key",
    async (_, baseUrl) => {
      for (const [name, engine] of [
        ["corp", "openai"],
        ["corp_anthropic", "anthropic"],
      ] as const) {
        await writeFileContent(
          join(testDir, PROVIDERS_DIR, `${name}.json`),
          JSON.stringify({
            name,
            engine,
            api_key_env: "CORP_KEY",
            base_url: baseUrl,
            models: [{ name: "m1", context_limit: 8000 }],
          }),
        );
      }
      await writeFileContent(
        join(testDir, PROVIDERS_DIR, "work.json"),
        JSON.stringify({ name: "work", engine: "openai", base_url: "https://work.example/v1" }),
      );
      await writeFileContent(join(testDir, CONFIG_PATH), "GOOSE_PROVIDER: corp\nGOOSE_MODEL: m1\n");
      const logger = createMockLogger();

      const json = (await GooseModels.fromFile({ outputRoot: testDir, global: true, logger }))
        .toRulesyncModels()
        .getJson();

      expect(Object.keys(json.providers)).toEqual(["work"]);
      expect(json.default).toBeUndefined();
      expect(JSON.stringify(json)).not.toContain("LITERAL");
      expectRefusedBaseUrlWarnings({
        messages: warnedMessages(logger),
        providerIds: ["corp", "corp_anthropic"],
      });
      expect(warnedMessages(logger)).toContain(
        `Goose models: the default model names provider "corp", which is skipped for its base URL, so the default is not imported or converted either.`,
      );
    },
  );

  it("imports a dynamic_models generate would not write into the goose block", async () => {
    const model = { name: "m1", context_limit: 128000 };
    const files = {
      discover: { models: [model], dynamic_models: true },
      fixed: { models: [model], dynamic_models: false },
      desktop: { models: [model], dynamic_models: null },
      unset: { models: [model] },
      catalog: { dynamic_models: false },
    };
    for (const [name, fields] of Object.entries(files)) {
      await writeFileContent(
        join(testDir, PROVIDERS_DIR, `${name}.json`),
        JSON.stringify({ name, engine: "openai", base_url: "http://x/v1", ...fields }),
      );
    }
    const goose = await GooseModels.fromFile({ outputRoot: testDir, global: true });
    const json = goose.toRulesyncModels().getJson();
    expect(Object.keys(json.providers)).toEqual([
      "catalog",
      "desktop",
      "discover",
      "fixed",
      "unset",
    ]);
    expect(json.providers.discover).not.toHaveProperty("dynamic_models");
    expect(json.goose).toEqual({
      providers: {
        catalog: { ...json.providers.catalog, dynamic_models: false },
        discover: { ...json.providers.discover, dynamic_models: true },
        desktop: { ...json.providers.desktop, dynamic_models: true },
      },
    });

    // Generating from the import writes the same booleans back, and `true` for
    // the `null` of Goose Desktop, which Goose reads the same way. The unset
    // provider, which has models, gets the default `false`.
    const written = await GooseModels.getAuxiliaryFiles({
      outputRoot: join(testDir, "fresh"),
      global: true,
      rulesyncModels: rulesyncModelsFixture(testDir, json),
      logger: createMockLogger(),
    });
    expect(
      Object.fromEntries(
        written.map((file) => {
          const content = JSON.parse(file.getFileContent());
          return [content.name, content.dynamic_models];
        }),
      ),
    ).toEqual({ catalog: false, desktop: true, discover: true, fixed: false, unset: false });
  });

  it("imports a provider under the name Goose registers, and warns when the file name differs", async () => {
    await writeFileContent(
      join(testDir, PROVIDERS_DIR, "renamed.json"),
      JSON.stringify({ name: "corp", engine: "openai", base_url: "http://x/v1" }),
    );
    const logger = createMockLogger();
    const goose = await GooseModels.fromFile({ outputRoot: testDir, global: true, logger });
    expect(Object.keys(goose.toRulesyncModels().getJson().providers)).toEqual(["corp"]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('declares the provider "corp"'),
    );
  });

  it("reads the legacy flat GOOSE_PROVIDER / GOOSE_MODEL keys as the default", async () => {
    await writeFileContent(
      join(testDir, CONFIG_PATH),
      "GOOSE_PROVIDER: anthropic\nGOOSE_MODEL: claude-sonnet-4-5\n",
    );
    const goose = await GooseModels.fromFile({ outputRoot: testDir, global: true });
    expect(goose.toRulesyncModels().getJson().default).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
    });
  });

  it("imports nothing from a config without providers or a default", async () => {
    await writeFileContent(join(testDir, CONFIG_PATH), "GOOSE_MODE: auto\n");
    const goose = await GooseModels.fromFile({ outputRoot: testDir, global: true });
    expect(goose.hasModelsContent()).toBe(false);
  });

  it("is global-only and never deletes its files", () => {
    expect(ModelsProcessor.getToolTargets()).not.toContain("goose");
    expect(ModelsProcessor.getToolTargets({ global: true })).toContain("goose");
    expect(
      GooseModels.forDeletion({
        relativeDirPath: ".config/goose",
        relativeFilePath: "config.yaml",
      }).isDeletable(),
    ).toBe(false);
  });
});
