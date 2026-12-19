import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { MODELS_SOURCE } from "../../test-utils/models-fixtures.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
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
    expect(RulesyncModelsFileSchema.safeParse(MODELS_SOURCE).success).toBe(true);
    expect(
      RulesyncModelsFileSchema.safeParse({
        providers: { local: { models: { m: { id: "m", limit: { context: "lots" } } } } },
      }).success,
    ).toBe(false);
    expect(RulesyncModelsFileSchema.safeParse({ default: { provider: "x" } }).success).toBe(false);
  });

  it("rejects env entries that are not variable names", () => {
    for (const name of ["sk-literal-key", "A}{file:~/.ssh/id_rsa", ""]) {
      expect(
        RulesyncModelsFileSchema.safeParse({ providers: { p: { env: [name] } } }).success,
      ).toBe(false);
    }
    expect(
      RulesyncModelsFileSchema.safeParse({ providers: { p: { env: ["OK_KEY_1"] } } }).success,
    ).toBe(true);
  });

  it("rejects values OpenCode would reject", () => {
    const withModel = (model: Record<string, unknown>) => ({
      providers: { p: { models: { m: { id: "m", ...model } } } },
    });
    expect(
      RulesyncModelsFileSchema.safeParse(withModel({ release_date: "2025/01/15" })).success,
    ).toBe(false);
    expect(RulesyncModelsFileSchema.safeParse(withModel({ release_date: "2025-01" })).success).toBe(
      true,
    );
    expect(RulesyncModelsFileSchema.safeParse(withModel({ limit: { context: 1.5 } })).success).toBe(
      false,
    );
    expect(
      RulesyncModelsFileSchema.safeParse(withModel({ modalities: { input: ["images"] } })).success,
    ).toBe(false);
    expect(
      RulesyncModelsFileSchema.safeParse({
        providers: {},
        default: { provider: "a/b", model: "m" },
      }).success,
    ).toBe(false);
    expect(
      RulesyncModelsFileSchema.safeParse({
        providers: {},
        default: { provider: "a", model: "m#x" },
      }).success,
    ).toBe(false);
    expect(
      RulesyncModelsFileSchema.safeParse({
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
    expect(RulesyncModelsFileSchema.safeParse(withValue(true)).success).toBe(true);
    expect(RulesyncModelsFileSchema.safeParse(withValue("yes")).success).toBe(false);
  });

  it("resolves the tool-scoped override block", () => {
    const config = RulesyncModelsFileSchema.parse({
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
