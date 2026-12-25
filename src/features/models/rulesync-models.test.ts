import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { MODELS_SOURCE } from "../../test-utils/models-fixtures.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import * as v from "../../utils/valibot.js";
import {
  forTargetModelConfig,
  RulesyncModels,
  RulesyncModelsFileSchema,
} from "./rulesync-models.js";

describe("RulesyncModels", () => {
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

  it("accepts a models.dev-shaped source file and rejects bad shapes", () => {
    expect(v.safeParse(RulesyncModelsFileSchema, MODELS_SOURCE).success).toBe(true);
    expect(
      v.safeParse(RulesyncModelsFileSchema, {
        providers: { local: { models: { m: { id: "m", limit: { context: "lots" } } } } },
      }).success,
    ).toBe(false);
    expect(v.safeParse(RulesyncModelsFileSchema, { default: { provider: "x" } }).success).toBe(
      false,
    );
  });

  it("rejects env entries that are not variable names", () => {
    for (const name of ["sk-literal-key", "A}{file:~/.ssh/id_rsa", ""]) {
      expect(
        v.safeParse(RulesyncModelsFileSchema, { providers: { p: { env: [name] } } }).success,
      ).toBe(false);
    }
    expect(
      v.safeParse(RulesyncModelsFileSchema, { providers: { p: { env: ["OK_KEY_1"] } } }).success,
    ).toBe(true);
  });

  it("checks `discovery` in the opencode block as OpenCode does", () => {
    const withDiscovery = (discovery: unknown) => ({
      providers: {},
      opencode: { providers: { gw: { api: "https://gw.example/v1", discovery } } },
    });
    for (const discovery of [
      { format: "openai" },
      { format: "openrouter", path: "/api/v1/models" },
      { format: "litellm", path: "/v1/model/info" },
      null,
    ]) {
      expect(v.safeParse(RulesyncModelsFileSchema, withDiscovery(discovery)).success).toBe(true);
    }
    for (const discovery of [
      {},
      { format: "ollama" },
      { format: "openai", path: "models" },
      { format: "openai", path: "//other.example/models" },
      { format: "openai", path: "/a b" },
      { format: "openai", path: "/a\\b" },
      "openai",
    ]) {
      expect(v.safeParse(RulesyncModelsFileSchema, withDiscovery(discovery)).success).toBe(false);
    }
    // Only the opencode block checks it; elsewhere it is an unknown key that
    // generate warns about.
    expect(
      v.safeParse(RulesyncModelsFileSchema, {
        providers: { gw: { discovery: { format: "ollama" } } },
      }).success,
    ).toBe(true);
  });

  it("rejects values OpenCode would reject", () => {
    const withModel = (model: Record<string, unknown>) => ({
      providers: { p: { models: { m: { id: "m", ...model } } } },
    });
    expect(
      v.safeParse(RulesyncModelsFileSchema, withModel({ release_date: "2025/01/15" })).success,
    ).toBe(false);
    expect(
      v.safeParse(RulesyncModelsFileSchema, withModel({ release_date: "2025-01" })).success,
    ).toBe(true);
    expect(
      v.safeParse(RulesyncModelsFileSchema, withModel({ limit: { context: 1.5 } })).success,
    ).toBe(false);
    expect(
      v.safeParse(RulesyncModelsFileSchema, withModel({ modalities: { input: ["images"] } }))
        .success,
    ).toBe(false);
    expect(
      v.safeParse(RulesyncModelsFileSchema, {
        providers: {},
        default: { provider: "a/b", model: "m" },
      }).success,
    ).toBe(false);
    expect(
      v.safeParse(RulesyncModelsFileSchema, {
        providers: {},
        default: { provider: "a", model: "m#x" },
      }).success,
    ).toBe(false);
    expect(
      v.safeParse(RulesyncModelsFileSchema, {
        providers: {},
        default: { provider: "a", model: "b/c" },
      }).success,
    ).toBe(true);
  });

  it("rejects a source file with prototype pollution keys", () => {
    expect(
      () =>
        new RulesyncModels({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "models.jsonc",
          fileContent: '{"providers":{"__proto__":{"models":{}}}}',
          validate: true,
        }),
    ).toThrow();
  });

  it("accepts a boolean dynamic_models on a goose block provider only", () => {
    const withValue = (dynamicModels: unknown) => ({
      providers: {},
      goose: { providers: { p: { api: "http://x/v1", dynamic_models: dynamicModels } } },
    });
    expect(v.safeParse(RulesyncModelsFileSchema, withValue(true)).success).toBe(true);
    expect(v.safeParse(RulesyncModelsFileSchema, withValue("yes")).success).toBe(false);
  });

  it("resolves the tool-scoped override block", () => {
    const config = v.parse(RulesyncModelsFileSchema, {
      ...MODELS_SOURCE,
      opencode: {
        providers: { local: { name: "Override", models: {} } },
      },
    });
    expect(forTargetModelConfig({ config, toolTarget: "opencodev1" }).default).toEqual({
      provider: "opencode-go",
      model: "glm-5.3",
    });
    const opencode = forTargetModelConfig({ config, toolTarget: "opencode" });
    expect(opencode.default).toEqual(MODELS_SOURCE.default);
    // A provider named in the block replaces the shared one wholesale.
    expect(opencode.providers.local).toEqual({ name: "Override", models: {} });
  });
});
