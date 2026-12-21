import { expect } from "vite-plus/test";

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

/**
 * Base URLs holding a dummy credential (`LITERAL`), keyed by where it sits,
 * which no models importer may copy into `.rulesync/models.jsonc`. The first
 * is assembled so the secret scanner does not take the fixture for a real URL.
 */
export const CREDENTIAL_BASE_URLS = {
  "user information": `https://${["svc", "LITERAL"].join(":")}@gw.example.com/v1`,
  // Python's URL parser (Hermes Agent) reads `CORP\svc` as the user name.
  "a domain user name": `https://CORP\\${["svc", "LITERAL"].join(":")}@gw.example.com/v1`,
  // A URL parser drops the tab before it reads the URL.
  "a tab in the scheme separator": `https:/\t/CORP\\${["svc", "LITERAL"].join(":")}@gw.example.com/v1`,
  // The variable stands for the scheme.
  "a scheme variable": `\${SCHEME}://${["svc", "LITERAL"].join(":")}@gw.example.com/v1`,
  "a query string": "https://gw.example.com/v1?api_key=LITERAL",
  "path parameters": "https://gw.example.com/v1;api_key=LITERAL",
} as const;

/** The warnings a mock logger received. */
export const warnedMessages = (logger: { warn: { mock: { calls: unknown[][] } } }): string[] =>
  logger.warn.mock.calls.map(([message]) => String(message));

/**
 * Asserts that an import warned about each provider in `providerIds` as
 * skipped for its base URL, and that no warning shows the URL or the
 * credential.
 */
export function expectRefusedBaseUrlWarnings({
  messages,
  providerIds,
}: {
  messages: string[];
  providerIds: string[];
}): void {
  const refusals = messages.filter((message) => message.includes("may hold a key"));
  expect(refusals).toHaveLength(providerIds.length);
  for (const id of providerIds) {
    expect(
      refusals.some(
        (message) =>
          message.includes(`provider "${id}"`) &&
          message.includes("so the provider is skipped: it is not imported or converted"),
      ),
    ).toBe(true);
  }
  for (const message of messages) {
    expect(message).not.toMatch(/LITERAL|gw\.example\.com/);
  }
}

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
