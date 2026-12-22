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
import {
  OpencodeModels,
  toOpencodeDefault,
  toOpencodeV2Package,
  toOpencodeV2Providers,
  warnIgnoredOpencodeDiscovery,
} from "./opencode-models.js";
import { Opencodev1Models } from "./opencodev1-models.js";
import type { RulesyncModelsFile } from "./rulesync-models.js";

describe("OpenCode V2 mapping", () => {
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

  it("maps providers to the native V2 shape with env names, never a key", () => {
    const out = toOpencodeV2Providers(MODELS_SOURCE.providers);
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

  it("prefixes every AI SDK package but not OpenCode native or local packages", () => {
    expect(toOpencodeV2Package("@ai-sdk/openai")).toBe("aisdk:@ai-sdk/openai");
    expect(toOpencodeV2Package("@openrouter/ai-sdk-provider")).toBe(
      "aisdk:@openrouter/ai-sdk-provider",
    );
    expect(toOpencodeV2Package("aisdk:@ai-sdk/openai")).toBe("aisdk:@ai-sdk/openai");
    expect(toOpencodeV2Package("@opencode/ai/providers/openai")).toBe(
      "@opencode/ai/providers/openai",
    );
    expect(toOpencodeV2Package("file:///opt/provider")).toBe("file:///opt/provider");
    expect(toOpencodeV2Package(undefined)).toBeUndefined();
  });

  it("maps models.dev cost to V2's cost with cache.read / cache.write", () => {
    const out = toOpencodeV2Providers({
      p: {
        models: {
          m: { id: "m", cost: { input: 1, output: 2, cache_read: 0.1, cache_write: 1.5 } },
        },
      },
    });
    expect(out.p?.models?.m?.cost).toEqual({
      input: 1,
      output: 2,
      cache: { read: 0.1, write: 1.5 },
    });
  });

  it("omits modelID when the model id matches its key", () => {
    const out = toOpencodeV2Providers({ p: { models: { m: { id: "m" } } } });
    expect(out.p?.models).toEqual({ m: {} });
  });

  it("joins the default as <provider>/<model>", () => {
    expect(toOpencodeDefault(MODELS_SOURCE.default)).toBe("local/qwen3-coder");
    expect(toOpencodeDefault(undefined)).toBeUndefined();
  });

  it("patches only providers/model and keeps every other key", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ mcp: { a: {} }, provider: { legacy: {} }, model: "old/x" }),
    );
    const toolModels = await OpencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir),
      logger: createMockLogger(),
    });
    expect(toolModels.getRelativeFilePath()).toBe("opencode.json");
    const written = JSON.parse(toolModels.getFileContent());
    expect(written.mcp).toEqual({ a: {} });
    // A V1 map left behind would mix with the generated V2 entries.
    expect(written.provider).toBeUndefined();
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
      rulesyncModels: rulesyncModelsFixture(testDir, { providers: {} }),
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

  it("reads V2's object-form default model and settings.apiKey reference", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        providers: {
          acme: {
            package: "@acme/opencode-provider",
            settings: { baseURL: "https://acme.example/v1", apiKey: "{env:ACME_KEY}" },
          },
          native: { package: "@opencode/ai/providers/openai-compatible", env: ["bad-name", "OK"] },
        },
        model: { providerID: "acme", model: "coder", variant: "high" },
      }),
    );
    const json = (await OpencodeModels.fromFile({ outputRoot: testDir }))
      .toRulesyncModels()
      .getJson();
    expect(json.default).toEqual({ provider: "acme", model: "coder" });
    // A bare OpenCode provider package has no models.dev `npm` equivalent.
    expect(json.providers.acme).toEqual({ api: "https://acme.example/v1", env: ["ACME_KEY"] });
    expect(json.providers.native).toEqual({
      env: ["OK"],
      npm: "@opencode/ai/providers/openai-compatible",
    });
  });

  it.each(Object.entries(CREDENTIAL_BASE_URLS))(
    "does not import a provider whose base URL has %s, which may hold a key",
    async (_, baseURL) => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          providers: {
            corp: {
              package: "aisdk:@ai-sdk/openai-compatible",
              env: ["CORP_KEY"],
              settings: { baseURL },
              models: { m1: { name: "M1" } },
            },
            local: {
              package: "aisdk:@ai-sdk/openai-compatible",
              settings: { baseURL: "http://127.0.0.1:5678/v1" },
            },
          },
          provider: {
            legacy: {
              npm: "@ai-sdk/openai-compatible",
              options: { baseURL, apiKey: "{env:CORP_KEY}" },
            },
            "legacy-api": { api: baseURL },
          },
          model: "corp/m1",
        }),
      );
      const logger = createMockLogger();

      const json = (await OpencodeModels.fromFile({ outputRoot: testDir, logger }))
        .toRulesyncModels()
        .getJson();

      expect(Object.keys(json.providers)).toEqual(["local"]);
      expect(json.default).toBeUndefined();
      expect(JSON.stringify(json)).not.toContain("LITERAL");
      expectRefusedBaseUrlWarnings({
        messages: warnedMessages(logger),
        providerIds: ["legacy", "legacy-api", "corp"],
      });
      expect(warnedMessages(logger)).toContain(
        `OpenCode models: the default model names provider "corp", which is skipped for its base URL, so the default is not imported or converted either.`,
      );
    },
  );

  it("does not let a V1 entry stand in for a V2 entry with the same id that is skipped", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        providers: {
          corp: {
            env: ["CORP_KEY"],
            settings: { baseURL: CREDENTIAL_BASE_URLS["a query string"] },
          },
        },
        provider: {
          corp: { options: { baseURL: "https://stale.example.com/v1" } },
          legacy: { options: { baseURL: "https://legacy.example.com/v1" } },
        },
      }),
    );
    const logger = createMockLogger();

    const json = (await OpencodeModels.fromFile({ outputRoot: testDir, logger }))
      .toRulesyncModels()
      .getJson();

    expect(json.providers).toEqual({ legacy: { api: "https://legacy.example.com/v1" } });
    expectRefusedBaseUrlWarnings({ messages: warnedMessages(logger), providerIds: ["corp"] });
  });

  it("imports a base URL whose query value is an `{env:VAR}` reference", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        providers: {
          gw: { settings: { baseURL: "https://gw.example.com/v1?key={env:GW_KEY}" } },
        },
        provider: {
          legacy: { options: { baseURL: "https://gw.example.com/v1?key={env:GW_KEY}" } },
        },
      }),
    );
    const logger = createMockLogger();

    const json = (await OpencodeModels.fromFile({ outputRoot: testDir, logger }))
      .toRulesyncModels()
      .getJson();

    expect(json.providers).toEqual({
      gw: { api: "https://gw.example.com/v1?key={env:GW_KEY}" },
      legacy: { api: "https://gw.example.com/v1?key={env:GW_KEY}" },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("warns when a .opencode overlay overrides a generated provider or the default", async () => {
    await writeFileContent(
      join(testDir, ".opencode", "opencode.json"),
      JSON.stringify({ providers: { local: {} }, model: "other/m" }),
    );
    const logger = createMockLogger();
    await OpencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir),
      logger,
    });
    const warnings = vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
    expect(warnings.some((message) => message.includes('"providers" > "local"'))).toBe(true);
    expect(warnings.some((message) => message.includes('"model"'))).toBe(true);
  });

  it("skips a partial cost and maps temperature to capabilities", () => {
    const out = toOpencodeV2Providers({
      p: {
        models: {
          m: { id: "m", temperature: false, cost: { cache_read: 0.1 }, limit: { context: 1000 } },
        },
      },
    });
    expect(out.p?.models?.m).toEqual({
      capabilities: { temperature: false },
      limit: { context: 1000 },
    });
  });

  it("imports the base price of a tiered V2 cost and capabilities.temperature", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        providers: {
          p: {
            models: {
              m: {
                capabilities: { temperature: true },
                cost: [
                  { input: 1, output: 2 },
                  { tier: { type: "context", size: 200000 }, input: 3, output: 4 },
                ],
              },
            },
          },
        },
      }),
    );
    const json = (await OpencodeModels.fromFile({ outputRoot: testDir }))
      .toRulesyncModels()
      .getJson();
    expect(json.providers.p?.models?.m).toEqual({
      id: "m",
      temperature: true,
      cost: { input: 1, output: 2 },
    });
  });

  it("warns when a .opencode overlay sets the retracted V1 provider map", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ provider: { legacy: {} } }),
    );
    await writeFileContent(
      join(testDir, ".opencode", "opencode.json"),
      JSON.stringify({ provider: { legacy: {} } }),
    );
    const logger = createMockLogger();
    await OpencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir),
      logger,
    });
    const warnings = vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
    expect(warnings.some((message) => message.includes('"provider"'))).toBe(true);
  });

  it("warns when a .opencode overlay sets a retracted default", async () => {
    await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ model: "old/m" }));
    await writeFileContent(
      join(testDir, ".opencode", "opencode.json"),
      JSON.stringify({ model: "other/m" }),
    );
    const logger = createMockLogger();
    await OpencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, { providers: {} }),
      logger,
    });
    const warnings = vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
    expect(warnings.some((message) => message.includes('"model"'))).toBe(true);
  });

  it("drops imported values outside the models.dev formats", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        providers: {
          p: {
            models: {
              m: {
                releaseDate: "January 2025",
                capabilities: { input: ["text", "custom"] },
                limit: { context: 1000.5, output: 100 },
              },
            },
          },
        },
      }),
    );
    const json = (await OpencodeModels.fromFile({ outputRoot: testDir }))
      .toRulesyncModels()
      .getJson();
    expect(json.providers.p?.models?.m).toEqual({
      id: "m",
      limit: { output: 100 },
      modalities: { input: ["text"] },
    });
  });

  it("does not warn about an overlay default when there was nothing to retract", async () => {
    await writeFileContent(
      join(testDir, ".opencode", "opencode.json"),
      JSON.stringify({ model: "other/m" }),
    );
    const logger = createMockLogger();
    await OpencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, { providers: {} }),
      logger,
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("drops an object-form default and limits that the source schema would reject", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({
        providers: { p: { models: { m: { limit: { context: 1e20, output: 10 } } } } },
        model: { providerID: "p", model: "m#x" },
      }),
    );
    const json = (await OpencodeModels.fromFile({ outputRoot: testDir }))
      .toRulesyncModels()
      .getJson();
    expect(json.default).toBeUndefined();
    expect(json.providers.p?.models?.m).toEqual({ id: "m", limit: { output: 10 } });
  });

  it("drops an object-form default whose providerID contains a slash", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ providers: { p: {} }, model: { providerID: "a/b", model: "m" } }),
    );
    const json = (await OpencodeModels.fromFile({ outputRoot: testDir }))
      .toRulesyncModels()
      .getJson();
    expect(json.default).toBeUndefined();
  });

  it("does not warn about an overlay V1 provider map when the root had none", async () => {
    await writeFileContent(
      join(testDir, ".opencode", "opencode.json"),
      JSON.stringify({ provider: { legacy: {} } }),
    );
    const logger = createMockLogger();
    await OpencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir),
      logger,
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    {
      model: "openrouter/anthropic/claude",
      expected: { provider: "openrouter", model: "anthropic/claude" },
    },
    { model: "p/", expected: undefined },
    { model: "/m", expected: undefined },
  ])("reads the string default $model", async ({ model, expected }) => {
    await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ model }));
    const toolModels = await OpencodeModels.fromFile({ outputRoot: testDir });
    expect(toolModels.toRulesyncModels().getJson().default).toEqual(expected);
  });

  it("detects a retracted default in a root opencode.jsonc with comments", async () => {
    await writeFileContent(
      join(testDir, "opencode.jsonc"),
      '{\n  // the old default\n  "model": "old/m",\n}\n',
    );
    await writeFileContent(
      join(testDir, ".opencode", "opencode.json"),
      JSON.stringify({ model: "other/m" }),
    );
    const logger = createMockLogger();
    const toolModels = await OpencodeModels.fromRulesyncModels({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, { providers: {} }),
      logger,
    });
    // Comments are kept, so the result is checked as text.
    expect(toolModels.getFileContent()).toContain("// the old default");
    expect(toolModels.getFileContent()).not.toContain("old/m");
    const warnings = vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
    expect(warnings.some((message) => message.includes('"model"'))).toBe(true);
  });

  describe("provider discovery and keys Rulesync does not write", () => {
    const GATEWAY = {
      name: "Gateway",
      api: "https://gw.example/v1",
      env: ["GW_KEY"],
      npm: "@opencode/ai/providers/openai-compatible",
    };

    const warningsOf = (logger: ReturnType<typeof createMockLogger>) =>
      vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));

    it("writes `discovery` from the opencode block only", async () => {
      const toolModels = await OpencodeModels.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir, {
          providers: {
            gw: GATEWAY,
            shared: { ...GATEWAY, discovery: { format: "openai" } },
          },
          opencode: {
            providers: {
              gw: { ...GATEWAY, discovery: { format: "litellm", path: "/v1/model/info" } },
            },
          },
        }),
        logger: createMockLogger(),
      });
      const written = JSON.parse(toolModels.getFileContent());
      expect(written.providers.gw).toEqual({
        name: "Gateway",
        env: ["GW_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: "https://gw.example/v1" },
        discovery: { format: "litellm", path: "/v1/model/info" },
      });
      expect(written.providers.shared.discovery).toBeUndefined();
    });

    it("does not write `discovery` for OpenCode 1.x", async () => {
      const toolModels = await Opencodev1Models.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir, {
          providers: {},
          opencodev1: { providers: { gw: { ...GATEWAY, discovery: { format: "openai" } } } },
        }),
        logger: createMockLogger(),
      });
      expect(toolModels.getFileContent()).not.toContain("discovery");
    });

    it("keeps the keys Rulesync does not write on a declared provider and its models", async () => {
      await writeFileContent(
        join(testDir, "opencode.jsonc"),
        JSON.stringify({
          providers: {
            gw: {
              canonical: "openai",
              name: "Old name",
              env: ["OLD_KEY"],
              package: "aisdk:@ai-sdk/openai",
              headers: { "X-Tenant": "eng" },
              body: { metadata: { app: "opencode" } },
              identity: "acme",
              compatibility: { reasoning: "openai" },
              discovery: { format: "openrouter" },
              settings: { baseURL: "https://old.example/v1", timeout: 30000 },
              models: {
                m: { name: "Old", variants: [{ id: "fast" }], limit: { context: 1 } },
                gone: { name: "Gone" },
              },
            },
          },
        }),
      );
      const toolModels = await OpencodeModels.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir, {
          providers: {
            gw: { env: ["GW_KEY"], models: { m: { id: "m", limit: { context: 2 } } } },
          },
        }),
        logger: createMockLogger(),
      });
      expect(JSON.parse(toolModels.getFileContent()).providers.gw).toEqual({
        canonical: "openai",
        env: ["GW_KEY"],
        headers: { "X-Tenant": "eng" },
        body: { metadata: { app: "opencode" } },
        identity: "acme",
        compatibility: { reasoning: "openai" },
        // Without a `discovery` in the opencode block, the file's own is kept.
        discovery: { format: "openrouter" },
        // `baseURL` is owned: the source has no `api`, so it is removed.
        settings: { timeout: 30000 },
        models: { m: { variants: [{ id: "fast" }], limit: { context: 2 } } },
      });
    });

    it("replaces the file's `discovery` with the one in the opencode block", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ providers: { gw: { discovery: { format: "openai", path: "/models" } } } }),
      );
      const toolModels = await OpencodeModels.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir, {
          providers: {},
          opencode: { providers: { gw: { ...GATEWAY, discovery: { format: "litellm" } } } },
        }),
        logger: createMockLogger(),
      });
      expect(JSON.parse(toolModels.getFileContent()).providers.gw.discovery).toEqual({
        format: "litellm",
      });
    });

    it("warns before removing providers the source does not declare", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          providers: { local: {}, handwritten: { discovery: { format: "openai" } } },
        }),
      );
      const logger = createMockLogger();
      const toolModels = await OpencodeModels.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir),
        logger,
      });
      expect(JSON.parse(toolModels.getFileContent()).providers.handwritten).toBeUndefined();
      const removals = warningsOf(logger).filter((message) => message.includes("removing"));
      expect(removals).toHaveLength(1);
      expect(removals[0]).toContain("`providers`");
      expect(removals[0]).toContain(": handwritten.");
    });

    it("warns before removing OpenCode 1.x providers the source does not declare", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ provider: { handwritten: {} } }),
      );
      const logger = createMockLogger();
      await Opencodev1Models.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir),
        logger,
      });
      expect(
        warningsOf(logger).some(
          (message) => message.includes("`provider`") && message.includes(": handwritten."),
        ),
      ).toBe(true);
    });

    it("imports `discovery` into the opencode block and round-trips it", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          providers: {
            gw: {
              env: ["GW_KEY"],
              settings: { baseURL: "https://gw.example/v1" },
              discovery: { format: "openai", path: "/v1/models" },
            },
            invalid: { discovery: { format: "ollama" } },
          },
        }),
      );
      const json = (await OpencodeModels.fromFile({ outputRoot: testDir }))
        .toRulesyncModels()
        .getJson();
      expect(json.providers.gw).toEqual({ api: "https://gw.example/v1", env: ["GW_KEY"] });
      expect(json.providers.invalid).toEqual({});
      expect(json.opencode).toEqual({
        providers: {
          gw: {
            api: "https://gw.example/v1",
            env: ["GW_KEY"],
            discovery: { format: "openai", path: "/v1/models" },
          },
        },
      });

      const regenerated = await OpencodeModels.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir, json),
        logger: createMockLogger(),
      });
      expect(JSON.parse(regenerated.getFileContent()).providers.gw).toEqual({
        env: ["GW_KEY"],
        settings: { baseURL: "https://gw.example/v1" },
        discovery: { format: "openai", path: "/v1/models" },
      });
    });

    it.each([
      "/v1/models?api_key=LITERAL",
      "/v1/models#LITERAL",
      "/v1/models%3Fk=LITERAL",
      "/v1/models;api_key=LITERAL",
    ])("does not import a `discovery` whose path %s may hold a key", async (path) => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          providers: {
            gw: {
              env: ["GW_KEY"],
              settings: { baseURL: "https://gw.example/v1" },
              discovery: { format: "openai", path },
            },
          },
        }),
      );
      const logger = createMockLogger();

      const json = (await OpencodeModels.fromFile({ outputRoot: testDir, logger }))
        .toRulesyncModels()
        .getJson();

      expect(json.providers.gw).toEqual({ api: "https://gw.example/v1", env: ["GW_KEY"] });
      expect(json.opencode).toBeUndefined();
      expect(JSON.stringify(json)).not.toContain("LITERAL");
      const messages = warnedMessages(logger);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain(
        'OpenCode models: not importing the `discovery` of provider "gw": its `path` is written with a',
      );
      expect(messages[0]).toContain("may hold a key");
      expect(messages[0]).not.toMatch(/LITERAL|v1\/models/);
    });

    it("imports a `discovery` path whose query value is an `{env:VAR}` reference", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          providers: {
            gw: {
              settings: { baseURL: "https://gw.example/v1" },
              discovery: { format: "openai", path: "/v1/models?key={env:GW_KEY}" },
            },
          },
        }),
      );

      const json = (await OpencodeModels.fromFile({ outputRoot: testDir }))
        .toRulesyncModels()
        .getJson();

      expect(json.opencode?.providers?.gw?.discovery).toEqual({
        format: "openai",
        path: "/v1/models?key={env:GW_KEY}",
      });
    });

    it("does not import `discovery` for OpenCode 1.x", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ providers: { gw: { discovery: { format: "openai" } } } }),
      );
      const json = (await Opencodev1Models.fromFile({ outputRoot: testDir }))
        .toRulesyncModels()
        .getJson();
      expect(json.opencode).toBeUndefined();
    });

    it("removes the file's `discovery` when the opencode block sets it to null", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ providers: { gw: { discovery: { format: "openai" } } } }),
      );
      const logger = createMockLogger();
      const toolModels = await OpencodeModels.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir, {
          providers: { gw: GATEWAY },
          opencode: { providers: { gw: { ...GATEWAY, discovery: null } } },
        }),
        logger,
      });
      expect(JSON.parse(toolModels.getFileContent()).providers.gw.discovery).toBeUndefined();
      expect(warningsOf(logger).some((message) => message.includes("discovery"))).toBe(false);
    });

    it("warns when a `discovery` is kept only from the file, and when OpenCode rejects it", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          providers: {
            gw: { discovery: { format: "openai" } },
            bad: { discovery: { format: "ollama" } },
          },
        }),
      );
      const logger = createMockLogger();
      const toolModels = await OpencodeModels.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir, {
          providers: { gw: GATEWAY, bad: GATEWAY },
        }),
        logger,
      });
      const written = JSON.parse(toolModels.getFileContent());
      expect(written.providers.gw.discovery).toEqual({ format: "openai" });
      expect(written.providers.bad.discovery).toEqual({ format: "ollama" });
      const warnings = warningsOf(logger);
      expect(
        warnings.some(
          (message) =>
            message.includes('provider "gw" keeps the `discovery`') &&
            message.includes('`"discovery": null`'),
        ),
      ).toBe(true);
      expect(
        warnings.some(
          (message) => message.includes('provider "bad"') && message.includes("OpenCode rejects"),
        ),
      ).toBe(true);
    });

    it("owns an `{env:VAR}` settings.apiKey but keeps a literal one", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          providers: {
            stale: { settings: { baseURL: GATEWAY.api, apiKey: "{env:OLD_KEY}" } },
            same: { settings: { baseURL: GATEWAY.api, apiKey: "{env:GW_KEY}" } },
            literal: { settings: { baseURL: GATEWAY.api, apiKey: "sk-literal" } },
          },
        }),
      );
      const toolModels = await OpencodeModels.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir, {
          providers: { stale: GATEWAY, same: GATEWAY, literal: GATEWAY },
        }),
        logger: createMockLogger(),
      });
      const written = JSON.parse(toolModels.getFileContent());
      expect(written.providers.stale.settings).toEqual({ baseURL: GATEWAY.api });
      expect(written.providers.same.settings.apiKey).toBe("{env:GW_KEY}");
      expect(written.providers.literal.settings.apiKey).toBe("sk-literal");
    });

    it("warns when a provider that keeps credentials from the file changes endpoint", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          providers: {
            moved: {
              headers: { Authorization: "Bearer x" },
              settings: { baseURL: "https://old/v1" },
            },
            stays: { identity: "acme", settings: { baseURL: GATEWAY.api } },
            bare: { settings: { baseURL: "https://old/v1" } },
          },
        }),
      );
      const logger = createMockLogger();
      await OpencodeModels.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir, {
          providers: { moved: GATEWAY, stays: GATEWAY, bare: GATEWAY },
        }),
        logger,
      });
      const endpointWarnings = warningsOf(logger).filter((message) =>
        message.includes("now points at"),
      );
      expect(endpointWarnings).toHaveLength(1);
      expect(endpointWarnings[0]).toContain('provider "moved"');
      expect(endpointWarnings[0]).toContain("https://gw.example/v1");
      expect(endpointWarnings[0]).toContain("`headers`");
    });

    it("warns before removing the other OpenCode generation's provider map", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ provider: { legacy: {} }, providers: { v2only: {} } }),
      );
      const v2Logger = createMockLogger();
      await OpencodeModels.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir),
        logger: v2Logger,
      });
      expect(
        warningsOf(v2Logger).some(
          (message) => message.includes("removing `provider`") && message.includes("(legacy)"),
        ),
      ).toBe(true);

      const v1Logger = createMockLogger();
      await Opencodev1Models.fromRulesyncModels({
        outputRoot: testDir,
        rulesyncModels: rulesyncModelsFixture(testDir),
        logger: v1Logger,
      });
      expect(
        warningsOf(v1Logger).some(
          (message) =>
            message.includes("removing `providers`") &&
            message.includes("(v2only)") &&
            message.includes("`opencodev1` target"),
        ),
      ).toBe(true);
    });

    it("warns when an imported `discovery` is one OpenCode rejects", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ providers: { bad: { discovery: { format: "openai", path: "models" } } } }),
      );
      const logger = createMockLogger();
      const json = (await OpencodeModels.fromFile({ outputRoot: testDir, logger }))
        .toRulesyncModels()
        .getJson();
      expect(json.opencode).toBeUndefined();
      expect(
        warningsOf(logger).some((message) =>
          message.includes('not importing the `discovery` of provider "bad"'),
        ),
      ).toBe(true);
    });

    it("warns about a `discovery` the target ignores", () => {
      const config = {
        providers: {
          shared: { discovery: { format: "openai" } },
          gw: { discovery: { format: "openai" } },
          off: { discovery: null },
        },
        opencode: { providers: { gw: { discovery: { format: "openai" } } } },
        opencodev1: { providers: { v1: { discovery: { format: "openai" } } } },
      } as RulesyncModelsFile;
      const warningsFor = (toolTarget: "opencode" | "opencodev1" | "pi") => {
        const logger = createMockLogger();
        warnIgnoredOpencodeDiscovery({ config, toolTarget, logger });
        return warningsOf(logger);
      };

      const opencode = warningsFor("opencode");
      expect(opencode).toHaveLength(1);
      expect(opencode[0]).toContain('provider "shared" sets `discovery` outside the `opencode`');

      const opencodev1 = warningsFor("opencodev1");
      expect(opencodev1.map((message) => /provider "(\w+)"/.exec(message)?.[1])).toEqual([
        "shared",
        "gw",
        "v1",
      ]);
      expect(opencodev1[0]).toContain("the `opencodev1` target ignores it");

      expect(warningsFor("pi")).toHaveLength(2);
    });
  });

  it("reports no models content for an unrelated config", async () => {
    await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ theme: "dark" }));
    const toolModels = await OpencodeModels.fromFile({ outputRoot: testDir });
    expect(toolModels.hasModelsContent()).toBe(false);
  });
});
