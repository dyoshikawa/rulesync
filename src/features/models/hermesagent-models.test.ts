import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { MODELS_SOURCE, rulesyncModelsFixture } from "../../test-utils/models-fixtures.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { fileExists, readFileContent, writeFileContent } from "../../utils/file.js";
import {
  HermesagentModels,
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
    expect(written).not.toContain("extra_headers");
    expect(written).toContain("provider: custom:local");
    expect(written).toContain("default: ollama/qwen3-coder:30b");
    expect(hermes.toRulesyncModels().getJson().default).toEqual({
      provider: "local",
      model: "ollama/qwen3-coder:30b",
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("replacing provider(s)"));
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
