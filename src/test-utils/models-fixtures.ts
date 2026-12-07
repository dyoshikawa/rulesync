import { RulesyncModels, type RulesyncModelsFile } from "../features/models/rulesync-models.js";

export const MODELS_SOURCE = {
  providers: {
    local: {
      name: "Local models",
      npm: "@ai-sdk/openai-compatible",
      api: "http://127.0.0.1:5678/v1",
      env: ["LOCAL_MODELS_KEY"],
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
    },
  },
  default: { provider: "local", model: "qwen3-coder" },
  opencodev1: { default: { provider: "opencode-go", model: "glm-5.3" } },
} satisfies RulesyncModelsFile;

export function rulesyncModelsFixture(
  outputRoot: string,
  source: unknown = MODELS_SOURCE,
): RulesyncModels {
  return new RulesyncModels({
    outputRoot,
    relativeDirPath: ".rulesync",
    relativeFilePath: "models.jsonc",
    fileContent: JSON.stringify(source),
  });
}
