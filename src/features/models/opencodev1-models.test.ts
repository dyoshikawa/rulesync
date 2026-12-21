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
import { toOpencodeV1ApiKey, toOpencodeV1Providers } from "./opencode-models.js";
import { Opencodev1Models } from "./opencodev1-models.js";

describe("OpenCode V1 mapping", () => {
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

  it("maps providers with {env:VAR} keys and never a literal key", () => {
    const out = toOpencodeV1Providers(MODELS_SOURCE.providers);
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

  it("passes attachment, temperature, release_date and cost through", () => {
    const model = {
      id: "m",
      attachment: true,
      temperature: false,
      release_date: "2026-01-01",
      cost: { input: 1, output: 2, cache_read: 0.5 },
    };
    expect(toOpencodeV1Providers({ p: { models: { m: model } } }).p?.models?.m).toEqual({
      attachment: true,
      temperature: false,
      release_date: "2026-01-01",
      cost: { input: 1, output: 2, cache_read: 0.5 },
    });
  });

  it("writes a limit and cost only when OpenCode 1.x's required fields are present", () => {
    const out = toOpencodeV1Providers({
      p: {
        models: {
          partial: { id: "partial", limit: { context: 1000 }, cost: { input: 1 } },
          full: {
            id: "full",
            limit: { context: 1000, output: 100 },
            cost: { input: 1, output: 2 },
          },
        },
      },
    });
    expect(out.p?.models?.partial).toEqual({});
    expect(out.p?.models?.full).toEqual({
      limit: { context: 1000, output: 100 },
      cost: { input: 1, output: 2 },
    });
  });

  it("imports a V1 provider-level api as the base URL", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ provider: { acme: { api: "https://acme.example/v1" } } }),
    );
    const json = (await Opencodev1Models.fromFile({ outputRoot: testDir }))
      .toRulesyncModels()
      .getJson();
    expect(json.providers.acme).toEqual({ api: "https://acme.example/v1" });
  });

  it.each(Object.entries(CREDENTIAL_BASE_URLS))(
    "does not import a provider whose base URL has %s, which may hold a key",
    async (_, baseURL) => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          provider: {
            corp: {
              npm: "@ai-sdk/openai-compatible",
              options: { baseURL, apiKey: "{env:CORP_KEY}" },
              models: { m1: { name: "M1" } },
            },
            "corp-api": { api: baseURL },
            acme: { api: "https://acme.example/v1" },
          },
        }),
      );
      const logger = createMockLogger();

      const json = (await Opencodev1Models.fromFile({ outputRoot: testDir, logger }))
        .toRulesyncModels()
        .getJson();

      expect(json.providers).toEqual({ acme: { api: "https://acme.example/v1" } });
      expect(JSON.stringify(json)).not.toContain("LITERAL");
      expectRefusedBaseUrlWarnings({
        messages: warnedMessages(logger),
        providerIds: ["corp", "corp-api"],
      });
    },
  );

  it("never writes a V2-native package as a V1 npm", () => {
    expect(
      toOpencodeV1Providers({ p: { npm: "@opencode/ai/providers/openai" } }).p?.npm,
    ).toBeUndefined();
    expect(toOpencodeV1Providers({ p: { npm: "aisdk:@ai-sdk/openai" } }).p?.npm).toBe(
      "@ai-sdk/openai",
    );
  });

  it("retracts a V2 providers map when switching to OpenCode 1.x", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ providers: { local: {} }, theme: "dark" }),
    );
    const written = JSON.parse(
      (
        await Opencodev1Models.fromRulesyncModels({
          outputRoot: testDir,
          rulesyncModels: rulesyncModelsFixture(testDir),
          logger: createMockLogger(),
        })
      ).getFileContent(),
    );
    expect(written.providers).toBeUndefined();
    expect(written.theme).toBe("dark");
    expect(written.provider.local.npm).toBe("@ai-sdk/openai-compatible");
  });

  it("writes the V1 provider map and the opencodev1 default", async () => {
    const toolModels = await Opencodev1Models.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir),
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
