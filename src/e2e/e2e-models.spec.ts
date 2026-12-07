import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { RULESYNC_MODELS_RELATIVE_FILE_PATH } from "../constants/rulesync-paths.js";
import { ModelsProcessor } from "../features/models/models-processor.js";
import { readFileContent, writeFileContent } from "../utils/file.js";
import {
  assertGenerateMatrixCoversTargets,
  runGenerate,
  runImport,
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

  it("covers every models target in the generate matrix", () => {
    assertGenerateMatrixCoversTargets({
      processor: ModelsProcessor,
      testedTargets: modelsGenerateTargets.map(({ target }) => target),
    });
  });
});
