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
  HermesagentModels,
  mergeHermesProvider,
  toHermesCustomProviderSlug,
  toHermesProvider,
} from "./hermesagent-models.js";
import { ModelsProcessor } from "./models-processor.js";

const CONFIG_PATH = join(".hermes", "config.yaml");

describe.skipIf(process.platform === "win32")("Hermes Agent models mapping", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  const originalHermesHome = process.env.HERMES_HOME;

  beforeEach(async () => {
    delete process.env.HERMES_HOME;
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
    if (originalHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = originalHermesHome;
  });

  const generate = async ({
    source,
    logger = createMockLogger(),
  }: {
    source?: unknown;
    logger?: ReturnType<typeof createMockLogger>;
  } = {}): Promise<void> => {
    const processor = new ModelsProcessor({
      outputRoot: testDir,
      toolTarget: "hermesagent",
      global: true,
      logger,
    });
    await processor.writeAiFiles(
      await processor.convertRulesyncFilesToToolFiles([rulesyncModelsFixture(testDir, source)]),
    );
  };

  it("maps a provider to a named custom provider that names its key's variable", () => {
    expect(toHermesProvider({ id: "local", provider: MODELS_SOURCE.providers.local })).toEqual({
      name: "Local models",
      api: "http://127.0.0.1:5678/v1",
      key_env: "LOCAL_MODELS_KEY",
      transport: "chat_completions",
      models: { "ollama/qwen3-coder:30b": { context_length: 131072 } },
    });
  });

  it("maps packages to transports, and skips a provider without a base URL", () => {
    expect(
      toHermesProvider({ id: "a", provider: { api: "http://x", npm: "@ai-sdk/anthropic" } }),
    ).toEqual({ api: "http://x", transport: "anthropic_messages" });
    expect(
      toHermesProvider({ id: "o", provider: { api: "http://x", npm: "@ai-sdk/openai" } }),
    ).toEqual({ api: "http://x", transport: "codex_responses" });
    const logger = createMockLogger();
    expect(
      toHermesProvider({ id: "g", provider: { api: "http://x", npm: "@ai-sdk/google" }, logger }),
    ).toEqual({ api: "http://x" });
    expect(toHermesProvider({ id: "b", provider: { env: ["K"] }, logger })).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it("uses Hermes' custom:<key> identity", () => {
    expect(toHermesCustomProviderSlug("Local Box")).toBe("custom:local-box");
    expect(toHermesCustomProviderSlug("custom:work")).toBe("custom:work");
  });

  it("merges providers and the default into config.yaml and keeps everything else", async () => {
    await writeFileContent(
      join(testDir, CONFIG_PATH),
      [
        "model:",
        "  default: anthropic/claude-sonnet-4",
        "  provider: openrouter",
        "  context_length: 64000",
        "providers:",
        "  openrouter:",
        "    request_timeout_seconds: 300",
        "  local:",
        "    api: http://old/v1",
        "    extra_headers:",
        "      x: y",
        "mcp_servers:",
        "  fs:",
        "    command: npx",
        "",
      ].join("\n"),
    );
    const logger = createMockLogger();
    await generate({ logger });

    const hermes = await HermesagentModels.fromFile({ outputRoot: testDir, global: true });
    const written = await readFileContent(join(testDir, CONFIG_PATH));
    expect(written).toContain("request_timeout_seconds: 300");
    expect(written).toContain("command: npx");
    expect(written).toContain("context_length: 64000");
    // Fields Rulesync has no slot for are kept on the updated entry.
    expect(written).toContain("extra_headers");
    expect(written).not.toContain("http://old/v1");
    expect(written).toContain("provider: custom:local");
    expect(written).toContain("default: ollama/qwen3-coder:30b");
    expect(hermes.toRulesyncModels().getJson().default).toEqual({
      provider: "local",
      model: "ollama/qwen3-coder:30b",
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("updating provider(s)"));
  });

  it("keeps a provider's credentials through import and generate", async () => {
    await writeFileContent(
      join(testDir, CONFIG_PATH),
      [
        "providers:",
        "  work:",
        "    api: https://gpu.example.com/v1",
        "    key_cmd: my-auth-cli print-token",
        "    extra_headers:",
        "      x-team: core",
        "    models:",
        "      llama3:",
        "        context_length: 65536",
        "        supports_vision: true",
        "  keyed:",
        "    base_url: http://keyed/v1",
        "    api_key: sk-literal",
        "",
      ].join("\n"),
    );
    const imported = (
      await HermesagentModels.fromFile({ outputRoot: testDir, global: true })
    ).toRulesyncModels();
    await generate({ source: imported.getJson() });

    const hermes = await HermesagentModels.fromFile({ outputRoot: testDir, global: true });
    const written = await readFileContent(join(testDir, CONFIG_PATH));
    expect(written).toContain("key_cmd: my-auth-cli print-token");
    expect(written).toContain("x-team: core");
    expect(written).toContain("api_key: sk-literal");
    expect(written).toContain("supports_vision: true");
    expect(hermes.toRulesyncModels().getJson()).toEqual(imported.getJson());
  });

  it("writes a default whose provider has no api as the built-in provider", async () => {
    const logger = createMockLogger();
    await writeFileContent(join(testDir, CONFIG_PATH), "model:\n  provider: openrouter\n");
    await generate({
      source: {
        providers: { anthropic: { env: ["ANTHROPIC_API_KEY"] } },
        default: { provider: "anthropic", model: "claude-sonnet-4-5" },
      },
      logger,
    });
    const written = await readFileContent(join(testDir, CONFIG_PATH));
    expect(written).toMatch(/model:\n\s+provider: anthropic\n\s+default: claude-sonnet-4-5/);
    expect(written).not.toContain("providers:");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Hermes reads the ID as a built-in provider"),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("resolves it as a built-in provider ID"),
    );
  });

  it("writes a default whose non-built-in provider has no api as given, with a warning", async () => {
    const logger = createMockLogger();
    await generate({
      source: {
        providers: { my_box: { env: ["K"] } },
        default: { provider: "my_box", model: "m" },
      },
      logger,
    });
    expect(await readFileContent(join(testDir, CONFIG_PATH))).toMatch(
      /model:\n\s+provider: my_box\n\s+default: m/,
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('names provider "my_box", which has no `api`'),
    );
  });

  it("warns about a kept key_cmd / api_key next to a generated key_env, and a kept enabled: false", () => {
    const logger = createMockLogger();
    const merged = mergeHermesProvider({
      id: "work",
      existing: { api: "http://old", key_cmd: "mint", api_key: "sk-x", enabled: false },
      generated: { api: "http://new", key_env: "WORK_KEY" },
      logger,
    });
    expect(merged).toEqual({
      key_cmd: "mint",
      api_key: "sk-x",
      enabled: false,
      api: "http://new",
      key_env: "WORK_KEY",
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("`key_cmd` and `api_key`"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("enabled: false"));
  });

  it("accepts a config.yaml that holds only comments", async () => {
    await writeFileContent(join(testDir, CONFIG_PATH), "# Hermes settings\n# none yet\n");
    await generate();
    expect(await readFileContent(join(testDir, CONFIG_PATH))).toContain("custom:local");
  });

  it("resolves a custom:<slug> shared by two keys to the first one in the file", async () => {
    await writeFileContent(
      join(testDir, CONFIG_PATH),
      "model:\n  provider: custom:box\n  default: m\nproviders:\n  Box:\n    api: http://a/v1\n  box:\n    api: http://b/v1\n",
    );
    const hermes = await HermesagentModels.fromFile({ outputRoot: testDir, global: true });
    expect(hermes.toRulesyncModels().getJson().default?.provider).toBe("Box");
  });

  it("resolves a custom:<slug> default to the provider key with that slug", async () => {
    await writeFileContent(
      join(testDir, CONFIG_PATH),
      "model:\n  provider: custom:local-box\n  default: m\nproviders:\n  Local Box:\n    api: http://x/v1\n",
    );
    const hermes = await HermesagentModels.fromFile({ outputRoot: testDir, global: true });
    expect(hermes.toRulesyncModels().getJson().default).toEqual({
      provider: "Local Box",
      model: "m",
    });
  });

  it("refuses to rewrite a config.yaml whose root is not a mapping", async () => {
    await writeFileContent(join(testDir, CONFIG_PATH), "- just\n- a list\n");
    await expect(
      HermesagentModels.fromRulesyncModels({
        outputRoot: testDir,
        global: true,
        rulesyncModels: rulesyncModelsFixture(testDir),
      }),
    ).rejects.toThrow();
  });

  it("writes a built-in default provider as is", async () => {
    await generate({
      source: { providers: {}, default: { provider: "openrouter", model: "x/y" } },
    });
    const written = await readFileContent(join(testDir, CONFIG_PATH));
    expect(written).toMatch(/model:\n\s+provider: openrouter\n\s+default: x\/y/);
  });

  it("does not create config.yaml when there is nothing to write", async () => {
    await generate({ source: { providers: { b: { env: ["K"] } } } });
    expect(await fileExists(join(testDir, CONFIG_PATH))).toBe(false);
  });

  it("imports named providers and the default, but no literal key or tuning block", async () => {
    await writeFileContent(
      join(testDir, CONFIG_PATH),
      [
        "model:",
        "  provider: custom:work",
        "  default: llama3",
        "providers:",
        "  work:",
        "    name: Work GPU",
        "    base_url: https://gpu.example.com/v1",
        "    key_env: CORP_API_KEY",
        "    api_mode: anthropic_messages",
        "    models:",
        "      llama3:",
        "        context_length: 65536",
        "  keyed:",
        "    api: http://keyed/v1",
        "    api_key: sk-literal",
        "  hidden:",
        "    api: http://hidden/v1",
        "    enabled: false",
        "  openrouter:",
        "    request_timeout_seconds: 300",
        "",
      ].join("\n"),
    );
    const logger = createMockLogger();
    const hermes = await HermesagentModels.fromFile({ outputRoot: testDir, global: true, logger });
    expect(hermes.hasModelsContent()).toBe(true);
    const json = hermes.toRulesyncModels().getJson();
    expect(json).toEqual({
      providers: {
        work: {
          name: "Work GPU",
          api: "https://gpu.example.com/v1",
          env: ["CORP_API_KEY"],
          npm: "@ai-sdk/anthropic",
          models: { llama3: { id: "llama3", limit: { context: 65536 } } },
        },
        keyed: { api: "http://keyed/v1" },
      },
      default: { provider: "work", model: "llama3" },
    });
    expect(JSON.stringify(json)).not.toContain("sk-literal");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"keyed"'));
  });

  it.each(Object.entries(CREDENTIAL_BASE_URLS))(
    "does not import a provider whose endpoint has %s, which may hold a key",
    async (_, url) => {
      await writeFileContent(
        join(testDir, CONFIG_PATH),
        [
          "model:",
          "  provider: custom:corp",
          "  default: m1",
          "providers:",
          "  corp:",
          `    base_url: ${JSON.stringify(url)}`,
          "    key_env: CORP_KEY",
          "    models:",
          "      m1: {}",
          "  corp-api:",
          `    api: ${JSON.stringify(url)}`,
          "  corp-url:",
          `    url: ${JSON.stringify(url)}`,
          "  local:",
          "    api: http://local/v1",
          "",
        ].join("\n"),
      );
      const logger = createMockLogger();
      const hermes = await HermesagentModels.fromFile({
        outputRoot: testDir,
        global: true,
        logger,
      });

      // Import asks for content first, then converts: each provider is still
      // reported once.
      expect(hermes.hasModelsContent()).toBe(true);
      const json = hermes.toRulesyncModels().getJson();

      expect(json.providers).toEqual({ local: { api: "http://local/v1" } });
      expect(json.default).toBeUndefined();
      expect(JSON.stringify(json)).not.toContain("LITERAL");
      expectRefusedBaseUrlWarnings({
        messages: warnedMessages(logger),
        providerIds: ["corp", "corp-api", "corp-url"],
      });
      expect(warnedMessages(logger)).toContain(
        `Hermes Agent models: the default model names provider "corp", which is skipped for its base URL, so the default is not imported or converted either.`,
      );
    },
  );

  it("imports nothing from a config without providers or a default", async () => {
    await writeFileContent(join(testDir, CONFIG_PATH), "model: some-model\nterminal: {}\n");
    const hermes = await HermesagentModels.fromFile({ outputRoot: testDir, global: true });
    expect(hermes.hasModelsContent()).toBe(false);
  });

  it("is global-only", () => {
    expect(ModelsProcessor.getToolTargets()).not.toContain("hermesagent");
    expect(ModelsProcessor.getToolTargets({ global: true })).toContain("hermesagent");
  });
});

describe("Hermes Agent models paths", () => {
  const originalHermesHome = process.env.HERMES_HOME;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = originalHermesHome;
  });

  it("writes the platform profile's config.yaml when HERMES_HOME is unset", () => {
    delete process.env.HERMES_HOME;
    expect(HermesagentModels.getSettablePaths()).toEqual({
      relativeDirPath:
        process.platform === "win32" ? join("AppData", "Local", "hermes") : ".hermes",
      relativeFilePath: "config.yaml",
    });
  });

  it("writes %LOCALAPPDATA%\\hermes on Windows", () => {
    delete process.env.HERMES_HOME;
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    expect(HermesagentModels.getSettablePaths()).toEqual({
      relativeDirPath: join("AppData", "Local", "hermes"),
      relativeFilePath: "config.yaml",
    });
  });

  it("writes config.yaml at the profile root when HERMES_HOME names it", () => {
    process.env.HERMES_HOME = "/custom-hermes";
    expect(HermesagentModels.getSettablePaths()).toEqual({
      relativeDirPath: ".",
      relativeFilePath: "config.yaml",
    });
  });
});
