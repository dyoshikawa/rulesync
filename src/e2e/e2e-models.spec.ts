import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { RULESYNC_MODELS_RELATIVE_FILE_PATH } from "../constants/rulesync-paths.js";
import { ModelsProcessor } from "../features/models/models-processor.js";
import { readFileContent, writeFileContent } from "../utils/file.js";
import { getHermesagentGlobalDir } from "../utils/hermesagent.js";
import {
  assertGenerateMatrixCoversTargets,
  runGenerate,
  runImport,
  useGlobalTestDirectories,
  useTestDirectory,
} from "./e2e-helper.js";

const SOURCE = {
  providers: {
    local: {
      npm: "@ai-sdk/openai-compatible",
      api: "http://127.0.0.1:5678/v1",
      env: ["LOCAL_MODELS_KEY"],
      models: {
        "qwen3-coder": {
          id: "qwen3-coder",
          limit: { context: 131072, output: 16384 },
          tool_call: true,
        },
      },
    },
  },
  default: { provider: "local", model: "qwen3-coder" },
};

// `local` is a provider Goose ships (its local inference), and Rulesync never
// writes a custom provider over one, so Goose gets the same provider under
// another ID.
const GOOSE_SOURCE = {
  providers: { local_models: SOURCE.providers.local },
  default: { provider: "local_models", model: "qwen3-coder" },
};

type OpencodeConfigJson = {
  model?: string;
  provider?: Record<string, unknown>;
  providers?: Record<string, unknown>;
};

const modelsGenerateTargets = [
  {
    target: "opencode",
    assert: (written: OpencodeConfigJson) => {
      expect(written.providers?.local).toEqual({
        env: ["LOCAL_MODELS_KEY"],
        package: "aisdk:@ai-sdk/openai-compatible",
        settings: { baseURL: "http://127.0.0.1:5678/v1" },
        models: {
          "qwen3-coder": {
            capabilities: { tools: true },
            limit: { context: 131072, output: 16384 },
          },
        },
      });
    },
  },
  {
    target: "opencodev1",
    assert: (written: OpencodeConfigJson) => {
      expect(written.provider?.local).toEqual({
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "http://127.0.0.1:5678/v1", apiKey: "{env:LOCAL_MODELS_KEY}" },
        models: {
          "qwen3-coder": { limit: { context: 131072, output: 16384 }, tool_call: true },
        },
      });
    },
  },
] as const;

