import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { MODELS_SOURCE, rulesyncModelsFixture } from "../../test-utils/models-fixtures.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { fileExists, readFileContent, writeFileContent } from "../../utils/file.js";
import {
  JunieModelProfile,
  JunieModels,
  mergeJunieProfile,
  toJunieProfiles,
} from "./junie-models.js";
import { ModelsProcessor } from "./models-processor.js";

const CONFIG_PATH = join(".junie", "config.json");
const PROFILES_DIR = join(".junie", "models");

describe("Junie models mapping", () => {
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

  it("maps each model to a profile with a full endpoint URL and a ${VAR} key", () => {
    expect(toJunieProfiles({ providers: MODELS_SOURCE.providers })).toEqual({
      "local--qwen3-coder": {
        id: "ollama/qwen3-coder:30b",
        baseUrl: "http://127.0.0.1:5678/v1/chat/completions",
        apiType: "OpenAICompletion",
        displayName: "Qwen3 Coder 30B",
        providerName: "Local models",
        apiKey: "${LOCAL_MODELS_KEY}",
        maxContextLength: 131072,
      },
    });
  });

  it("appends each API type's endpoint path once", () => {
    const profiles = toJunieProfiles({
      providers: {
        oa: {
          api: "https://api.openai.com/v1/",
          npm: "@ai-sdk/openai",
          models: { m: { id: "gpt" } },
        },
        an: {
          api: "https://api.anthropic.com/v1",
          npm: "@ai-sdk/anthropic",
          models: { m: { id: "c" } },
        },
        go: {
          api: "https://generativelanguage.googleapis.com/v1beta",
          npm: "@ai-sdk/google",
          models: { m: { id: "gemini-2.5-pro" } },
        },
        full: { api: "http://x/v1/chat/completions", models: { m: { id: "q" } } },
      },
    });
    expect(profiles["oa--m"]).toMatchObject({
      apiType: "OpenAIResponses",
      baseUrl: "https://api.openai.com/v1/responses",
    });
    expect(profiles["an--m"]).toMatchObject({
      apiType: "Anthropic",
      baseUrl: "https://api.anthropic.com/v1/messages",
    });
    expect(profiles["go--m"]).toMatchObject({
      apiType: "Google",
      baseUrl:
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
    });
    expect(profiles["full--m"]?.baseUrl).toBe("http://x/v1/chat/completions");
  });

  it("skips providers and models Junie cannot load or whose IDs are unsafe file names", () => {
    const logger = createMockLogger();
    const profiles = toJunieProfiles({
      providers: {
        "no-url": { env: ["K"], models: { m: { id: "m" } } },
        bedrock: { api: "http://x", npm: "@ai-sdk/amazon-bedrock", models: { m: { id: "m" } } },
        "a--b": { api: "http://x", models: { m: { id: "m" } } },
        "../evil": { api: "http://x", models: { m: { id: "m" } } },
        empty: { api: "http://x" },
        ok: { api: "http://x", models: { "a/b": { id: "a/b" }, good: { id: "x:y" } } },
      },
      logger,
    });
    expect(Object.keys(profiles)).toEqual(["ok--good"]);
    expect(logger.warn).toHaveBeenCalledTimes(6);
  });

  it("keeps fields Rulesync has no slot for, and a hand-set apiKey when the source has no env", () => {
    const logger = createMockLogger();
    const merged = mergeJunieProfile({
      relativePath: "p.json",
      existingContent: JSON.stringify({
        id: "old",
        baseUrl: "http://x/chat/completions",
        apiType: "Google",
        apiKey: "${OLD_KEY}",
        auth: { command: "token" },
        displayName: "stale",
        efforts: ["low", "high"],
        fasterModel: { id: "small" },
      }),
      generated: { id: "new", baseUrl: "http://x/chat/completions", apiType: "OpenAICompletion" },
      logger,
    });
    expect(merged).toEqual({
      auth: { command: "token" },
      efforts: ["low", "high"],
      fasterModel: { id: "small" },
      apiKey: "${OLD_KEY}",
      id: "new",
      baseUrl: "http://x/chat/completions",
      apiType: "OpenAICompletion",
    });
    // The list comes from the merge result, `apiKey` included.
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      'Junie models: updating p.json with the generated profile; the file keeps "auth", "efforts", "fasterModel", "apiKey", which Rulesync has no slot for.',
    );
  });

  it("does not carry credential fields over to a changed baseUrl", () => {
    const logger = createMockLogger();
    const merged = mergeJunieProfile({
      relativePath: "p--m.json",
      existingContent: JSON.stringify({
        id: "m",
        baseUrl: "http://old/v1/chat/completions",
        apiType: "OpenAICompletion",
        apiKey: "${OLD_KEY}",
        auth: { command: "token" },
        extraHeaders: { Authorization: "Bearer ${OLD_TOKEN}" },
        extraBody: { tenant: "a" },
        efforts: ["low"],
      }),
      generated: {
        id: "m",
        baseUrl: "http://new/v1/chat/completions",
        apiType: "OpenAICompletion",
      },
      logger,
    });
    expect(merged).toEqual({
      efforts: ["low"],
      id: "m",
      baseUrl: "http://new/v1/chat/completions",
      apiType: "OpenAICompletion",
    });
    const messages = logger.warn.mock.calls.map(([message]) => String(message));
    expect(messages).toContainEqual(
      expect.stringContaining(
        'does not carry over "apiKey", "auth", "extraHeaders", "extraBody", which were set for the old endpoint',
      ),
    );
    expect(messages).toContainEqual(expect.stringContaining('the file keeps "efforts"'));
    expect(messages.every((m) => !m.includes("OLD_TOKEN"))).toBe(true);

    // A generated `apiKey` replaces the old one, so it is not reported as dropped.
    const withKey = createMockLogger();
    expect(
      mergeJunieProfile({
        relativePath: "p--m.json",
        existingContent: JSON.stringify({
          id: "m",
          baseUrl: "http://old/v1/chat/completions",
          apiType: "OpenAICompletion",
          apiKey: "${OLD_KEY}",
        }),
        generated: {
          id: "m",
          baseUrl: "http://new/v1/chat/completions",
          apiType: "OpenAICompletion",
          apiKey: "${NEW_KEY}",
        },
        logger: withKey,
      }),
    ).toMatchObject({ apiKey: "${NEW_KEY}" });
    expect(withKey.warn).not.toHaveBeenCalledWith(expect.stringContaining("carry over"));
  });

  it("writes the profiles and the default model, keeping other config.json keys", async () => {
    await writeFileContent(
      join(testDir, CONFIG_PATH),
      JSON.stringify({ effort: "high", hooks: { SessionStart: [] } }),
    );
    const rulesyncModels = rulesyncModelsFixture(testDir);
    const logger = createMockLogger();
    const junie = await JunieModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels,
      logger,
    });
    // `effort` is kept, but it may not fit the new custom model profile.
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("`effort`"));
    expect(JSON.parse(junie.getFileContent())).toEqual({
      effort: "high",
      hooks: { SessionStart: [] },
      model: "custom:local--qwen3-coder",
    });
    const files = await JunieModels.getAuxiliaryFiles({ outputRoot: testDir, rulesyncModels });
    expect(files).toHaveLength(1);
    expect(files[0]).toBeInstanceOf(JunieModelProfile);
    expect(files[0]!.getRelativeFilePath()).toBe("local--qwen3-coder.json");
    expect(files[0]!.isDeletable()).toBe(false);
  });

  it("resolves a default that names a model id, and skips one that names no profile", async () => {
    const byId = await JunieModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, {
        ...MODELS_SOURCE,
        default: { provider: "local", model: "ollama/qwen3-coder:30b" },
      }),
    });
    expect(JSON.parse(byId.getFileContent()).model).toBe("custom:local--qwen3-coder");

    const logger = createMockLogger();
    const builtIn = await JunieModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, {
        providers: {},
        default: { provider: "anthropic", model: "claude-sonnet-4-5" },
      }),
      logger,
    });
    expect(builtIn.getFileContent()).toBe("");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("not writing the default model"),
    );
  });

  it("uses the junie override block", async () => {
    const files = await JunieModels.getAuxiliaryFiles({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, {
        providers: { shared: { api: "http://shared", models: { m: { id: "m" } } } },
        junie: { providers: { shared: { api: "http://junie", models: { j: { id: "j" } } } } },
      }),
    });
    expect(files.map((file) => file.getRelativeFilePath())).toEqual(["shared--j.json"]);
  });

  it("imports generated profiles and the default back into the source", async () => {
    const rulesyncModels = rulesyncModelsFixture(testDir);
    const junie = await JunieModels.fromRulesyncModels({ outputRoot: testDir, rulesyncModels });
    await writeFileContent(join(testDir, CONFIG_PATH), junie.getFileContent());
    for (const file of await JunieModels.getAuxiliaryFiles({
      outputRoot: testDir,
      rulesyncModels,
    })) {
      await writeFileContent(
        join(testDir, PROFILES_DIR, file.getRelativeFilePath()),
        file.getFileContent(),
      );
    }

    const imported = await JunieModels.fromFile({ outputRoot: testDir });
    expect(imported.hasModelsContent()).toBe(true);
    expect(imported.toRulesyncModels().getJson()).toEqual({
      providers: {
        local: {
          name: "Local models",
          api: "http://127.0.0.1:5678/v1",
          env: ["LOCAL_MODELS_KEY"],
          npm: "@ai-sdk/openai-compatible",
          models: {
            "qwen3-coder": {
              id: "ollama/qwen3-coder:30b",
              name: "Qwen3 Coder 30B",
              limit: { context: 131072 },
            },
          },
        },
      },
      default: { provider: "local", model: "qwen3-coder" },
    });
  });

  it("imports hand-written profiles, reporting what it cannot carry over", async () => {
    await writeFileContent(
      join(testDir, PROFILES_DIR, "local-ollama.json"),
      JSON.stringify({
        id: "qwen3-coder:latest",
        baseUrl: "http://localhost:11434/v1/chat/completions",
        apiType: "OpenAICompletion",
        apiKey: "literal-key",
        auth: { command: "token" },
      }),
    );
    await writeFileContent(join(testDir, PROFILES_DIR, "broken.json"), "{");
    await writeFileContent(
      join(testDir, PROFILES_DIR, "bedrock.json"),
      JSON.stringify({ id: "m", baseUrl: "http://x", apiType: "Bedrock" }),
    );
    await writeFileContent(join(testDir, CONFIG_PATH), JSON.stringify({ model: "sonnet" }));
    const logger = createMockLogger();

    const junie = await JunieModels.fromFile({ outputRoot: testDir, logger });
    const json = junie.toRulesyncModels().getJson();
    expect(json).toEqual({
      providers: {
        "local-ollama": {
          api: "http://localhost:11434/v1",
          npm: "@ai-sdk/openai-compatible",
          models: { "local-ollama": { id: "qwen3-coder:latest" } },
        },
      },
    });
    const messages = logger.warn.mock.calls.map(([message]) => String(message));
    expect(messages.some((m) => m.includes("not valid JSON"))).toBe(true);
    expect(messages.some((m) => m.includes('"Bedrock"'))).toBe(true);
    expect(messages.some((m) => m.includes("`auth`"))).toBe(true);
    expect(messages.some((m) => m.includes("`apiKey`"))).toBe(true);
    expect(messages.every((m) => !m.includes("literal-key"))).toBe(true);
  });

  it("leaves an existing profile that is not a JSON object alone instead of overwriting it", async () => {
    for (const existingContent of ["{", "[1]"]) {
      const logger = createMockLogger();
      expect(
        mergeJunieProfile({
          relativePath: "p.json",
          existingContent,
          generated: { id: "m", baseUrl: "http://x/chat/completions", apiType: "OpenAICompletion" },
          logger,
        }),
      ).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("not writing p.json"));
    }

    await writeFileContent(join(testDir, PROFILES_DIR, "local--qwen3-coder.json"), "{");
    const files = await JunieModels.getAuxiliaryFiles({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir),
      logger: createMockLogger(),
    });
    expect(files).toEqual([]);
  });

  it("does not import a profile whose baseUrl lacks its API type's endpoint path", async () => {
    await writeFileContent(
      join(testDir, PROFILES_DIR, "bare.json"),
      JSON.stringify({ id: "m", baseUrl: "http://x/v1", apiType: "OpenAICompletion" }),
    );
    const logger = createMockLogger();
    const junie = await JunieModels.fromFile({ outputRoot: testDir, logger });
    expect(junie.toRulesyncModels().getJson().providers).toEqual({});
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"/chat/completions"'));
  });

  it("keeps a hand-written profile's file name and default through import and generate", async () => {
    const original = {
      id: "qwen3-coder:latest",
      baseUrl: "http://localhost:11434/v1/chat/completions",
      apiType: "OpenAICompletion",
      auth: { command: "token" },
    };
    await writeFileContent(
      join(testDir, PROFILES_DIR, "local-ollama.json"),
      JSON.stringify(original, null, 2),
    );
    const config = JSON.stringify({ model: "custom:local-ollama" }, null, 2);
    await writeFileContent(join(testDir, CONFIG_PATH), config);

    const imported = (await JunieModels.fromFile({ outputRoot: testDir })).toRulesyncModels();
    const rulesyncModels = rulesyncModelsFixture(testDir, imported.getJson());

    const junie = await JunieModels.fromRulesyncModels({ outputRoot: testDir, rulesyncModels });
    expect(JSON.parse(junie.getFileContent())).toEqual({ model: "custom:local-ollama" });
    const files = await JunieModels.getAuxiliaryFiles({ outputRoot: testDir, rulesyncModels });
    expect(files.map((file) => file.getRelativeFilePath())).toEqual(["local-ollama.json"]);
    expect(JSON.parse(files[0]!.getFileContent())).toEqual(original);
  });

  it("keeps a provider-named model's profile name when the provider gains or loses models", async () => {
    const provider = {
      api: "http://localhost:11434/v1",
      models: { "local-ollama": { id: "qwen3-coder:latest" } },
    };
    const generate = async (models: Record<string, { id: string }>) => {
      const rulesyncModels = rulesyncModelsFixture(testDir, {
        providers: { "local-ollama": { ...provider, models } },
        default: { provider: "local-ollama", model: "local-ollama" },
      });
      const junie = await JunieModels.fromRulesyncModels({ outputRoot: testDir, rulesyncModels });
      const files = await JunieModels.getAuxiliaryFiles({ outputRoot: testDir, rulesyncModels });
      return {
        model: JSON.parse(junie.getFileContent()).model,
        files: files.map((file) => file.getRelativeFilePath()),
      };
    };

    expect(await generate(provider.models)).toEqual({
      model: "custom:local-ollama",
      files: ["local-ollama.json"],
    });
    expect(await generate({ ...provider.models, big: { id: "qwen3-coder:480b" } })).toEqual({
      model: "custom:local-ollama",
      files: ["local-ollama.json", "local-ollama--big.json"],
    });
  });

  it("warns about the same model left under its earlier <provider>--<provider> name, keeping the file", async () => {
    const legacyPath = join(testDir, PROFILES_DIR, "p--p.json");
    const legacy = JSON.stringify({
      id: "m",
      baseUrl: "http://x/v1/chat/completions",
      apiType: "OpenAICompletion",
    });
    await writeFileContent(legacyPath, legacy);
    await writeFileContent(
      join(testDir, ".rulesync", "models.jsonc"),
      JSON.stringify({
        providers: { p: { api: "http://x/v1", models: { p: { id: "m" }, q: { id: "n" } } } },
      }),
    );
    const logger = createMockLogger();
    const processor = new ModelsProcessor({ outputRoot: testDir, toolTarget: "junie", logger });

    const files = await processor.convertRulesyncFilesToToolFiles(
      await processor.loadRulesyncFiles(),
    );
    await processor.writeAiFiles(files);

    expect(
      files
        .filter((file) => file instanceof JunieModelProfile)
        .map((file) => file.getRelativeFilePath()),
    ).toEqual(["p.json", "p--q.json"]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`${join(PROFILES_DIR, "p--p.json")} holds provider "p"'s model "p"`),
    );
    expect(await readFileContent(legacyPath)).toBe(legacy);
  });

  it("leaves a provider-named profile of another model at another endpoint alone", async () => {
    const handWritten = JSON.stringify({
      id: "someone-elses-model",
      baseUrl: "http://elsewhere/v1/chat/completions",
      apiType: "OpenAICompletion",
      extraHeaders: { "X-Team": "a" },
    });
    await writeFileContent(join(testDir, PROFILES_DIR, "p.json"), handWritten);
    await writeFileContent(
      join(testDir, ".rulesync", "models.jsonc"),
      JSON.stringify({
        providers: { p: { api: "http://x/v1", models: { p: { id: "m" } } } },
        default: { provider: "p", model: "p" },
      }),
    );
    const logger = createMockLogger();
    const processor = new ModelsProcessor({ outputRoot: testDir, toolTarget: "junie", logger });

    const files = await processor.convertRulesyncFilesToToolFiles(
      await processor.loadRulesyncFiles(),
    );
    await processor.writeAiFiles(files);

    expect(files.filter((file) => file instanceof JunieModelProfile)).toEqual([]);
    expect(await readFileContent(join(testDir, PROFILES_DIR, "p.json"))).toBe(handWritten);
    // `custom:p` would now name the hand-written profile, so no default is written.
    expect(await fileExists(join(testDir, CONFIG_PATH))).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("not writing the default model: Rulesync leaves"),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /not writing .*p\.json: it holds a profile of the model "someone-elses-model" at "http:\/\/elsewhere\/v1\/chat\/completions".*rename the file, or give the model another key/,
      ),
    );
  });

  it("warns when a provider-named model's profile lands on another model at the same endpoint", async () => {
    await writeFileContent(
      join(testDir, PROFILES_DIR, "p.json"),
      JSON.stringify({
        id: "someone-elses-model",
        baseUrl: "http://x/v1/chat/completions",
        apiType: "OpenAICompletion",
        extraHeaders: { "X-Team": "a" },
      }),
    );
    const logger = createMockLogger();

    const files = await JunieModels.getAuxiliaryFiles({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, {
        providers: { p: { api: "http://x/v1", models: { p: { id: "m" } } } },
      }),
      logger,
    });

    expect(files.map((file) => file.getRelativeFilePath())).toEqual(["p.json"]);
    expect(JSON.parse(files[0]!.getFileContent())).toMatchObject({
      id: "m",
      extraHeaders: { "X-Team": "a" },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /p\.json holds a profile of the model "someone-elses-model".*the file keeps "extraHeaders"\./,
      ),
    );
  });

  it("does not warn when a provider-named model's profile is its own round trip", async () => {
    await writeFileContent(
      join(testDir, PROFILES_DIR, "local-ollama.json"),
      JSON.stringify({
        id: "qwen3-coder:latest",
        baseUrl: "http://localhost:11434/v1/chat/completions",
        apiType: "OpenAICompletion",
        auth: { command: "token" },
      }),
    );
    const imported = (await JunieModels.fromFile({ outputRoot: testDir })).toRulesyncModels();
    const logger = createMockLogger();

    await JunieModels.getAuxiliaryFiles({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, imported.getJson()),
      logger,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("imports a model found under both profile names from the provider-named one only", async () => {
    const profile = (id: string, host: string, providerName: string) =>
      JSON.stringify({
        id,
        baseUrl: `http://${host}/v1/chat/completions`,
        apiType: "OpenAICompletion",
        providerName,
      });
    // `p--p.json` sorts first; it must not supply the provider's fields either.
    await writeFileContent(
      join(testDir, PROFILES_DIR, "p--p.json"),
      profile("old", "stale", "Stale name"),
    );
    await writeFileContent(join(testDir, PROFILES_DIR, "p.json"), profile("new", "x", "Current"));
    await writeFileContent(
      join(testDir, PROFILES_DIR, "p--q.json"),
      profile("other", "x", "Current"),
    );
    const logger = createMockLogger();

    const junie = await JunieModels.fromFile({ outputRoot: testDir, logger });

    expect(junie.toRulesyncModels().getJson().providers).toEqual({
      p: {
        name: "Current",
        api: "http://x/v1",
        npm: "@ai-sdk/openai-compatible",
        models: { p: { id: "new" }, q: { id: "other" } },
      },
    });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        `ignoring profile "p--p": it stands for the same model as profile "p"`,
      ),
    );
  });

  it("still imports a <provider>--<provider> profile when the provider-named one is unusable", async () => {
    await writeFileContent(
      join(testDir, PROFILES_DIR, "p--p.json"),
      JSON.stringify({
        id: "m",
        baseUrl: "http://x/v1/chat/completions",
        apiType: "OpenAICompletion",
      }),
    );
    await writeFileContent(join(testDir, PROFILES_DIR, "p.json"), "{");
    const logger = createMockLogger();

    const junie = await JunieModels.fromFile({ outputRoot: testDir, logger });

    expect(junie.toRulesyncModels().getJson().providers).toEqual({
      p: { api: "http://x/v1", npm: "@ai-sdk/openai-compatible", models: { p: { id: "m" } } },
    });
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("ignoring profile"));
  });

  it("reads nothing from an unrelated config.json", async () => {
    await writeFileContent(join(testDir, CONFIG_PATH), JSON.stringify({ hooks: {} }));
    const junie = await JunieModels.fromFile({ outputRoot: testDir });
    expect(junie.hasModelsContent()).toBe(false);
  });

  it("generates through the processor at project scope without creating an empty config", async () => {
    await writeFileContent(
      join(testDir, ".rulesync", "models.jsonc"),
      JSON.stringify({ providers: MODELS_SOURCE.providers }),
    );
    const processor = new ModelsProcessor({
      outputRoot: testDir,
      toolTarget: "junie",
      logger: createMockLogger(),
    });
    const files = await processor.convertRulesyncFilesToToolFiles(
      await processor.loadRulesyncFiles(),
    );
    await processor.writeAiFiles(files);
    expect(
      JSON.parse(await readFileContent(join(testDir, PROFILES_DIR, "local--qwen3-coder.json"))),
    ).toMatchObject({ apiType: "OpenAICompletion" });
    expect(ModelsProcessor.getToolTargets()).toContain("junie");
    expect(ModelsProcessor.getToolTargets({ global: true })).toContain("junie");
  });
});
