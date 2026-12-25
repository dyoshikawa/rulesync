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
import { writeFileContent } from "../../utils/file.js";
import { FactorydroidModels, mergeDroidCustomModels } from "./factorydroid-models.js";

const LOCAL_ID = "custom:rulesync/local/qwen3-coder";
const LOCAL_ENTRY = {
  id: LOCAL_ID,
  model: "ollama/qwen3-coder:30b",
  displayName: "Qwen3 Coder 30B",
  baseUrl: "http://127.0.0.1:5678/v1",
  apiKey: "${LOCAL_MODELS_KEY}",
  provider: "generic-chat-completion-api",
  maxOutputTokens: 16384,
  maxContextLimit: 114688,
  noImageSupport: true,
};

describe("Factory Droid models mapping", () => {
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

  const writeSettings = (settings: unknown) =>
    writeFileContent(join(testDir, ".factory", "settings.json"), JSON.stringify(settings));

  const generate = async ({
    source,
    logger = createMockLogger(),
  }: { source?: unknown; logger?: ReturnType<typeof createMockLogger> } = {}) => {
    const models = await FactorydroidModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, source),
      logger,
    });
    return JSON.parse(models.getFileContent());
  };

  const importModels = async (logger = createMockLogger()) =>
    (await FactorydroidModels.fromFile({ outputRoot: testDir, logger }))
      .toRulesyncModels()
      .getJson();

  it("writes one entry per model and the default, and keeps every other setting", async () => {
    await writeSettings({ enableDroidShield: true });

    expect(await generate()).toEqual({
      enableDroidShield: true,
      customModels: [LOCAL_ENTRY],
      model: LOCAL_ID,
    });
  });

  it("maps packages to providers and base URLs, and skips what Droid cannot call", () => {
    const logger = createMockLogger();
    const models = { m: { id: "m" } };
    const { customModels } = mergeDroidCustomModels({
      existing: [],
      logger,
      providers: {
        openai: { npm: "@ai-sdk/openai", models },
        anthropic: { npm: "@ai-sdk/anthropic", models },
        gateway: { npm: "@ai-sdk/anthropic", api: "https://gw.example/anthropic/v1/", models },
        plain: { api: "https://plain.example/v1", models },
        google: { npm: "@ai-sdk/google", api: "https://g.example", models },
        noApi: { models },
        variable: { api: "https://${HOST}/v1", models },
        "a/b": { api: "https://ab.example/v1", models },
        empty: { api: "https://empty.example/v1" },
      },
    });

    expect(customModels).toEqual([
      expect.objectContaining({ provider: "openai", baseUrl: "https://api.openai.com/v1" }),
      expect.objectContaining({ provider: "anthropic", baseUrl: "https://api.anthropic.com" }),
      expect.objectContaining({ provider: "anthropic", baseUrl: "https://gw.example/anthropic" }),
      {
        id: "custom:rulesync/plain/m",
        model: "m",
        baseUrl: "https://plain.example/v1",
        provider: "generic-chat-completion-api",
      },
    ]);
    const messages = warnedMessages(logger);
    for (const id of ["google", "noApi", "variable", "a/b", "empty"]) {
      expect(messages.filter((message) => message.includes(`provider "${id}"`))).toHaveLength(1);
    }
  });

  it.each([
    [{ context: 200000, output: 64000 }, 136000],
    [{ context: 200000, input: 180000, output: 64000 }, 180000],
    [{ context: 8192, output: 8192 }, 8192],
    [{ output: 8192 }, undefined],
  ])("maps limit %j to maxContextLimit %s", (limit, expected) => {
    const { customModels } = mergeDroidCustomModels({
      existing: [],
      providers: { p: { api: "https://p.example/v1", models: { m: { id: "m", limit } } } },
    });
    expect((customModels[0] as Record<string, unknown>).maxContextLimit).toBe(expected);
  });

  it("changes only its own entries, and removes those the source dropped", async () => {
    const user = { model: "mine", baseUrl: "https://mine.example/v1", apiKey: "sk-mine" };
    await writeSettings({
      customModels: [
        user,
        { ...LOCAL_ENTRY, displayName: "Old", reasoningEffort: "high", extraHeaders: { a: "b" } },
        "not an entry",
        { ...LOCAL_ENTRY, id: "custom:rulesync/gone/x" },
      ],
    });
    const logger = createMockLogger();

    expect((await generate({ logger })).customModels).toEqual([
      user,
      { ...LOCAL_ENTRY, reasoningEffort: "high", extraHeaders: { a: "b" } },
      "not an entry",
    ]);
    expect(warnedMessages(logger)).toEqual([expect.stringContaining('"custom:rulesync/gone/x"')]);
  });

  it("does not carry hand-set credentials to another endpoint", async () => {
    const own = {
      ...LOCAL_ENTRY,
      apiKey: "sk-literal",
      apiKeyHelper: "mint",
      extraHeaders: { Authorization: "Bearer LITERAL" },
    };
    const { env: _env, ...provider } = MODELS_SOURCE.providers.local;

    await writeSettings({ customModels: [own] });
    expect((await generate({ source: { providers: { local: provider } } })).customModels).toEqual([
      own,
    ]);

    const logger = createMockLogger();
    const moved = { ...provider, api: "https://new.example/v1" };
    const [entry] = (await generate({ logger, source: { providers: { local: moved } } }))
      .customModels;
    expect(entry).not.toHaveProperty("apiKey");
    expect(entry).not.toHaveProperty("apiKeyHelper");
    expect(entry).not.toHaveProperty("extraHeaders");
    expect(warnedMessages(logger)).toEqual([
      expect.stringContaining("loses the `apiKey`, `apiKeyHelper`, `extraHeaders` set by hand"),
    ]);
    expect(warnedMessages(logger).join()).not.toMatch(/LITERAL|sk-literal/);
  });

  it("leaves a user's own entry for the same model alone instead of listing it twice", async () => {
    const { id: _id, apiKey: _apiKey, ...rest } = LOCAL_ENTRY;
    const user = { ...rest, apiKey: "sk-literal", displayName: "My  Qwen" };
    await writeSettings({ customModels: [user] });
    const logger = createMockLogger();

    expect(await generate({ logger })).toEqual({
      customModels: [user],
      model: "custom:My-Qwen-0",
    });
    expect(warnedMessages(logger)).toEqual([
      expect.stringContaining("It differs from the source in `displayName`, `apiKey`."),
    ]);
    expect(warnedMessages(logger).join()).not.toContain("sk-literal");

    // Another key variable is another account.
    await writeSettings({ customModels: [{ ...rest, apiKey: "${OTHER_KEY}" }] });
    expect((await generate()).customModels).toHaveLength(2);
  });

  it("prefers the entry with the same key variable to an earlier one with a literal key", async () => {
    const entry = {
      model: "m",
      baseUrl: "https://gw.example/v1",
      provider: "generic-chat-completion-api",
    };
    const settings = {
      customModels: [
        { ...entry, displayName: "Private", apiKey: "sk-literal" },
        { ...entry, displayName: "Team", apiKey: "${TEAM_KEY}" },
      ],
      model: "custom:Team-0",
    };
    await writeSettings(settings);

    expect(await generate({ source: await importModels() })).toEqual(settings);
  });

  it("keeps the committed models when a machine-local file adds its own", async () => {
    await writeSettings({ customModels: [LOCAL_ENTRY], model: LOCAL_ID });
    await writeFileContent(
      join(testDir, ".factory", "settings.local.json"),
      JSON.stringify({
        customModels: [{ model: "mine", baseUrl: "https://mine.example/v1", provider: "openai" }],
      }),
    );

    const imported = await importModels();

    expect(Object.keys(imported.providers)).toEqual(["local", "mine-example"]);
    expect((await generate({ source: imported })).customModels).toHaveLength(2);
  });

  it("does not write a default Droid cannot select, and removes a stale one of its own", async () => {
    await writeSettings({ customModels: [LOCAL_ENTRY], model: LOCAL_ID });
    const logger = createMockLogger();

    const settings = await generate({
      logger,
      source: { providers: {}, default: { provider: "anthropic", model: "claude-opus-5-6" } },
    });

    expect(settings).toEqual({ customModels: [] });
    expect(warnedMessages(logger)).toEqual([
      expect.stringContaining("removing the entries"),
      expect.stringContaining("not writing the default model"),
      expect.stringContaining("removing the default `model`"),
    ]);

    await writeSettings({ model: "claude-opus-5-6" });
    expect(await generate({ source: { providers: {} } })).toEqual({ model: "claude-opus-5-6" });
  });

  it("refuses a customModels that is not an array rather than replacing it", async () => {
    await writeSettings({ customModels: { a: 1 } });
    await expect(generate()).rejects.toThrow("`customModels` is not an array");
  });

  it("reads the entries it wrote back under their provider and key", async () => {
    await writeSettings(await generate());

    expect(await importModels()).toEqual({
      providers: {
        local: {
          api: "http://127.0.0.1:5678/v1",
          env: ["LOCAL_MODELS_KEY"],
          npm: "@ai-sdk/openai-compatible",
          models: {
            "qwen3-coder": {
              id: "ollama/qwen3-coder:30b",
              name: "Qwen3 Coder 30B",
              limit: { context: 114688, input: 114688, output: 16384 },
              modalities: { input: ["text"] },
            },
          },
        },
      },
      default: { provider: "local", model: "qwen3-coder" },
    });
  });

  it("imports hand-written entries without a literal key, and generates nothing beside them", async () => {
    const settings = {
      customModels: [
        {
          model: "openai/gpt-oss-20b",
          displayName: "GPT OSS",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "${OPENROUTER_KEY}",
          provider: "generic-chat-completion-api",
        },
        {
          model: "claude",
          baseUrl: "https://api.anthropic.com",
          apiKey: "sk-LITERAL",
          provider: "anthropic",
          extraHeaders: { "X-Key": "LITERAL" },
        },
        { model: "b", provider: "anthropic", bedrock: { awsRegion: "us-west-2" } },
      ],
      model: "custom:GPT-OSS-0",
    };
    await writeSettings(settings);
    const logger = createMockLogger();

    const imported = await importModels(logger);

    expect(imported).toEqual({
      providers: {
        "openrouter-ai": {
          api: "https://openrouter.ai/api/v1",
          env: ["OPENROUTER_KEY"],
          npm: "@ai-sdk/openai-compatible",
          models: { "openai/gpt-oss-20b": { id: "openai/gpt-oss-20b", name: "GPT OSS" } },
        },
        "api-anthropic-com": {
          api: "https://api.anthropic.com/v1",
          npm: "@ai-sdk/anthropic",
          models: { claude: { id: "claude" } },
        },
      },
      default: { provider: "openrouter-ai", model: "openai/gpt-oss-20b" },
    });
    expect(warnedMessages(logger)).toEqual([
      expect.stringContaining('entry "claude": not importing "apiKey", "extraHeaders"'),
      expect.stringContaining('entry "b" is not imported'),
    ]);
    expect(warnedMessages(logger).join()).not.toContain("LITERAL");

    expect(await generate({ source: imported })).toEqual(settings);
  });

  it("does not import a base URL that may hold a key", async () => {
    const urls = Object.values(CREDENTIAL_BASE_URLS);
    await writeSettings({
      customModels: urls.map((baseUrl, index) => ({
        model: `m${index}`,
        baseUrl,
        provider: "generic-chat-completion-api",
      })),
    });
    const logger = createMockLogger();

    expect((await importModels(logger)).providers).toEqual({});
    expectRefusedBaseUrlWarnings({
      messages: warnedMessages(logger),
      providerIds: urls.map((_url, index) => `m${index}`),
    });
  });
});
