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
import { QwencodeModels, toQwenModelProviders } from "./qwencode-models.js";

const SETTINGS_PATH = join(".qwen", "settings.json");

describe("Qwen Code models mapping", () => {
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

  const readSettings = async () =>
    JSON.parse(await readFileContent(join(testDir, SETTINGS_PATH))) as Record<string, unknown>;

  it("maps a provider to a modelProviders bucket with a providerProtocol mapping", () => {
    const { modelProviders, providerProtocol } = toQwenModelProviders({
      providers: MODELS_SOURCE.providers,
      existing: {},
    });
    expect(modelProviders).toEqual({
      local: [
        {
          id: "ollama/qwen3-coder:30b",
          name: "Qwen3 Coder 30B",
          envKey: "LOCAL_MODELS_KEY",
          baseUrl: "http://127.0.0.1:5678/v1",
          generationConfig: { contextWindowSize: 131072, modalities: {} },
        },
      ],
    });
    expect(providerProtocol).toEqual({ local: "openai" });
  });

  it("maps npm packages to protocols and skips unknown packages and qwen-oauth", () => {
    const logger = createMockLogger();
    const { modelProviders, providerProtocol } = toQwenModelProviders({
      providers: {
        anthropic: { npm: "@ai-sdk/anthropic", models: { c: { id: "claude" } } },
        oa: { npm: "@ai-sdk/openai", models: { g: { id: "gpt" } } },
        go: {
          npm: "@ai-sdk/google",
          models: { g: { id: "gemini", modalities: { input: ["text", "image", "pdf"] } } },
        },
        bedrock: { npm: "@ai-sdk/amazon-bedrock", models: { m: { id: "x" } } },
        "qwen-oauth": { models: { m: { id: "coder-model" } } },
        empty: { api: "http://x/v1" },
      },
      existing: {},
      logger,
    });
    expect(modelProviders).toEqual({
      anthropic: [{ id: "claude" }],
      oa: [{ id: "gpt", wireApi: "responses" }],
      go: [{ id: "gemini", generationConfig: { modalities: { image: true, pdf: true } } }],
    });
    expect(providerProtocol).toEqual({ oa: "openai", go: "gemini" });
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });

  it("keeps unmapped fields, other buckets and other mappings of an existing file", () => {
    const logger = createMockLogger();
    const { modelProviders, providerProtocol } = toQwenModelProviders({
      providers: {
        local: {
          api: "http://new/v1",
          env: ["NEW_KEY"],
          models: { m: { id: "m", limit: { context: 1000 } } },
        },
      },
      existing: {
        modelProviders: {
          local: [
            {
              id: "m",
              envKey: "OLD_KEY",
              description: "kept",
              capabilities: { vision: true },
              generationConfig: { timeout: 1, contextWindowSize: 5, modalities: { image: true } },
            },
            { id: "gone" },
          ],
          openai: [{ id: "gpt-4o", envKey: "OPENAI_API_KEY" }],
        },
        providerProtocol: { acme: "openai", local: "anthropic" },
      },
      logger,
    });
    expect(modelProviders).toEqual({
      local: [
        {
          id: "m",
          description: "kept",
          capabilities: { vision: true },
          envKey: "NEW_KEY",
          baseUrl: "http://new/v1",
          generationConfig: { timeout: 1, contextWindowSize: 1000 },
        },
      ],
      openai: [{ id: "gpt-4o", envKey: "OPENAI_API_KEY" }],
    });
    expect(providerProtocol).toEqual({ acme: "openai", local: "openai" });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("removing gone"));
  });

  it("removes a stale mapping for a provider ID that is its own protocol", () => {
    const { providerProtocol } = toQwenModelProviders({
      providers: { openai: { models: { m: { id: "m" } } } },
      existing: { providerProtocol: { openai: "anthropic" } },
    });
    expect(providerProtocol).toEqual({});
  });

  it("writes the catalog and default into settings.json and keeps other settings", async () => {
    await writeFileContent(
      join(testDir, SETTINGS_PATH),
      JSON.stringify({
        mcpServers: { s: { command: "x" } },
        model: { name: "old", baseUrl: "http://old", generationConfig: { timeout: 1 } },
        security: { auth: { selectedType: "qwen-oauth" }, folderTrust: { enabled: true } },
      }),
    );
    const generated = await QwencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir),
    });
    await writeFileContent(generated.getFilePath(), generated.getFileContent());

    const settings = await readSettings();
    expect(settings.mcpServers).toEqual({ s: { command: "x" } });
    expect(settings.model).toEqual({
      name: "ollama/qwen3-coder:30b",
      baseUrl: "http://127.0.0.1:5678/v1",
      generationConfig: { timeout: 1 },
    });
    expect(settings.security).toEqual({
      auth: { selectedType: "openai" },
      folderTrust: { enabled: true },
    });
    expect(settings.providerProtocol).toEqual({ local: "openai" });
    expect(generated.isDeletable()).toBe(false);
  });

  it("leaves model and security alone without a default, and writes a built-in default", async () => {
    await writeFileContent(
      join(testDir, SETTINGS_PATH),
      JSON.stringify({ model: { name: "keep" } }),
    );
    const withoutDefault = await QwencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, { providers: MODELS_SOURCE.providers }),
    });
    expect(JSON.parse(withoutDefault.getFileContent()).model).toEqual({ name: "keep" });
    expect(JSON.parse(withoutDefault.getFileContent()).security).toBeUndefined();

    const builtIn = await QwencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, {
        providers: {},
        default: { provider: "anthropic", model: "claude-sonnet-4" },
      }),
    });
    const parsed = JSON.parse(builtIn.getFileContent());
    expect(parsed.model).toEqual({ name: "claude-sonnet-4" });
    expect(parsed.security).toEqual({ auth: { selectedType: "anthropic" } });
    expect(parsed.modelProviders).toBeUndefined();
  });

  it("does not write a default whose provider is skipped or unknown", async () => {
    const logger = createMockLogger();
    const skipped = await QwencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, {
        providers: { b: { npm: "@ai-sdk/amazon-bedrock", models: { m: { id: "m" } } } },
        default: { provider: "b", model: "m" },
      }),
      logger,
    });
    expect(JSON.parse(skipped.getFileContent()).model).toBeUndefined();

    const unknown = await QwencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, {
        providers: {},
        default: { provider: "mystery", model: "m" },
      }),
      logger,
    });
    expect(JSON.parse(unknown.getFileContent()).model).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("is skipped"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("neither declared"));
  });

  it("imports buckets, protocols and the default back", async () => {
    const logger = createMockLogger();
    await writeFileContent(
      join(testDir, SETTINGS_PATH),
      JSON.stringify({
        modelProviders: {
          local: [
            {
              id: "qwen3-coder",
              name: "Qwen3 Coder",
              envKey: "LOCAL_KEY",
              baseUrl: "http://127.0.0.1:5678/v1",
              generationConfig: { contextWindowSize: 131072, modalities: { image: true } },
            },
          ],
          openai: [
            { id: "gpt-5", envKey: "OPENAI_API_KEY", wireApi: "responses" },
            { id: "gpt-4o", envKey: "OTHER_KEY" },
          ],
          anthropic: [{ id: "claude", envKey: "not a name" }],
          mystery: [{ id: "x" }],
        },
        providerProtocol: { local: "openai" },
        model: { name: "qwen3-coder", baseUrl: "http://127.0.0.1:5678/v1" },
        security: { auth: { selectedType: "openai" } },
      }),
    );
    const toolModels = await QwencodeModels.fromFile({ outputRoot: testDir, logger });
    expect(toolModels.hasModelsContent()).toBe(true);
    const json = toolModels.toRulesyncModels().getJson();
    expect(json.providers).toEqual({
      local: {
        api: "http://127.0.0.1:5678/v1",
        env: ["LOCAL_KEY"],
        npm: "@ai-sdk/openai-compatible",
        models: {
          "qwen3-coder": {
            id: "qwen3-coder",
            name: "Qwen3 Coder",
            limit: { context: 131072 },
            modalities: { input: ["text", "image"] },
          },
        },
      },
      openai: {
        env: ["OPENAI_API_KEY"],
        npm: "@ai-sdk/openai-compatible",
        models: { "gpt-5": { id: "gpt-5" }, "gpt-4o": { id: "gpt-4o" } },
      },
      anthropic: { npm: "@ai-sdk/anthropic", models: { claude: { id: "claude" } } },
    });
    expect(json.default).toEqual({ provider: "local", model: "qwen3-coder" });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("different `baseUrl`"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("not an environment"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"mystery"'));
  });

  it.each(Object.entries(CREDENTIAL_BASE_URLS))(
    "does not import a provider whose baseUrl has %s, which may hold a key",
    async (_, baseUrl) => {
      await writeFileContent(
        join(testDir, SETTINGS_PATH),
        JSON.stringify({
          modelProviders: {
            corp: [{ id: "m1", envKey: "CORP_KEY", baseUrl }],
            local: [{ id: "qwen3-coder", baseUrl: "http://127.0.0.1:5678/v1" }],
          },
          providerProtocol: { corp: "openai", local: "openai" },
          model: { name: "m1", baseUrl },
          security: { auth: { selectedType: "openai" } },
        }),
      );
      const logger = createMockLogger();

      const json = (await QwencodeModels.fromFile({ outputRoot: testDir, logger }))
        .toRulesyncModels()
        .getJson();

      expect(Object.keys(json.providers)).toEqual(["local"]);
      expect(json.default).toBeUndefined();
      expect(JSON.stringify(json)).not.toContain("LITERAL");
      expectRefusedBaseUrlWarnings({ messages: warnedMessages(logger), providerIds: ["corp"] });
    },
  );

  it("imports an all-Responses OpenAI provider as @ai-sdk/openai and skips a default it does not serve", async () => {
    await writeFileContent(
      join(testDir, SETTINGS_PATH),
      JSON.stringify({
        modelProviders: { oa: [{ id: "gpt-5", wireApi: "responses" }] },
        providerProtocol: { oa: "openai" },
        model: { name: "coder-model" },
        security: { auth: { selectedType: "qwen-oauth" } },
      }),
    );
    const json = (await QwencodeModels.fromFile({ outputRoot: testDir }))
      .toRulesyncModels()
      .getJson();
    expect(json.providers.oa?.npm).toBe("@ai-sdk/openai");
    expect(json.default).toBeUndefined();
  });

  it("round-trips through generate and import", async () => {
    const generated = await QwencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir),
    });
    await writeFileContent(generated.getFilePath(), generated.getFileContent());
    const json = (await QwencodeModels.fromFile({ outputRoot: testDir }))
      .toRulesyncModels()
      .getJson();
    expect(json.providers.local).toEqual({
      api: "http://127.0.0.1:5678/v1",
      env: ["LOCAL_MODELS_KEY"],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "ollama/qwen3-coder:30b": {
          id: "ollama/qwen3-coder:30b",
          name: "Qwen3 Coder 30B",
          limit: { context: 131072 },
          modalities: { input: ["text"] },
        },
      },
    });
    expect(json.default).toEqual({ provider: "local", model: "ollama/qwen3-coder:30b" });
  });

  it("reports a settings file without models content", async () => {
    await writeFileContent(join(testDir, SETTINGS_PATH), JSON.stringify({ model: { name: "x" } }));
    expect((await QwencodeModels.fromFile({ outputRoot: testDir })).hasModelsContent()).toBe(false);
  });

  it("keeps an existing wireApi unless the package decides it, and reports a change", () => {
    const logger = createMockLogger();
    const { modelProviders } = toQwenModelProviders({
      providers: {
        oci: { models: { a: { id: "chat" }, b: { id: "resp" } } },
        oa: { npm: "@ai-sdk/openai", models: { m: { id: "gpt" } } },
        an: { npm: "@ai-sdk/anthropic", models: { m: { id: "claude" } } },
      },
      existing: {
        modelProviders: {
          oci: [{ id: "chat" }, { id: "resp", wireApi: "responses" }],
          oa: [{ id: "gpt", wireApi: "chat-completions" }],
          an: [{ id: "claude", wireApi: "responses" }],
        },
      },
      logger,
    });
    expect(modelProviders.oci).toEqual([{ id: "chat" }, { id: "resp", wireApi: "responses" }]);
    expect(modelProviders.oa).toEqual([{ id: "gpt", wireApi: "responses" }]);
    expect(modelProviders.an).toEqual([{ id: "claude" }]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('replacing the `wireApi` "chat-completions" of model "gpt"'),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('removing the `wireApi` "responses" of model "claude"'),
    );
  });

  it("writes a legacy openai-responses provider without a mapping or a per-model wireApi", async () => {
    const existing = {
      modelProviders: { "openai-responses": [{ id: "gpt-5", envKey: "OPENAI_API_KEY" }] },
      model: { name: "gpt-5" },
      security: { auth: { selectedType: "openai-responses" } },
    };
    await writeFileContent(join(testDir, SETTINGS_PATH), JSON.stringify(existing));
    const imported = (await QwencodeModels.fromFile({ outputRoot: testDir }))
      .toRulesyncModels()
      .getJson();
    expect(imported.providers["openai-responses"]?.npm).toBe("@ai-sdk/openai");
    expect(imported.default).toEqual({ provider: "openai-responses", model: "gpt-5" });

    const logger = createMockLogger();
    const generated = await QwencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, imported),
      logger,
    });
    expect(JSON.parse(generated.getFileContent())).toEqual(existing);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("removes a wireApi that contradicts a legacy openai-responses provider", () => {
    const logger = createMockLogger();
    const { modelProviders } = toQwenModelProviders({
      providers: {
        "openai-responses": {
          npm: "@ai-sdk/openai",
          models: { a: { id: "a" }, b: { id: "b" } },
        },
      },
      existing: {
        modelProviders: {
          "openai-responses": [
            { id: "a", wireApi: "chat-completions" },
            { id: "b", wireApi: "responses" },
          ],
        },
      },
      logger,
    });
    expect(modelProviders["openai-responses"]).toEqual([
      { id: "a" },
      { id: "b", wireApi: "responses" },
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('removing the `wireApi` "chat-completions" of model "a"'),
    );
  });

  it("warns when an imported OpenAI provider mixes Chat Completions and Responses models", async () => {
    const logger = createMockLogger();
    await writeFileContent(
      join(testDir, SETTINGS_PATH),
      JSON.stringify({
        modelProviders: { openai: [{ id: "chat" }, { id: "resp", wireApi: "responses" }] },
      }),
    );
    const json = (await QwencodeModels.fromFile({ outputRoot: testDir, logger }))
      .toRulesyncModels()
      .getJson();
    expect(json.providers.openai?.npm).toBe("@ai-sdk/openai-compatible");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("mixes models"));
  });

  it("skips a qwen-subscription provider but accepts it as a default", async () => {
    const logger = createMockLogger();
    const generated = await QwencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, {
        providers: { "qwen-subscription": { models: { m: { id: "m" } } } },
        default: { provider: "qwen-subscription", model: "qwen3.8-max" },
      }),
      logger,
    });
    const parsed = JSON.parse(generated.getFileContent());
    expect(parsed.modelProviders).toBeUndefined();
    expect(parsed.model).toEqual({ name: "qwen3.8-max" });
    expect(parsed.security).toEqual({ auth: { selectedType: "qwen-subscription" } });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"qwen-subscription"'));
  });

  it("warns when security.auth.enforcedType differs from the default's auth type", async () => {
    const logger = createMockLogger();
    await writeFileContent(
      join(testDir, SETTINGS_PATH),
      JSON.stringify({ security: { auth: { enforcedType: "qwen-oauth" } } }),
    );
    const generated = await QwencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir),
      logger,
    });
    expect(JSON.parse(generated.getFileContent()).security).toEqual({
      auth: { enforcedType: "qwen-oauth", selectedType: "openai" },
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("enforcedType"));
  });

  it("is registered for both scopes", () => {
    expect(ModelsProcessor.getToolTargets()).toContain("qwencode");
    expect(ModelsProcessor.getToolTargets({ global: true })).toContain("qwencode");
  });
});