describe("e2e: models", () => {
  const { getTestDir } = useTestDirectory();

  it.each(modelsGenerateTargets)(
    "generates $target provider config from models.jsonc",
    async ({ target, assert }) => {
      const testDir = getTestDir();
      await writeFileContent(
        join(testDir, RULESYNC_MODELS_RELATIVE_FILE_PATH),
        JSON.stringify(SOURCE),
      );

      await runGenerate({ target, features: "models" });

      const written: OpencodeConfigJson = JSON.parse(
        await readFileContent(join(testDir, "opencode.jsonc")),
      );
      expect(written.model).toBe("local/qwen3-coder");
      assert(written);
    },
  );

  it("generates junie model profiles and default model, and imports them back", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, RULESYNC_MODELS_RELATIVE_FILE_PATH),
      JSON.stringify(SOURCE),
    );
    await writeFileContent(
      join(testDir, ".junie", "config.json"),
      JSON.stringify({ effort: "high" }),
    );

    await runGenerate({ target: "junie", features: "models" });

    expect(
      JSON.parse(
        await readFileContent(join(testDir, ".junie", "models", "local--qwen3-coder.json")),
      ),
    ).toEqual({
      id: "qwen3-coder",
      baseUrl: "http://127.0.0.1:5678/v1/chat/completions",
      apiType: "OpenAICompletion",
      apiKey: "${LOCAL_MODELS_KEY}",
      maxContextLength: 131072,
    });
    expect(JSON.parse(await readFileContent(join(testDir, ".junie", "config.json")))).toEqual({
      effort: "high",
      model: "custom:local--qwen3-coder",
    });

    await runImport({ target: "junie", features: "models" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MODELS_RELATIVE_FILE_PATH)),
    );
    expect(imported.providers.local).toEqual({
      api: "http://127.0.0.1:5678/v1",
      env: ["LOCAL_MODELS_KEY"],
      npm: "@ai-sdk/openai-compatible",
      models: { "qwen3-coder": { id: "qwen3-coder", limit: { context: 131072 } } },
    });
    expect(imported.default).toEqual({ provider: "local", model: "qwen3-coder" });
  });

  it("generates the Qwen Code model catalog and default model, and imports them back", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, RULESYNC_MODELS_RELATIVE_FILE_PATH),
      JSON.stringify(SOURCE),
    );
    await writeFileContent(
      join(testDir, ".qwen", "settings.json"),
      JSON.stringify({ mcpServers: { s: { command: "x" } } }),
    );

    await runGenerate({ target: "qwencode", features: "models" });

    expect(JSON.parse(await readFileContent(join(testDir, ".qwen", "settings.json")))).toEqual({
      mcpServers: { s: { command: "x" } },
      modelProviders: {
        local: [
          {
            id: "qwen3-coder",
            envKey: "LOCAL_MODELS_KEY",
            baseUrl: "http://127.0.0.1:5678/v1",
            generationConfig: { contextWindowSize: 131072 },
          },
        ],
      },
      providerProtocol: { local: "openai" },
      model: { name: "qwen3-coder", baseUrl: "http://127.0.0.1:5678/v1" },
      security: { auth: { selectedType: "openai" } },
    });

    await runImport({ target: "qwencode", features: "models" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MODELS_RELATIVE_FILE_PATH)),
    );
    expect(imported.providers.local).toEqual({
      api: "http://127.0.0.1:5678/v1",
      env: ["LOCAL_MODELS_KEY"],
      npm: "@ai-sdk/openai-compatible",
      models: { "qwen3-coder": { id: "qwen3-coder", limit: { context: 131072 } } },
    });
    expect(imported.default).toEqual({ provider: "local", model: "qwen3-coder" });
  });

  it("generates Factory Droid custom models beside the user's own, and imports them back", async () => {
    const testDir = getTestDir();
    const own = { model: "mine", baseUrl: "https://mine.example/v1", provider: "openai" };
    await writeFileContent(
      join(testDir, RULESYNC_MODELS_RELATIVE_FILE_PATH),
      JSON.stringify(SOURCE),
    );
    await writeFileContent(
      join(testDir, ".factory", "settings.json"),
      JSON.stringify({ enableDroidShield: true, customModels: [own] }),
    );

    await runGenerate({ target: "factorydroid", features: "models" });

    expect(JSON.parse(await readFileContent(join(testDir, ".factory", "settings.json")))).toEqual({
      enableDroidShield: true,
      customModels: [
        own,
        {
          id: "custom:rulesync/local/qwen3-coder",
          model: "qwen3-coder",
          baseUrl: "http://127.0.0.1:5678/v1",
          apiKey: "${LOCAL_MODELS_KEY}",
          provider: "generic-chat-completion-api",
          maxOutputTokens: 16384,
          maxContextLimit: 114688,
        },
      ],
      model: "custom:rulesync/local/qwen3-coder",
    });

    await runImport({ target: "factorydroid", features: "models" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MODELS_RELATIVE_FILE_PATH)),
    );
    expect(Object.keys(imported.providers)).toEqual(["local", "mine-example"]);
    expect(imported.default).toEqual({ provider: "local", model: "qwen3-coder" });
  });

  it("imports opencode provider config back into models.jsonc", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        providers: {
          local: {
            env: ["LOCAL_MODELS_KEY"],
            settings: { baseURL: "http://127.0.0.1:5678/v1" },
            models: { "qwen3-coder": { limit: { context: 131072, output: 16384 } } },
          },
        },
        model: "local/qwen3-coder",
      }),
    );

    await runImport({ target: "opencode", features: "models" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MODELS_RELATIVE_FILE_PATH)),
    );
    expect(imported.providers.local.api).toBe("http://127.0.0.1:5678/v1");
    expect(imported.providers.local.env).toEqual(["LOCAL_MODELS_KEY"]);
    expect(imported.default).toEqual({ provider: "local", model: "qwen3-coder" });
  });

  it("writes opencode provider discovery and keeps hand-written provider keys", async () => {
    const testDir = getTestDir();
    const gateway = {
      api: "https://gw.example/v1",
      env: ["GW_KEY"],
      npm: "@opencode/ai/providers/openai-compatible",
    };
    await writeFileContent(
      join(testDir, RULESYNC_MODELS_RELATIVE_FILE_PATH),
      JSON.stringify({
        providers: { gw: gateway },
        opencode: { providers: { gw: { ...gateway, discovery: { format: "openai" } } } },
      }),
    );
    await writeFileContent(
      join(testDir, "opencode.jsonc"),
      JSON.stringify({ providers: { gw: { headers: { "X-Tenant": "eng" } } } }),
    );

    await runGenerate({ target: "opencode", features: "models" });

    const written: OpencodeConfigJson = JSON.parse(
      await readFileContent(join(testDir, "opencode.jsonc")),
    );
    expect(written.providers?.gw).toEqual({
      headers: { "X-Tenant": "eng" },
      env: ["GW_KEY"],
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "https://gw.example/v1" },
      discovery: { format: "openai" },
    });

    await runImport({ target: "opencode", features: "models" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_MODELS_RELATIVE_FILE_PATH)),
    );
    expect(imported.providers.gw.discovery).toBeUndefined();
    expect(imported.opencode.providers.gw.discovery).toEqual({ format: "openai" });
  });

  it("covers every models target in the generate matrix", () => {
    assertGenerateMatrixCoversTargets({
      processor: ModelsProcessor,
      testedTargets: [
        ...modelsGenerateTargets.map(({ target }) => target),
        "factorydroid",
        "junie",
        "qwencode",
      ],
    });
  });
});

