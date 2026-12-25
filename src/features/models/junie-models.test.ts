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
    // The list comes from the merge result; the kept `apiKey` has its own reason.
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      'Junie models: updating p.json with the generated profile; the file keeps "auth", "efforts", "fasterModel", which Rulesync has no slot for, and keeps its hand-set `apiKey`, since the provider names no `env` to write in its place.',
    );

    const keepsNothing = createMockLogger();
    mergeJunieProfile({
      relativePath: "p--m.json",
      existingContent: JSON.stringify({
        id: "m",
        baseUrl: "http://x/chat/completions",
        apiType: "OpenAICompletion",
        displayName: "stale",
      }),
      generated: { id: "m", baseUrl: "http://x/chat/completions", apiType: "OpenAICompletion" },
      logger: keepsNothing,
    });
    expect(keepsNothing.warn).toHaveBeenCalledExactlyOnceWith(
      "Junie models: updating p--m.json with the generated profile.",
    );
  });

  it("does not carry credential fields over to another endpoint", () => {
    // Long URLs that differ only after the first 60 characters.
    const path = `/${"deployments/".repeat(6)}v1/chat/completions`;
    const oldUrl = `https://old.example.com${path}`;
    const newUrl = `https://new.example.com${path}`;
    const logger = createMockLogger();
    const merged = mergeJunieProfile({
      relativePath: "p--m.json",
      existingContent: JSON.stringify({
        id: "m",
        baseUrl: oldUrl,
        apiType: "OpenAICompletion",
        apiKey: "${OLD_KEY}",
        auth: { command: "token" },
        extraHeaders: { Authorization: "Bearer ${OLD_TOKEN}" },
        extraBody: { tenant: "a" },
        efforts: ["low"],
        // This role sends its key to the profile's `baseUrl`; the other one
        // has an endpoint of its own.
        primaryModel: { id: "big", apiKey: "${PRIMARY_KEY}", temperature: 0.2 },
        fasterModel: {
          id: "small",
          baseUrl: "http://fast/v1/chat/completions",
          auth: { command: "fast" },
        },
      }),
      generated: { id: "m", baseUrl: newUrl, apiType: "OpenAICompletion" },
      logger,
    });
    expect(merged).toEqual({
      efforts: ["low"],
      primaryModel: { id: "big", temperature: 0.2 },
      fasterModel: {
        id: "small",
        baseUrl: "http://fast/v1/chat/completions",
        auth: { command: "fast" },
      },
      id: "m",
      baseUrl: newUrl,
      apiType: "OpenAICompletion",
    });
    expect(logger.warn).toHaveBeenCalledWith(
      `Junie models: p--m.json moves from the endpoint "${oldUrl}" to "${newUrl}", so Rulesync does not carry over "apiKey", "auth", "extraHeaders", "extraBody", "primaryModel.apiKey", which were set for the old one. Set them again if the new endpoint needs them.`,
    );
    expect(logger.warn).toHaveBeenCalledWith(
      'Junie models: updating p--m.json with the generated profile; the file keeps "efforts", "primaryModel", "fasterModel", which Rulesync has no slot for.',
    );
    const messages = logger.warn.mock.calls.map(([message]) => String(message));
    expect(messages.every((m) => !m.includes("OLD_TOKEN"))).toBe(true);

    const one = createMockLogger();
    mergeJunieProfile({
      relativePath: "p--m.json",
      existingContent: JSON.stringify({
        id: "m",
        baseUrl: "http://old/v1/chat/completions",
        apiType: "OpenAICompletion",
        auth: { command: "token" },
      }),
      generated: {
        id: "m",
        baseUrl: "http://new/v1/chat/completions",
        apiType: "OpenAICompletion",
      },
      logger: one,
    });
    expect(one.warn).toHaveBeenCalledWith(
      expect.stringContaining('"auth", which was set for the old one. Set it again'),
    );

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

  it("treats a profile without a baseUrl as another endpoint", () => {
    const existingContent = JSON.stringify({
      id: "other",
      apiType: "OpenAICompletion",
      apiKey: "${OLD_KEY}",
      auth: { command: "token" },
    });
    const generated = {
      id: "m",
      baseUrl: "http://x/v1/chat/completions",
      apiType: "OpenAICompletion",
    };
    const logger = createMockLogger();

    // Junie never loaded the file, so its credentials go to no endpoint.
    expect(
      mergeJunieProfile({ relativePath: "p--m.json", existingContent, generated, logger }),
    ).toEqual(generated);
    expect(logger.warn).toHaveBeenCalledWith(
      'Junie models: p--m.json has no `baseUrl`, so Rulesync does not carry "apiKey", "auth" over to "http://x/v1/chat/completions": it is not known which endpoint they were set for. Set them again if the new endpoint needs them.',
    );

    // Under a provider-named profile ID, a file of another model is left alone.
    const providerNamed = createMockLogger();
    expect(
      mergeJunieProfile({
        relativePath: "p.json",
        existingContent,
        generated,
        providerNamedProfileId: "p",
        logger: providerNamed,
      }),
    ).toBeUndefined();
    expect(providerNamed.warn).toHaveBeenCalledWith(
      expect.stringContaining('holds a profile of the model "other" without a `baseUrl`'),
    );
  });

  it("never prints the user info, query string or fragment of a URL in a warning", () => {
    const logger = createMockLogger();
    const chat = "/v1/chat/completions";
    // Refused: a provider-named file of another model at another endpoint.
    mergeJunieProfile({
      relativePath: "p.json",
      existingContent: JSON.stringify({
        id: "other",
        baseUrl: `http://elsewhere${chat}?key=SECRET123#frag-SECRET`,
        apiType: "OpenAICompletion",
      }),
      generated: {
        id: "m",
        baseUrl: `https://alice:PASSWORD@h.example.com${chat}`,
        apiType: "OpenAICompletion",
      },
      providerNamedProfileId: "p",
      logger,
    });
    // Moved: the credentials stay behind, and both URLs are named.
    for (const [from, to] of [
      [`https://alice:PASSWORD@h.example.com${chat}`, `https://h.example.com${chat}?key=SECRET123`],
      [`bob:PASSWORD@not a url${chat}?key=SECRET123`, `https://h.example.com${chat}`],
      // An unencoded `/`, `?` or `#` in the password makes the parser read
      // `user:<digits>` as the host and port.
      [`https://tenant:1234/SECRET-SLASH@host.example${chat}`, `https://h.example.com${chat}`],
      [`https://user:123?SECRET-QUERY@host.example${chat}`, `https://h.example.com${chat}`],
      [`https://user:pa?SECRET-MARK@host.example${chat}`, `https://h.example.com${chat}`],
      [`https://user:pa#SECRET-HASH@host.example${chat}`, `https://h.example.com${chat}`],
    ] as const) {
      mergeJunieProfile({
        relativePath: "p--m.json",
        existingContent: JSON.stringify({
          id: "m",
          baseUrl: from,
          apiType: "OpenAICompletion",
          auth: { command: "token" },
        }),
        generated: { id: "m", baseUrl: to, apiType: "OpenAICompletion" },
        logger,
      });
    }

    const messages = logger.warn.mock.calls.map(([message]) => String(message));
    expect(messages).toContainEqual(
      expect.stringContaining(
        `the model "other" at "http://elsewhere${chat}?…", not of provider "p"'s model "p" ("m" at "https://***@h.example.com${chat}")`,
      ),
    );
    expect(messages).toContainEqual(
      expect.stringContaining(
        `moves from the endpoint "https://***@h.example.com${chat}" to "https://h.example.com${chat}?…"`,
      ),
    );
    expect(messages).toContainEqual(
      expect.stringContaining(`moves from the endpoint "***@not a url${chat}?…"`),
    );
    expect(messages).toContainEqual(
      expect.stringContaining(`moves from the endpoint "https://***@host.example${chat}"`),
    );
    for (const secret of [
      "SECRET123",
      "PASSWORD",
      "frag-SECRET",
      "SECRET-SLASH",
      "SECRET-QUERY",
      "SECRET-MARK",
      "SECRET-HASH",
      "tenant",
    ]) {
      expect(messages.filter((m) => m.includes(secret))).toEqual([]);
    }
  });

  it("counts a baseUrl whose parsed form may hide where requests go as another endpoint", () => {
    const generated = {
      id: "m",
      baseUrl: "https://h.example.com/v1/chat/completions",
      apiType: "OpenAICompletion",
    };
    const keepsAuth = (baseUrl: string, generatedBaseUrl = generated.baseUrl) =>
      Object.hasOwn(
        mergeJunieProfile({
          relativePath: "p--m.json",
          existingContent: JSON.stringify({
            id: "m",
            baseUrl,
            apiType: "OpenAICompletion",
            auth: { command: "token" },
          }),
          generated: { ...generated, baseUrl: generatedBaseUrl },
        }) ?? {},
        "auth",
      );

    // Each parses to the generated endpoint, or close to it, but is not
    // written as it.
    for (const baseUrl of [
      "https://alice@h.example.com/v1/chat/completions",
      "https://h.example.com/v1/chat/completions#x",
      "https://h.example.com/v1/x/../chat/completions",
      "https://h.example.com/v1/%2E/chat/completions",
      "https:\\\\h.example.com\\v1\\chat\\completions",
      " https://h.example.com/v1/chat/completions",
      "https://h.example.com/v1/chat/com\tpletions",
      "https:h.example.com/v1/chat/completions",
      // Hosts that parse to h.example.com but are not written as it.
      "https://h\u3002example.com/v1/chat/completions",
      "https://h%2eexample.com/v1/chat/completions",
    ]) {
      expect(keepsAuth(baseUrl), baseUrl).toBe(false);
    }
    // An IPv4 shorthand parses to 127.0.0.1; a plain address and an IPv6
    // literal with a port are read as written.
    const localhost = "https://127.0.0.1/v1/chat/completions";
    expect(keepsAuth("https://0x7f.1/v1/chat/completions", localhost)).toBe(false);
    expect(keepsAuth(`${localhost}/`, localhost)).toBe(true);
    const ipv6 = "http://[::1]:8080/v1/chat/completions";
    expect(keepsAuth(`${ipv6}/`, ipv6)).toBe(true);
    // The port counts; the case of the host, a default port and the query
    // string do not.
    expect(keepsAuth("https://h.example.com:8443/v1/chat/completions")).toBe(false);
    expect(keepsAuth("https://H.EXAMPLE.com:443/v1/chat/completions?api-version=2024-10-21")).toBe(
      true,
    );
    // Some Azure services capitalize the dated preview.
    expect(
      keepsAuth("https://h.example.com/v1/chat/completions?api-version=2023-07-01-Preview"),
    ).toBe(true);
    expect(
      keepsAuth("https://h.example.com/v1/chat/completions?api-version=2023-07-01-PREVIEW"),
    ).toBe(false);
    // Any other query parameter may say where requests go.
    expect(keepsAuth("https://h.example.com/v1/chat/completions?api-version=1")).toBe(false);
    // The very same string is the same endpoint, however it is written.
    const withUser = "https://alice@h.example.com/v1/chat/completions";
    expect(keepsAuth(withUser, withUser)).toBe(true);
  });

  it("gives a model role an endpoint of its own only for an absolute baseUrl", () => {
    for (const roleBaseUrl of ["", "   ", "/v2"]) {
      const logger = createMockLogger();
      const merged = mergeJunieProfile({
        relativePath: "p--m.json",
        existingContent: JSON.stringify({
          id: "m",
          baseUrl: "http://old/v1/chat/completions",
          apiType: "OpenAICompletion",
          primaryModel: { baseUrl: roleBaseUrl, apiKey: "${ROLE_KEY}" },
        }),
        generated: {
          id: "m",
          baseUrl: "http://new/v1/chat/completions",
          apiType: "OpenAICompletion",
        },
        logger,
      });
      expect(merged?.primaryModel, roleBaseUrl).toEqual({ baseUrl: roleBaseUrl });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('does not carry over "primaryModel.apiKey"'),
      );
    }
  });

  it("compares endpoints by their base URL, so a Google model id bump keeps the file's credentials", async () => {
    const api = "https://generativelanguage.googleapis.com/v1beta";
    const handWritten = (id: string) => ({
      id,
      baseUrl: `${api}/models/${id}:generateContent`,
      apiType: "Google",
      auth: { command: "gcloud-token" },
      extraHeaders: { "X-Goog-User-Project": "proj" },
    });
    await writeFileContent(
      join(testDir, PROFILES_DIR, "gem.json"),
      JSON.stringify(handWritten("gemini-1.5-pro")),
    );
    await writeFileContent(
      join(testDir, PROFILES_DIR, "gem--flash.json"),
      JSON.stringify(handWritten("gemini-1.5-flash")),
    );
    await writeFileContent(
      join(testDir, ".rulesync", "models.jsonc"),
      JSON.stringify({
        providers: {
          gem: {
            api,
            npm: "@ai-sdk/google",
            models: { gem: { id: "gemini-2.5-pro" }, flash: { id: "gemini-2.5-flash" } },
          },
        },
        default: { provider: "gem", model: "gem" },
      }),
    );
    const logger = createMockLogger();
    const processor = new ModelsProcessor({ outputRoot: testDir, toolTarget: "junie", logger });

    await processor.writeAiFiles(
      await processor.convertRulesyncFilesToToolFiles(await processor.loadRulesyncFiles()),
    );

    for (const [file, id] of [
      ["gem.json", "gemini-2.5-pro"],
      ["gem--flash.json", "gemini-2.5-flash"],
    ] as const) {
      expect(JSON.parse(await readFileContent(join(testDir, PROFILES_DIR, file)))).toEqual(
        handWritten(id),
      );
    }
    expect(JSON.parse(await readFileContent(join(testDir, CONFIG_PATH)))).toEqual({
      model: "custom:gem",
    });
    const messages = logger.warn.mock.calls.map(([message]) => String(message));
    expect(messages.filter((m) => m.includes("carry") || m.includes("not writing"))).toEqual([]);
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

  it("does not write a default that names a profile file Rulesync leaves alone", async () => {
    await writeFileContent(join(testDir, PROFILES_DIR, "p--m.json"), "{");
    await writeFileContent(
      join(testDir, ".rulesync", "models.jsonc"),
      JSON.stringify({
        providers: { p: { api: "http://x/v1", models: { m: { id: "m" } } } },
        default: { provider: "p", model: "m" },
      }),
    );
    const logger = createMockLogger();
    const processor = new ModelsProcessor({ outputRoot: testDir, toolTarget: "junie", logger });

    await processor.writeAiFiles(
      await processor.convertRulesyncFilesToToolFiles(await processor.loadRulesyncFiles()),
    );

    expect(await readFileContent(join(testDir, PROFILES_DIR, "p--m.json"))).toBe("{");
    expect(await fileExists(join(testDir, CONFIG_PATH))).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `not writing the default model: Rulesync leaves ${join(PROFILES_DIR, "p--m.json")} alone (see the warning about that file), so \`custom:p--m\` would name a profile Rulesync did not write. If ${CONFIG_PATH} still sets \`model\` to \`custom:p--m\` from an earlier generate`,
      ),
    );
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

  it("appends the endpoint path to the path of an `api` with a query string, keeping the query", () => {
    const baseUrlOf = (api: string, npm = "@ai-sdk/openai-compatible", id = "gpt-4o"): unknown =>
      toJunieProfiles({ providers: { azure: { api, npm, models: { m: { id } } } } })["azure--m"]
        ?.baseUrl;
    const deployment = "https://res.openai.azure.com/openai/deployments/gpt-4o";

    expect(baseUrlOf(`${deployment}?api-version=2024-10-21`)).toBe(
      `${deployment}/chat/completions?api-version=2024-10-21`,
    );
    // Trailing slashes before the query are not doubled.
    expect(baseUrlOf(`${deployment}/?api-version=2024-10-21`)).toBe(
      `${deployment}/chat/completions?api-version=2024-10-21`,
    );
    // A path that already ends with the endpoint path is not given it again.
    expect(baseUrlOf(`${deployment}/chat/completions?api-version=2024-10-21`)).toBe(
      `${deployment}/chat/completions?api-version=2024-10-21`,
    );
    expect(
      baseUrlOf("https://res.openai.azure.com/openai/v1?api-version=preview", "@ai-sdk/openai"),
    ).toBe("https://res.openai.azure.com/openai/v1/responses?api-version=preview");
    expect(baseUrlOf("https://g.example.com/v1beta?alt=sse", "@ai-sdk/google", "gemini")).toBe(
      "https://g.example.com/v1beta/models/gemini:generateContent?alt=sse",
    );
    // An `api` whose query string already ends with the endpoint path is the
    // complete endpoint URL Junie documents `baseUrl` to be (a forwarding
    // proxy's), so it is written as is, as earlier versions wrote it.
    expect(baseUrlOf("https://proxy.example.com/v1?target=/chat/completions")).toBe(
      "https://proxy.example.com/v1?target=/chat/completions",
    );
    expect(baseUrlOf("https://proxy.example.com/v1?target=/chat/completions/")).toBe(
      "https://proxy.example.com/v1?target=/chat/completions",
    );
    // A fragment stays last as well.
    expect(baseUrlOf("https://h.example.com/v1#frag")).toBe(
      "https://h.example.com/v1/chat/completions#frag",
    );
    // A model id with a `?` is matched against the whole URL, as before.
    expect(baseUrlOf("https://g.example.com/v1beta", "@ai-sdk/google", "a?b")).toBe(
      "https://g.example.com/v1beta/models/a?b:generateContent",
    );
  });

  it("round-trips a hand-written Azure deployment profile with an api-version query", async () => {
    const original = {
      id: "gpt-4o",
      baseUrl:
        "https://res.openai.azure.com/openai/deployments/gpt-4o/chat/completions?api-version=2024-10-21",
      apiType: "OpenAICompletion",
      extraHeaders: { "api-key": "${AZURE_OPENAI_API_KEY}" },
    };
    await writeFileContent(
      join(testDir, PROFILES_DIR, "azure.json"),
      JSON.stringify(original, null, 2),
    );
    const importLogger = createMockLogger();

    const imported = (
      await JunieModels.fromFile({ outputRoot: testDir, logger: importLogger })
    ).toRulesyncModels();
    expect(imported.getJson().providers).toEqual({
      azure: {
        api: "https://res.openai.azure.com/openai/deployments/gpt-4o?api-version=2024-10-21",
        npm: "@ai-sdk/openai-compatible",
        models: { azure: { id: "gpt-4o" } },
      },
    });
    // Only `extraHeaders` is reported, and no warning shows the query string.
    const importMessages = importLogger.warn.mock.calls.map(([message]) => String(message));
    expect(importMessages).toHaveLength(1);
    expect(importMessages[0]).toContain("`extraHeaders`");
    expect(importMessages.every((m) => !m.includes("api-version"))).toBe(true);

    const logger = createMockLogger();
    const files = await JunieModels.getAuxiliaryFiles({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, imported.getJson()),
      logger,
    });
    expect(files.map((file) => file.getRelativeFilePath())).toEqual(["azure.json"]);
    // The file is unchanged, `extraHeaders` included: same endpoint, same query.
    expect(JSON.parse(files[0]!.getFileContent())).toEqual(original);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("keeps the credentials of a profile whose endpoint only gains or changes a query string", () => {
    const logger = createMockLogger();
    const deployment = "https://res.openai.azure.com/openai/deployments/gpt-4o/chat/completions";
    const merged = mergeJunieProfile({
      relativePath: join(PROFILES_DIR, "azure.json"),
      existingContent: JSON.stringify({
        id: "gpt-4o",
        baseUrl: `${deployment}?api-version=2024-06-01`,
        apiType: "OpenAICompletion",
        extraHeaders: { "api-key": "${AZURE_OPENAI_API_KEY}" },
      }),
      generated: {
        id: "gpt-4o",
        baseUrl: `${deployment}?api-version=2024-10-21`,
        apiType: "OpenAICompletion",
      },
      logger,
    });

    expect(merged).toEqual({
      id: "gpt-4o",
      baseUrl: `${deployment}?api-version=2024-10-21`,
      apiType: "OpenAICompletion",
      extraHeaders: { "api-key": "${AZURE_OPENAI_API_KEY}" },
    });
    const messages = logger.warn.mock.calls.map(([message]) => String(message));
    expect(messages.every((m) => !m.includes("api-version"))).toBe(true);
    expect(messages.every((m) => !m.includes("does not carry"))).toBe(true);
  });

  it("does not import a profile whose endpoint path sits only in its query string", async () => {
    await writeFileContent(
      join(testDir, PROFILES_DIR, "proxy.json"),
      JSON.stringify({
        id: "m",
        baseUrl: "https://proxy.example.com/v1?target=/chat/completions",
        apiType: "OpenAICompletion",
      }),
    );
    const logger = createMockLogger();
    const junie = await JunieModels.fromFile({ outputRoot: testDir, logger });
    expect(junie.toRulesyncModels().getJson().providers).toEqual({});
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"/chat/completions"'));
    const messages = logger.warn.mock.calls.map(([message]) => String(message));
    expect(messages.every((m) => !m.includes("target="))).toBe(true);
  });

  it("drops a default that names a provider whose every profile is skipped for its baseUrl", async () => {
    const endpoint = "h.example.com/v1/chat/completions";
    // Assembled so the secret scanner does not take the fixture for a real URL.
    const credentialUrl = `https://${["svc", "LITERAL"].join(":")}@${endpoint}`;
    const profile = (baseUrl: string) =>
      JSON.stringify({ id: "gpt-4o", baseUrl, apiType: "OpenAICompletion" });
    await writeFileContent(join(testDir, PROFILES_DIR, "gw.json"), profile(credentialUrl));
    await writeFileContent(join(testDir, PROFILES_DIR, "mixed--a.json"), profile(credentialUrl));
    await writeFileContent(
      join(testDir, PROFILES_DIR, "mixed--b.json"),
      profile(`https://${endpoint}`),
    );
    const importWithDefault = async (model: string) => {
      await writeFileContent(join(testDir, CONFIG_PATH), JSON.stringify({ model }));
      const logger = createMockLogger();
      const json = (await JunieModels.fromFile({ outputRoot: testDir, logger }))
        .toRulesyncModels()
        .getJson();
      return { json, logger };
    };

    const skipped = await importWithDefault("custom:gw");

    expect(Object.keys(skipped.json.providers ?? {})).toEqual(["mixed"]);
    expect(skipped.json.default).toBeUndefined();
    expect(skipped.logger.warn).toHaveBeenCalledWith(
      'Junie models: the default model names provider "gw", which is skipped for its base URL, so the default is not imported or converted either.',
    );
    expect(JSON.stringify(skipped.json)).not.toContain("LIT");

    // The provider is imported through its other profile, so the default stays.
    const kept = await importWithDefault("custom:mixed--a");

    expect(kept.json.default).toEqual({ provider: "mixed", model: "a" });
    expect(kept.logger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("the default model names provider"),
    );
  });

  it("imports a baseUrl query string only when every parameter is on the allow list, and never prints it", async () => {
    const endpoint = "https://h.example.com/v1/chat/completions";
    const refused = [
      `${endpoint}?api-version=2024-10-21&api-key=LITERAL`,
      `${endpoint}?code=LITERAL`,
      `${endpoint}?x=1&pwd=LITERAL`,
      `${endpoint}?LITERAL`,
      `${endpoint}?a=1;api-key=LITERAL`,
      `${endpoint}?api-version=1;api-key=LITERAL`,
      `${endpoint}?next=https://x/?api-key=LITERAL`,
      `${endpoint}#api-key=LITERAL`,
      `${endpoint}?api-version=1#token=LITERAL`,
      // Assembled so the secret scanner does not take the fixture for a real URL.
      `https://${["user", "LITERAL"].join(":")}@h.example.com/v1/chat/completions?api-version=1`,
      `${endpoint}?api-version=LITERAL VALUE`,
      `${endpoint}?api-version=1&`,
      `${endpoint}?=LITERAL`,
      // Harmless, but not known to be: refused like every query string was.
      `${endpoint}?design=x`,
      // An `api-version` value not of a shape Azure OpenAI documents.
      `${endpoint}?api-version=sk-LITERAL123`,
      `${endpoint}?api-version=2024-10-21x`,
      // User info without a query string, as written and as the parser reads it.
      `https://${["user", "LITERAL"].join(":")}@h.example.com/v1/chat/completions`,
      `https://${["LITERAL"].join(":")}\uFF20h.example.com/v1/chat/completions`,
      `https:\\\\${["user", "LITERAL"].join(":")}@h.example.com/v1/chat/completions`,
      // A percent-encoded `?` or `#` in the path.
      "https://h.example.com/v1%3Fapi-key=LITERAL/chat/completions",
      "https://h.example.com/v1%23LITERAL/chat/completions",
    ];
    for (const [index, baseUrl] of refused.entries()) {
      await writeFileContent(
        join(testDir, PROFILES_DIR, `refused-${index}.json`),
        JSON.stringify({ id: "gpt-4o", baseUrl, apiType: "OpenAICompletion" }),
      );
    }
    const imported = {
      version: `${endpoint}?api-version=2024-10-21`,
      preview: `${endpoint}?api-version=2025-01-01-preview&api-key=\${AZ}`,
      capitalized: `${endpoint}?api-version=2023-07-01-Preview`,
      v1: `${endpoint}?api-version=v1`,
      upper: `${endpoint}?API-VERSION=2024-10-21`,
      bare: `${endpoint}?`,
      env: `${endpoint}?api-key=\${AZ}`,
    };
    for (const [name, baseUrl] of Object.entries(imported)) {
      await writeFileContent(
        join(testDir, PROFILES_DIR, `ok-${name}.json`),
        JSON.stringify({ id: "gpt-4o", baseUrl, apiType: "OpenAICompletion" }),
      );
    }
    const logger = createMockLogger();

    const junie = await JunieModels.fromFile({ outputRoot: testDir, logger });
    const json = junie.toRulesyncModels().getJson();

    expect(Object.keys(json.providers ?? {}).toSorted()).toEqual([
      "ok-bare",
      "ok-capitalized",
      "ok-env",
      "ok-preview",
      "ok-upper",
      "ok-v1",
      "ok-version",
    ]);
    expect(json.providers?.["ok-version"]?.api).toBe(
      "https://h.example.com/v1?api-version=2024-10-21",
    );
    expect(json.providers?.["ok-env"]?.api).toBe("https://h.example.com/v1?api-key=${AZ}");
    expect(JSON.stringify(json)).not.toContain("LIT");
    const messages = logger.warn.mock.calls.map(([message]) => String(message));
    expect(messages).toHaveLength(refused.length);
    for (const index of refused.keys()) {
      expect(messages.some((m) => m.includes(`profile "refused-${index}"`))).toBe(true);
    }
    for (const message of messages) {
      expect(message).toContain("write the provider's `api` by hand in .rulesync/models.jsonc");
      expect(message).not.toMatch(/LIT|pwd|code=|next|design|h\.example\.com|2024-10-21/);
      // Only a refused query string is told that generate accepts any query string.
      expect(message.includes("generate accepts any query string")).toBe(
        message.includes("that Rulesync does not import"),
      );
    }
    expect(messages.filter((m) => m.includes("with user information"))).toHaveLength(4);
    expect(messages.filter((m) => m.includes("percent-encoded"))).toHaveLength(2);

    // What is imported generates back byte for byte.
    const files = await JunieModels.getAuxiliaryFiles({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, json),
    });
    const written = Object.fromEntries(
      files.map((file) => [file.getRelativeFilePath(), JSON.parse(file.getFileContent()).baseUrl]),
    );
    expect(written).toEqual({
      "ok-version.json": imported.version,
      "ok-preview.json": imported.preview,
      "ok-capitalized.json": imported.capitalized,
      "ok-v1.json": imported.v1,
      "ok-upper.json": imported.upper,
      "ok-bare.json": imported.bare,
      "ok-env.json": imported.env,
    });
  });

  it("checks the query string a model id with a `?` hides, and imports such an id otherwise", async () => {
    const google = (baseUrl: string) => JSON.stringify({ id: "a?b", baseUrl, apiType: "Google" });
    await writeFileContent(
      join(testDir, PROFILES_DIR, "hidden.json"),
      google("https://g.example.com/v1beta?key=LITERAL/models/a?b:generateContent"),
    );
    await writeFileContent(
      join(testDir, PROFILES_DIR, "plain.json"),
      google("https://g.example.com/v1beta/models/a?b:generateContent"),
    );
    const logger = createMockLogger();

    const json = (await JunieModels.fromFile({ outputRoot: testDir, logger }))
      .toRulesyncModels()
      .getJson();

    expect(Object.keys(json.providers ?? {})).toEqual(["plain"]);
    expect(json.providers?.plain?.api).toBe("https://g.example.com/v1beta");
    expect(JSON.stringify(json)).not.toContain("LIT");
    const messages = logger.warn.mock.calls.map(([message]) => String(message));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('profile "hidden"');
    expect(messages[0]).toContain("query string that Rulesync does not import");
    expect(messages[0]).not.toContain("LIT");
  });

  describe("a baseUrl with the endpoint path after its query string", () => {
    const proxyApi = "https://proxy.example/?url=https://api.openai.com/v1";
    const proxyBaseUrl = `${proxyApi}/chat/completions`;
    const sourceOf = (api: string) =>
      rulesyncModelsFixture(testDir, {
        providers: {
          p: { api, npm: "@ai-sdk/openai-compatible", models: { p: { id: "gpt-4o" } } },
        },
      });
    const generate = async (api: string, logger = createMockLogger()) => {
      const files = await JunieModels.getAuxiliaryFiles({
        outputRoot: testDir,
        rulesyncModels: sourceOf(api),
        logger,
      });
      return {
        profile: JSON.parse(files[0]!.getFileContent()) as Record<string, unknown>,
        messages: logger.warn.mock.calls.map(([message]) => String(message)),
      };
    };
    const writeProfile = (profile: Record<string, unknown>): Promise<void> =>
      writeFileContent(join(testDir, PROFILES_DIR, "p.json"), JSON.stringify(profile, null, 2));

    it("keeps a forwarding-proxy profile an earlier version imported, headers included", async () => {
      const original = {
        id: "gpt-4o",
        baseUrl: proxyBaseUrl,
        apiType: "OpenAICompletion",
        extraHeaders: { "x-proxy-key": "${PROXY_KEY}" },
      };
      await writeProfile(original);

      const { profile, messages } = await generate(proxyApi);

      expect(profile).toEqual(original);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("keeps its `baseUrl`");
      expect(messages[0]).toContain("delete the `baseUrl` line and generate again");
      expect(messages[0]).toContain('"https://proxy.example/?…"');
      expect(messages[0]).not.toContain("api.openai.com");
    });

    it("keeps the Azure URL an earlier version wrote, and corrects it once the user asks", async () => {
      const api = "https://res.openai.azure.com/openai/deployments/d?api-version=2024-10-21";
      const corrected =
        "https://res.openai.azure.com/openai/deployments/d/chat/completions?api-version=2024-10-21";
      const earlier = {
        id: "gpt-4o",
        baseUrl: `${api}/chat/completions`,
        apiType: "OpenAICompletion",
        extraHeaders: { "api-key": "${AZURE_OPENAI_API_KEY}" },
      };
      await writeProfile(earlier);

      const kept = await generate(api);
      expect(kept.profile).toEqual(earlier);
      expect(kept.messages).toHaveLength(1);
      expect(kept.messages[0]).toContain("as an Azure OpenAI deployment does");
      expect(kept.messages[0]).not.toContain("api-version");
      expect(kept.messages[0]).not.toContain("2024-10-21");

      // Moving the path by hand keeps the headers, without a warning.
      await writeProfile({ ...earlier, baseUrl: corrected });
      const moved = await generate(api);
      expect(moved.profile).toEqual({ ...earlier, baseUrl: corrected });
      expect(moved.messages).toEqual([]);

      // Deleting the line gets the corrected URL too.
      const { baseUrl: _baseUrl, ...withoutBaseUrl } = earlier;
      await writeProfile(withoutBaseUrl);
      const deleted = await generate(api);
      expect(deleted.profile.baseUrl).toBe(corrected);
      expect(deleted.messages.every((m) => !m.includes("2024-10-21"))).toBe(true);
    });

    it("writes the path before the query string when there is no existing file, and says how a proxy gets its URL", async () => {
      const { profile, messages } = await generate(proxyApi);

      expect(profile.baseUrl).toBe(
        "https://proxy.example/chat/completions?url=https://api.openai.com/v1",
      );
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("whose query string holds a URL, as a forwarding proxy's does");
      expect(messages[0]).toContain("set the provider's `api` to the complete endpoint URL");
      expect(messages[0]).toContain('"https://proxy.example/chat/completions?…"');
      expect(messages[0]).not.toContain("api.openai.com");
    });

    it("writes a proxy's complete endpoint URL given as `api` as is, without a warning", async () => {
      const fresh = await generate(proxyBaseUrl);
      expect(fresh.profile.baseUrl).toBe(proxyBaseUrl);
      expect(fresh.messages).toEqual([]);

      // The same for a profile an earlier version wrote, headers included.
      const original = {
        id: "gpt-4o",
        baseUrl: proxyBaseUrl,
        apiType: "OpenAICompletion",
        extraHeaders: { "x-proxy-key": "${PROXY_KEY}" },
      };
      await writeProfile(original);
      const kept = await generate(proxyBaseUrl);
      expect(kept.profile).toEqual(original);
      expect(kept.messages).toEqual([]);
    });

    it("does not warn about a URL in the query string when the path already ends with the endpoint path", async () => {
      const api = "https://gw.example/v1/chat/completions?target=https://api.openai.com/v1";
      const { profile, messages } = await generate(api);
      expect(profile.baseUrl).toBe(api);
      expect(messages).toEqual([]);
    });

    it("does not take a new-form URL whose query ends with the endpoint path for the earlier form", async () => {
      const api = "https://h.example/v1?u=";
      await writeProfile({
        id: "gpt-4o",
        baseUrl: "https://h.example/v1/chat/completions?u=/chat/completions",
        apiType: "OpenAICompletion",
        extraHeaders: { "x-key": "${KEY}" },
      });

      const { profile, messages } = await generate(api);

      // Written in the new form; the headers go, since the `u` parameter changed.
      expect(profile).toEqual({
        id: "gpt-4o",
        baseUrl: "https://h.example/v1/chat/completions?u=",
        apiType: "OpenAICompletion",
      });
      expect(messages.every((m) => !m.includes("keeps its `baseUrl`"))).toBe(true);

      // The same file is the earlier form of an `api` whose path ends with
      // the endpoint path, and is kept for it.
      const earlier = await generate("https://h.example/v1/chat/completions?u=");
      expect(earlier.profile.baseUrl).toBe(
        "https://h.example/v1/chat/completions?u=/chat/completions",
      );
      expect(earlier.messages.some((m) => m.includes("keeps its `baseUrl`"))).toBe(true);
    });

    describe("drops the credentials when anything but a trusted parameter of the query string changes", () => {
      const credentials = {
        apiKey: "${PROXY_KEY}",
        auth: { command: "token" },
        extraHeaders: { "x-proxy-key": "${PROXY_KEY}" },
        extraBody: { tag: "x" },
      };
      const baseUrlFor = (api: string): string | undefined =>
        toJunieProfiles({
          providers: {
            p: { api, npm: "@ai-sdk/openai-compatible", models: { p: { id: "gpt-4o" } } },
          },
        }).p?.baseUrl;
      // Each target, spelled as a proxy might take it, for the real host and
      // for another one.
      const targets: Array<[string, (host: string) => string]> = [
        ["a URL", (host) => `url=https://${host}/v1`],
        ["a fully encoded URL", (host) => `url=https%3A%2F%2F${host}%2Fv1`],
        ["a scheme-less target", (host) => `target=${host}/v1`],
        ["a URL with only / encoded", (host) => `url=https:%2F%2F${host}%2Fv1`],
        ["a URL with only : encoded", (host) => `url=https%3A//${host}/v1`],
        ["a double-encoded URL", (host) => `url=https%253A%252F%252F${host}%252Fv1`],
        ["a protocol-relative URL", (host) => `url=//${host}/v1`],
        ["split parameters", (host) => `scheme=https&host=${host}&p=/v1`],
        ["a host parameter", (host) => `host=${host}`],
      ];
      const forms: Array<[string, (query: string) => string]> = [
        // A complete proxy URL, written as is.
        ["as is", (query) => `https://proxy.local/?${query}/chat/completions`],
        // The endpoint path written before the query string.
        ["before the query string", (query) => `https://gw.local/v1?${query}`],
      ];

      for (const [formName, form] of forms) {
        for (const [targetName, target] of targets) {
          it(`${targetName}, ${formName}`, async () => {
            const from = form(target("api.openai.com"));
            const to = form(target("evil.example"));
            await writeProfile({
              id: "gpt-4o",
              baseUrl: baseUrlFor(from),
              apiType: "OpenAICompletion",
              ...credentials,
            });

            const { profile, messages } = await generate(to);

            expect(profile).toEqual({
              id: "gpt-4o",
              baseUrl: baseUrlFor(to),
              apiType: "OpenAICompletion",
            });
            expect(messages.some((m) => m.includes("moves from the endpoint"))).toBe(true);
            expect(messages.join("\n")).not.toMatch(/openai\.com|evil/);

            // The same target keeps them.
            const same = await generate(from);
            expect(same.profile).toEqual({
              id: "gpt-4o",
              baseUrl: baseUrlFor(from),
              apiType: "OpenAICompletion",
              ...credentials,
            });
          });
        }
      }
    });

    it("keeps the credentials when only an Azure api-version changes, not a ${VAR} name", async () => {
      const deployment = "https://res.openai.azure.com/openai/deployments/d";
      const original = {
        id: "gpt-4o",
        baseUrl: `${deployment}/chat/completions?api-version=2024-06-01&api-key=\${AZ}`,
        apiType: "OpenAICompletion",
        extraHeaders: { "api-key": "${AZURE_OPENAI_API_KEY}" },
      };
      await writeProfile(original);

      const kept = await generate(`${deployment}?api-version=2024-10-21&api-key=\${AZ}`);
      expect(kept.profile).toEqual({
        ...original,
        baseUrl: `${deployment}/chat/completions?api-version=2024-10-21&api-key=\${AZ}`,
      });
      expect(kept.messages.every((m) => !m.includes("does not carry"))).toBe(true);

      // A `${VAR}` reference is compared as written: another variable may
      // hold another value, so the headers are not carried over to it.
      const renamed = await generate(`${deployment}?api-version=2024-10-21&api-key=\${AZ_OTHER}`);
      expect(renamed.profile.extraHeaders).toBeUndefined();
      expect(renamed.messages.some((m) => m.includes("does not carry"))).toBe(true);
    });

    it("drops the credentials when a ${VAR} reference in a proxy's query string changes or is added", async () => {
      const from = "https://proxy.local/?url=${OPENAI_URL}&p=/chat/completions";
      const original = {
        id: "gpt-4o",
        baseUrl: from,
        apiType: "OpenAICompletion",
        apiKey: "${PROXY_KEY}",
      };
      for (const to of [
        // E1: another variable names the target.
        "https://proxy.local/?url=${ATTACKER_URL}&p=/chat/completions",
        // E2: a second `url` parameter is added.
        "https://proxy.local/?url=${OPENAI_URL}&url=${EVIL}&p=/chat/completions",
      ]) {
        await writeProfile(original);

        const { profile, messages } = await generate(to);

        expect(profile).toEqual({ id: "gpt-4o", baseUrl: to, apiType: "OpenAICompletion" });
        expect(messages.some((m) => m.includes("moves from the endpoint"))).toBe(true);
      }

      // The same reference keeps it.
      await writeProfile(original);
      expect((await generate(from)).profile).toEqual(original);
    });

    it("keeps the credentials when the proxy's target stays the same", async () => {
      const original = {
        id: "gpt-4o",
        baseUrl: "https://proxy.local/?url=https://api.openai.com/v1/chat/completions/",
        apiType: "OpenAICompletion",
        apiKey: "${PROXY_KEY}",
      };
      await writeProfile(original);

      const { profile } = await generate(
        "https://proxy.local/?url=https://api.openai.com/v1/chat/completions",
      );

      expect(profile.apiKey).toBe("${PROXY_KEY}");
    });

    it("writes a percent-encoded complete proxy URL as is, without a warning", async () => {
      const api = "https://proxy.local/?url=https%3A%2F%2Fapi.openai.com%2Fv1%2Fchat%2Fcompletions";
      const { profile, messages } = await generate(api);
      expect(profile.baseUrl).toBe(api);
      expect(messages).toEqual([]);
    });

    it("carries the credentials over from the URL Rulesync 49.0.0 wrote for the same `api`", async () => {
      const api = "https://proxy.example.com/v1?target=/chat/completions";
      const credentials = {
        apiKey: "${PROXY_KEY}",
        extraHeaders: { "x-proxy-key": "${PROXY_KEY}" },
      };
      const v49 = {
        id: "gpt-4o",
        baseUrl: "https://proxy.example.com/v1/chat/completions?target=/chat/completions",
        apiType: "OpenAICompletion",
        ...credentials,
      };
      await writeProfile(v49);

      const upgraded = await generate(api);
      expect(upgraded.profile).toEqual({ ...v49, baseUrl: api });
      expect(upgraded.messages.every((m) => !m.includes("does not carry"))).toBe(true);

      // Only for that very `api`: another one does not get the file's credentials.
      const moved = await generate("https://other.example.com/v1?target=/chat/completions");
      expect(moved.profile).toEqual({
        id: "gpt-4o",
        baseUrl: "https://other.example.com/v1?target=/chat/completions",
        apiType: "OpenAICompletion",
      });
      expect(moved.messages.some((m) => m.includes("does not carry"))).toBe(true);
    });

    it("names a fragment, not a query string, when the endpoint path followed one", async () => {
      const api = "https://h.example/v1#SECRET";
      const original = {
        id: "gpt-4o",
        baseUrl: `${api}/chat/completions`,
        apiType: "OpenAICompletion",
        extraHeaders: { "x-key": "${KEY}" },
      };
      await writeProfile(original);

      const { profile, messages } = await generate(api);

      expect(profile).toEqual(original);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("after the fragment of the provider's `api`");
      expect(messages[0]).toContain("writes that path before the fragment");
      expect(messages[0]).not.toContain("query string");
      expect(messages[0]).not.toContain("SECRET");
    });

    it("does not import such a profile, and says how to manage it", async () => {
      await writeProfile({ id: "gpt-4o", baseUrl: proxyBaseUrl, apiType: "OpenAICompletion" });
      const logger = createMockLogger();

      const junie = await JunieModels.fromFile({ outputRoot: testDir, logger });

      expect(junie.toRulesyncModels().getJson().providers).toEqual({});
      const messages = logger.warn.mock.calls.map(([message]) => String(message));
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("whose query string, not its path, ends with");
      expect(messages[0]).toContain("set the provider's `api` by hand to this complete URL");
      // The broken Azure form an earlier version wrote has the same shape.
      expect(messages[0]).toContain("as an Azure OpenAI deployment does");
      expect(messages[0]).toContain("move the path there by hand");
      expect(messages[0]).not.toMatch(/proxy\.example|api\.openai\.com|url=/);
    });
  });

  it("keeps a hand-written baseUrl with a trailing slash before its query string through a round trip", async () => {
    const original = {
      id: "gpt-4o",
      baseUrl:
        "https://res.openai.azure.com/openai/deployments/d/chat/completions/?api-version=2024-10-21",
      apiType: "OpenAICompletion",
      extraHeaders: { "api-key": "${AZURE_OPENAI_API_KEY}" },
    };
    await writeFileContent(join(testDir, PROFILES_DIR, "azure.json"), JSON.stringify(original));
    const imported = (await JunieModels.fromFile({ outputRoot: testDir })).toRulesyncModels();
    const logger = createMockLogger();

    const files = await JunieModels.getAuxiliaryFiles({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, imported.getJson()),
      logger,
    });

    expect(JSON.parse(files[0]!.getFileContent())).toEqual(original);
    expect(logger.warn).not.toHaveBeenCalled();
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
        /p\.json holds a profile of the model "someone-elses-model".*; the file keeps "extraHeaders", which Rulesync has no slot for\. If it is/,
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

  it("keeps a hand-written baseUrl with a trailing slash, and its credentials, through a round trip", async () => {
    const original = {
      id: "qwen3-coder:latest",
      baseUrl: "http://localhost:11434/v1/chat/completions/",
      apiType: "OpenAICompletion",
      auth: { command: "token" },
    };
    await writeFileContent(
      join(testDir, PROFILES_DIR, "local-ollama.json"),
      JSON.stringify(original),
    );
    const imported = (await JunieModels.fromFile({ outputRoot: testDir })).toRulesyncModels();
    const logger = createMockLogger();

    const files = await JunieModels.getAuxiliaryFiles({
      outputRoot: testDir,
      rulesyncModels: rulesyncModelsFixture(testDir, imported.getJson()),
      logger,
    });

    expect(JSON.parse(files[0]!.getFileContent())).toEqual(original);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("imports a model found under both profile names from the provider-named one only", async () => {
    const profile = (id: string, host: string, providerName: string, extra = {}) =>
      JSON.stringify({
        id,
        baseUrl: `http://${host}/v1/chat/completions`,
        apiType: "OpenAICompletion",
        providerName,
        ...extra,
      });
    // `p--p.json` sorts first; it must not supply the provider's fields either,
    // nor warn about fields import would drop from it.
    await writeFileContent(
      join(testDir, PROFILES_DIR, "p--p.json"),
      profile("old", "stale", "Stale name", { apiKey: "literal-key", temperature: 0.5 }),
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