describe("e2e: models (global mode)", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  const modelsGlobalTargets = [
    { target: "factorydroid", outputPath: join(".factory", "settings.json") },
    {
      target: "goose",
      outputPath: join(".config", "goose", "custom_providers", "local_models.json"),
    },
    { target: "hermesagent", outputPath: join(getHermesagentGlobalDir(), "config.yaml") },
    { target: "junie", outputPath: join(".junie", "models", "local--qwen3-coder.json") },
    { target: "opencode", outputPath: join(".config", "opencode", "opencode.jsonc") },
    { target: "opencodev1", outputPath: join(".config", "opencode", "opencode.jsonc") },
    { target: "pi", outputPath: join(".pi", "agent", "models.json") },
    { target: "qwencode", outputPath: join(".qwen", "settings.json") },
  ] as const;

  it.each(modelsGlobalTargets)(
    "generates $target global provider config from models.jsonc",
    async ({ target, outputPath }) => {
      const homeDir = getHomeDir();
      await writeFileContent(
        join(getProjectDir(), RULESYNC_MODELS_RELATIVE_FILE_PATH),
        JSON.stringify(target === "goose" ? GOOSE_SOURCE : SOURCE),
      );

      await runGenerate({
        target,
        features: "models",
        global: true,
        env: { HOME_DIR: homeDir, NODE_ENV: "e2e" },
      });

      expect(await readFileContent(join(homeDir, outputPath))).toContain(
        "http://127.0.0.1:5678/v1",
      );
    },
  );

  it("writes Pi's models.json and default model, and imports them back", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const env = { HOME_DIR: homeDir, NODE_ENV: "e2e" };
    await writeFileContent(
      join(projectDir, RULESYNC_MODELS_RELATIVE_FILE_PATH),
      JSON.stringify(SOURCE),
    );
    await writeFileContent(
      join(homeDir, ".pi", "agent", "settings.json"),
      JSON.stringify({ theme: "dark" }),
    );

    await runGenerate({ target: "pi", features: "models", global: true, env });

    expect(JSON.parse(await readFileContent(join(homeDir, ".pi", "agent", "models.json")))).toEqual(
      {
        $schema: "https://pi.dev/schemas/models.schema.json",
        providers: {
          local: {
            baseUrl: "http://127.0.0.1:5678/v1",
            api: "openai-completions",
            apiKey: "${LOCAL_MODELS_KEY}",
            models: [{ id: "qwen3-coder", contextWindow: 131072, maxTokens: 16384 }],
          },
        },
      },
    );
    expect(
      JSON.parse(await readFileContent(join(homeDir, ".pi", "agent", "settings.json"))),
    ).toEqual({ theme: "dark", defaultProvider: "local", defaultModel: "qwen3-coder" });

    // Global import writes the source tree under the home directory.
    await runImport({ target: "pi", features: "models", global: true, env });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_MODELS_RELATIVE_FILE_PATH)),
    );
    expect(imported.providers.local).toEqual({
      api: "http://127.0.0.1:5678/v1",
      env: ["LOCAL_MODELS_KEY"],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "qwen3-coder": { id: "qwen3-coder", limit: { context: 131072, output: 16384 } },
      },
    });
    expect(imported.default).toEqual({ provider: "local", model: "qwen3-coder" });
  });

  it("writes Goose's custom provider and active model, and imports them back", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const env = { HOME_DIR: homeDir, NODE_ENV: "e2e" };
    await writeFileContent(
      join(projectDir, RULESYNC_MODELS_RELATIVE_FILE_PATH),
      JSON.stringify(GOOSE_SOURCE),
    );
    await writeFileContent(join(homeDir, ".config", "goose", "config.yaml"), "GOOSE_MODE: auto\n");

    await runGenerate({ target: "goose", features: "models", global: true, env });

    expect(
      JSON.parse(
        await readFileContent(
          join(homeDir, ".config", "goose", "custom_providers", "local_models.json"),
        ),
      ),
    ).toEqual({
      name: "local_models",
      engine: "openai",
      display_name: "local_models",
      api_key_env: "LOCAL_MODELS_KEY",
      base_url: "http://127.0.0.1:5678/v1",
      models: [{ name: "qwen3-coder", context_limit: 131072 }],
      requires_auth: true,
      dynamic_models: false,
    });
    const config = await readFileContent(join(homeDir, ".config", "goose", "config.yaml"));
    expect(config).toContain("GOOSE_MODE: auto");
    expect(config).toContain("active_provider: local_models");
    expect(config).toContain("model: qwen3-coder");

    await runImport({ target: "goose", features: "models", global: true, env });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_MODELS_RELATIVE_FILE_PATH)),
    );
    expect(imported.providers.local_models).toEqual({
      api: "http://127.0.0.1:5678/v1",
      env: ["LOCAL_MODELS_KEY"],
      npm: "@ai-sdk/openai-compatible",
      models: { "qwen3-coder": { id: "qwen3-coder", limit: { context: 131072 } } },
    });
    expect(imported.default).toEqual({ provider: "local_models", model: "qwen3-coder" });
  });

  it("writes Hermes Agent's named provider and default model, and imports them back", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const env = { HOME_DIR: homeDir, NODE_ENV: "e2e" };
    await writeFileContent(
      join(projectDir, RULESYNC_MODELS_RELATIVE_FILE_PATH),
      JSON.stringify(SOURCE),
    );
    await writeFileContent(
      join(homeDir, getHermesagentGlobalDir(), "config.yaml"),
      "terminal:\n  backend: local\n",
    );

    await runGenerate({ target: "hermesagent", features: "models", global: true, env });

    const config = await readFileContent(join(homeDir, getHermesagentGlobalDir(), "config.yaml"));
    expect(config).toContain("backend: local");
    expect(config).toContain("api: http://127.0.0.1:5678/v1");
    expect(config).toContain("key_env: LOCAL_MODELS_KEY");
    expect(config).toContain("transport: chat_completions");
    expect(config).toContain("provider: custom:local");
    expect(config).toContain("default: qwen3-coder");

    await runImport({ target: "hermesagent", features: "models", global: true, env });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_MODELS_RELATIVE_FILE_PATH)),
    );
    expect(imported.providers.local).toEqual({
      api: "http://127.0.0.1:5678/v1",
      env: ["LOCAL_MODELS_KEY"],
      npm: "@ai-sdk/openai-compatible",
      models: { "qwen3-coder": { id: "qwen3-coder", limit: { context: 131072 } } },
    });
    expect(imported.default).toEqual({ provider: "local", model: "qwen3-coder" });
  });

  it("covers every models target in the global generate matrix", () => {
    assertGenerateMatrixCoversTargets({
      processor: ModelsProcessor,
      testedTargets: modelsGlobalTargets.map(({ target }) => target),
      global: true,
    });
  });
});
