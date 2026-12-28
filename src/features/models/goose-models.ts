// Goose mapping for the `models` feature: each provider of the models.dev-shaped
// source becomes a declarative custom provider file
// (`~/.config/goose/custom_providers/<id>.json`), and the default becomes
// Goose's active provider and model in `~/.config/goose/config.yaml`
// (`active_provider` plus `providers.<id>.model`). Goose reads both from its
// config directory only, so this target is global-only. A credential is only
// ever named (`api_key_env`, which Goose resolves from the environment or its
// keyring), never written.
//
// @see https://github.com/aaif-goose/goose/blob/main/documentation/docs/getting-started/providers.md
// @see https://github.com/aaif-goose/goose/blob/main/documentation/docs/guides/config-files.md
// @see https://github.com/aaif-goose/goose/blob/main/crates/oi-kit-providers/src/declarative.rs
// @see https://github.com/aaif-goose/goose/blob/main/crates/goose/src/config/providers.rs
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  GOOSE_CONFIG_FILE_NAME,
  GOOSE_CUSTOM_PROVIDERS_DIR_PATH,
  GOOSE_GLOBAL_DIR,
} from "../../constants/goose-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { formatError } from "../../utils/error.js";
import { directoryExists, listFileNames, readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { withoutKeys } from "../../utils/object.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isRecord } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import {
  applySharedConfigPatch,
  parseSharedConfigFile,
  sharedConfigFileKey,
} from "../shared/shared-config-gateway.js";
import { defaultUnlessSkipped, isImportableBaseUrl } from "./import-url-guard.js";
import {
  forTargetModelConfig,
  type GooseModelProvider,
  type ModelsDefault,
  ModelsDefaultSchema,
  resolveDefaultModelId,
  type RulesyncModel,
  type RulesyncModelProvider,
  type RulesyncModels,
  type RulesyncModelsFile,
} from "./rulesync-models.js";
import {
  ToolModels,
  type ToolModelsForDeletionParams,
  type ToolModelsFromFileParams,
  type ToolModelsFromRulesyncModelsParams,
  type ToolModelsSettablePaths,
} from "./tool-models.js";

const GooseModelSchema = v.looseObject({
  name: v.string(),
  context_limit: v.optional(v.nullable(v.number())),
  input_token_cost: v.optional(v.nullable(v.number())),
  output_token_cost: v.optional(v.nullable(v.number())),
  cache_read_token_cost: v.optional(v.nullable(v.number())),
  cache_write_token_cost: v.optional(v.nullable(v.number())),
  reasoning: v.optional(v.boolean()),
  supports_vision: v.optional(v.nullable(v.boolean())),
});

const GooseProviderSchema = v.looseObject({
  name: v.optional(v.string()),
  engine: v.optional(v.string()),
  display_name: v.optional(v.string()),
  api_key_env: v.optional(v.string()),
  base_url: v.optional(v.string()),
  models: v.optional(v.array(GooseModelSchema)),
  requires_auth: v.optional(v.boolean()),
  // Goose writes `null` for a provider it creates without one.
  dynamic_models: v.optional(v.nullable(v.boolean())),
});

type GooseModel = v.InferOutput<typeof GooseModelSchema>;
type GooseProvider = v.InferOutput<typeof GooseProviderSchema>;

/**
 * The Goose `engine` for each models.dev `npm` package whose protocol a Goose
 * engine speaks with only a base URL and a key. Goose's third engine, `ollama`,
 * speaks Ollama's native API, which no models.dev package names.
 */
const GOOSE_ENGINE_BY_NPM: Readonly<Record<string, string>> = {
  "@ai-sdk/openai-compatible": "openai",
  "@ai-sdk/openai": "openai",
  "@ai-sdk/anthropic": "anthropic",
};

/** Goose's engine names and their documented aliases, read back as packages. */
const NPM_BY_GOOSE_ENGINE: Readonly<Record<string, string>> = {
  openai: "@ai-sdk/openai-compatible",
  openai_compatible: "@ai-sdk/openai-compatible",
  anthropic: "@ai-sdk/anthropic",
  anthropic_compatible: "@ai-sdk/anthropic",
};

// A models.dev `api` is an OpenAI-compatible base URL, so a provider without a
// package is written with Goose's OpenAI engine.
const GOOSE_DEFAULT_ENGINE = "openai";

// Goose's own `validate_provider_id`. The ID is also the file name, so this
// keeps a provider ID from naming a path outside the directory.
const GOOSE_PROVIDER_ID_PATTERN = /^[a-z0-9_][a-z0-9_-]*$/;

const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Provider IDs Goose ships: its native providers and the declarative providers
 * bundled with it. Goose registers custom providers after these, so a custom
 * provider file with one of these IDs replaces the provider Goose ships.
 *
 * @see https://github.com/aaif-goose/goose/blob/main/crates/goose/src/providers/init.rs
 * @see https://github.com/aaif-goose/goose/tree/main/crates/oi-kit-providers/src/declarative/definitions
 */
// cspell:disable -- upstream provider IDs
export const GOOSE_BUILTIN_PROVIDER_IDS: ReadonlySet<string> = new Set([
  // Native providers.
  "amp-acp",
  "anthropic",
  "avian",
  "aws_bedrock",
  "azure_foundry",
  "azure_openai",
  "chatgpt_codex",
  "claude-acp",
  "claude-code",
  "codex",
  "codex-acp",
  "copilot-acp",
  "cursor-agent",
  "custom_anthropic",
  "databricks",
  "databricks_v2",
  "gcp_vertex_ai",
  "gemini-cli",
  "gemini_oauth",
  "github_copilot",
  "gondola",
  "google",
  "huggingface",
  "kimi_code",
  "litellm",
  "local",
  "muse_code",
  "nano-gpt",
  "ollama",
  "openai",
  "openrouter",
  "pi-acp",
  "sagemaker_tgi",
  "snowflake",
  "tetrate",
  "xai",
  "xai_oauth",
  // Bundled declarative providers.
  "aigateway",
  "aihubmix",
  "aimlapi",
  "alibaba",
  "amazeeai",
  "atomic_chat",
  "celeris",
  "cerebras",
  "cortecs",
  "custom_deepseek",
  "custom_tensorix",
  "empiriolabs",
  "eurouter",
  "fireworks-ai",
  "friendli",
  "futurmix",
  "groq",
  "iflytek",
  "iflytek_astron",
  "inception",
  "ionet",
  "lemonade",
  "llama_swap",
  "llmman",
  "lmstudio",
  "lynkr",
  "meta",
  "minimax",
  "mistral",
  "moonshot",
  "nearai",
  "novita",
  "nvidia",
  "ollama_cloud",
  "omlx",
  "onysoft",
  "opencode_go",
  "opencode_zen",
  "opper",
  "orcarouter",
  "ovhcloud",
  "perplexity",
  "pleumrouter",
  "routerplex",
  "routstr",
  "sakana",
  "saladcloud",
  "saygm",
  "scaleway",
  "tanzu_ai",
  "together",
  "trustedrouter",
  "venice",
  "vercel_ai_gateway",
  "zai",
  "zai_coding_plan",
  "zhipu",
]);
// cspell:enable

// Goose's Anthropic engine requests `v1/messages` below its `base_url`, while a
// models.dev `api` for an Anthropic-compatible provider already ends in `/v1`
// (as `@ai-sdk/anthropic`'s `baseURL` does).
// @see https://github.com/aaif-goose/goose/blob/main/crates/oi-kit-providers/src/anthropic.rs
// @see https://github.com/aaif-goose/goose/blob/main/crates/oi-kit-providers/src/api_client.rs
const ANTHROPIC_VERSION_SUFFIX_PATTERN = /\/v1\/?$/;

function toGooseBaseUrl({ engine, api }: { engine: string; api: string }): string {
  return engine === "anthropic" ? api.replace(ANTHROPIC_VERSION_SUFFIX_PATTERN, "") : api;
}

function fromGooseBaseUrl({ npm, baseUrl }: { npm: string; baseUrl: string }): string {
  if (npm !== "@ai-sdk/anthropic" || ANTHROPIC_VERSION_SUFFIX_PATTERN.test(baseUrl)) {
    return baseUrl;
  }
  return `${baseUrl.replace(/\/+$/, "")}/v1`;
}

// models.dev prices are USD per million tokens; Goose's are USD per token.
const TOKENS_PER_PRICE_UNIT = 1_000_000;

/** Rounds away the binary noise a unit conversion adds (`3e-6 * 1e6`). */
const roundPrice = (value: number): number => Number(value.toPrecision(12));

const isPositiveInteger = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function toGooseCosts(cost: RulesyncModel["cost"]): Partial<GooseModel> {
  // Goose uses configured prices only when both of these are present.
  if (cost?.input === undefined || cost.output === undefined) return {};
  return {
    input_token_cost: roundPrice(cost.input / TOKENS_PER_PRICE_UNIT),
    output_token_cost: roundPrice(cost.output / TOKENS_PER_PRICE_UNIT),
    ...(cost.cache_read !== undefined && {
      cache_read_token_cost: roundPrice(cost.cache_read / TOKENS_PER_PRICE_UNIT),
    }),
    ...(cost.cache_write !== undefined && {
      cache_write_token_cost: roundPrice(cost.cache_write / TOKENS_PER_PRICE_UNIT),
    }),
  };
}

function fromGooseCosts(model: GooseModel): RulesyncModel["cost"] {
  const { input_token_cost: input, output_token_cost: output } = model;
  if (typeof input !== "number" || typeof output !== "number") return undefined;
  const { cache_read_token_cost: cacheRead, cache_write_token_cost: cacheWrite } = model;
  return {
    input: roundPrice(input * TOKENS_PER_PRICE_UNIT),
    output: roundPrice(output * TOKENS_PER_PRICE_UNIT),
    ...(typeof cacheRead === "number" && {
      cache_read: roundPrice(cacheRead * TOKENS_PER_PRICE_UNIT),
    }),
    ...(typeof cacheWrite === "number" && {
      cache_write: roundPrice(cacheWrite * TOKENS_PER_PRICE_UNIT),
    }),
  };
}

function toGooseModel(model: RulesyncModel): GooseModel {
  const input = model.modalities?.input;
  return {
    name: model.id,
    ...(isPositiveInteger(model.limit?.context) && { context_limit: model.limit.context }),
    ...(model.reasoning !== undefined && { reasoning: model.reasoning }),
    ...(input !== undefined && { supports_vision: input.includes("image") }),
    ...toGooseCosts(model.cost),
  };
}

function fromGooseModel(model: GooseModel): RulesyncModel {
  const cost = fromGooseCosts(model);
  return {
    id: model.name,
    ...(isPositiveInteger(model.context_limit) && { limit: { context: model.context_limit } }),
    ...(model.reasoning !== undefined && { reasoning: model.reasoning }),
    ...(typeof model.supports_vision === "boolean" && {
      modalities: { input: model.supports_vision ? ["text", "image"] : ["text"] },
    }),
    ...(cost !== undefined && { cost }),
  };
}

/**
 * The engine and base URL of a provider Goose can load, or why it is skipped.
 */
function checkGooseProvider({
  id,
  provider,
}: {
  id: string;
  provider: RulesyncModelProvider;
}): { engine: string; api: string } | { skip: string } {
  if (!GOOSE_PROVIDER_ID_PATTERN.test(id)) {
    return {
      skip: `Goose models: skipping provider "${id}": Goose provider IDs use only lowercase letters, digits, "_" and "-" (and do not start with "-").`,
    };
  }
  const api = provider.api === "" ? undefined : provider.api;
  if (GOOSE_BUILTIN_PROVIDER_IDS.has(id)) {
    return {
      skip:
        api === undefined
          ? `Goose models: provider "${id}" is one Goose ships, so no custom provider file is written for it; a default that names it points at Goose's own provider.`
          : `Goose models: skipping provider "${id}": Goose ships a provider with this ID, and a custom provider file would replace it. Give the provider another ID in .rulesync/models.jsonc.`,
    };
  }
  if (api === undefined) {
    return {
      skip: `Goose models: skipping provider "${id}": it has no base URL (\`api\`), which a Goose custom provider requires.`,
    };
  }
  const engine =
    provider.npm === undefined ? GOOSE_DEFAULT_ENGINE : GOOSE_ENGINE_BY_NPM[provider.npm];
  if (engine === undefined) {
    return {
      skip: `Goose models: skipping provider "${id}": its package "${provider.npm}" has no Goose engine (Goose speaks the OpenAI and Anthropic APIs for custom providers).`,
    };
  }
  return { engine, api };
}

/** A provider as Goose's declarative provider file, or `undefined` when Goose could not load it. */
export function toGooseProvider({
  id,
  provider,
  dynamicModels,
  logger,
}: {
  id: string;
  provider: RulesyncModelProvider;
  /** `dynamic_models` from the provider in the `goose` block, if it sets one. */
  dynamicModels?: boolean;
  logger?: Logger;
}): GooseProvider | undefined {
  const checked = checkGooseProvider({ id, provider });
  if ("skip" in checked) {
    logger?.warn(checked.skip);
    return undefined;
  }
  const { engine, api } = checked;
  if (engine === "anthropic" && !ANTHROPIC_VERSION_SUFFIX_PATTERN.test(api)) {
    logger?.warn(
      `Goose models: the \`api\` of Anthropic-compatible provider "${id}" does not end in "/v1", as a models.dev Anthropic base URL does; Goose requests "v1/messages" below the URL it is given.`,
    );
  }
  const models: GooseModel[] = [];
  for (const [modelKey, model] of Object.entries(provider.models ?? {})) {
    if (isPrototypePollutionKey(modelKey)) continue;
    if (model.id === "") {
      logger?.warn(
        `Goose models: skipping model "${modelKey}" of provider "${id}": its id is empty.`,
      );
      continue;
    }
    models.push(toGooseModel(model));
  }
  const apiKeyEnv = provider.env?.[0];
  return {
    name: id,
    engine,
    display_name: provider.name || id,
    // Goose reads the key from this environment variable (or its keyring);
    // without one, it sends no credential.
    api_key_env: apiKeyEnv ?? "",
    base_url: toGooseBaseUrl({ engine, api }),
    models,
    requires_auth: apiKeyEnv !== undefined,
    ...(dynamicModels !== undefined && { dynamic_models: dynamicModels }),
  };
}

/**
 * The `dynamic_models` a provider file gets when neither the `goose` block nor
 * the existing file sets one: `false` when models are declared, so Goose lists
 * the declared models instead of the endpoint's, and nothing otherwise, so
 * Goose asks the endpoint (its default).
 *
 * @see https://github.com/aaif-goose/goose/pull/14184
 */
function defaultGooseDynamicModels(modelCount: number): false | undefined {
  return modelCount > 0 ? false : undefined;
}

function fromGooseApiKeyEnv({
  id,
  provider,
  logger,
}: {
  id: string;
  provider: GooseProvider;
  logger?: Logger;
}): string[] | undefined {
  const apiKeyEnv = provider.api_key_env?.trim();
  const env = apiKeyEnv && ENV_VAR_NAME_PATTERN.test(apiKeyEnv) ? [apiKeyEnv] : undefined;
  if (apiKeyEnv && env === undefined) {
    logger?.warn(
      `Goose models: the \`api_key_env\` of provider "${id}" is not an environment variable name, so it is not imported.`,
    );
  }
  if (provider.auth !== undefined) {
    logger?.warn(
      `Goose models: provider "${id}" authenticates with \`auth.command\`, which .rulesync/models.jsonc has no slot for, so it is not imported.`,
    );
  }
  return env;
}

function fromGooseModels(models: GooseModel[] | undefined): Record<string, RulesyncModel> {
  const out: Record<string, RulesyncModel> = {};
  for (const model of models ?? []) {
    if (model.name === "" || isPrototypePollutionKey(model.name)) continue;
    out[model.name] = fromGooseModel(model);
  }
  return out;
}

function fromGooseProvider({
  id,
  provider,
  skippedProviderIds,
  logger,
}: {
  id: string;
  provider: GooseProvider;
  skippedProviderIds?: Set<string>;
  logger?: Logger;
}): RulesyncModelProvider | undefined {
  const engine = provider.engine?.trim().toLowerCase();
  const npm = engine === undefined ? undefined : NPM_BY_GOOSE_ENGINE[engine];
  if (npm === undefined) {
    logger?.warn(
      `Goose models: provider "${id}" uses the engine "${provider.engine ?? ""}", which has no models.dev package, so it is not imported.`,
    );
    return undefined;
  }
  if (provider.base_url === undefined || provider.base_url === "") {
    logger?.warn(`Goose models: provider "${id}" has no \`base_url\`, so it is not imported.`);
    return undefined;
  }
  if (
    !isImportableBaseUrl({
      label: "Goose models",
      providerId: id,
      field: "base_url",
      baseUrl: provider.base_url,
      skippedProviderIds,
      logger,
    })
  ) {
    return undefined;
  }
  const env = fromGooseApiKeyEnv({ id, provider, logger });
  const models = fromGooseModels(provider.models);
  return {
    ...(provider.display_name !== undefined &&
      provider.display_name !== id && { name: provider.display_name }),
    api: fromGooseBaseUrl({ npm, baseUrl: provider.base_url }),
    ...(env !== undefined && { env }),
    npm,
    ...(Object.keys(models).length > 0 && { models }),
  };
}

// The provider and model fields Rulesync writes; every other field of an
// existing file (such as `headers`, `timeout_seconds`, `auth` or a model's
// `request_params`) is kept.
const GOOSE_MAPPED_MODEL_FIELDS = [
  "name",
  "context_limit",
  "reasoning",
  "supports_vision",
  "input_token_cost",
  "output_token_cost",
  "cache_read_token_cost",
  "cache_write_token_cost",
] as const;

/**
 * The generated provider merged over an existing custom provider file with the
 * same ID: the fields Rulesync maps are replaced, and every other field of the
 * file and of its models is kept. An `auth` command in the file is kept as the
 * credential, because Goose refuses a provider that also sets `api_key_env`.
 * `dynamic_models` comes from the `goose` block, else from the file, else
 * from {@link defaultGooseDynamicModels}.
 */
export function mergeGooseProvider({
  relativePath,
  existingContent,
  generated,
  logger,
}: {
  relativePath: string;
  existingContent: string | null;
  generated: GooseProvider;
  logger?: Logger;
}): Record<string, unknown> {
  const existing = parseExistingGooseProvider({ relativePath, existingContent, logger });
  const merged =
    existing === undefined
      ? { ...generated }
      : mergeOverExisting({ existing, generated, relativePath, logger });
  const modelCount = generated.models?.length ?? 0;
  if (typeof merged.dynamic_models !== "boolean") {
    const fallback = defaultGooseDynamicModels(modelCount);
    if (fallback !== undefined) merged.dynamic_models = fallback;
  }
  if (merged.dynamic_models === false && modelCount === 0) {
    logger?.warn(
      `Goose models: ${relativePath} sets \`dynamic_models: false\` but declares no models; Goose 1.64.0 and earlier refuse such a provider, and later versions list the models.dev catalog for it.`,
    );
  }
  if (existing !== undefined && !isDeepStrictEqual(existing, merged)) {
    logger?.warn(
      `Goose models: updating ${relativePath} with the generated provider (fields Rulesync has no slot for are kept).`,
    );
  }
  return merged;
}

function parseExistingGooseProvider({
  relativePath,
  existingContent,
  logger,
}: {
  relativePath: string;
  existingContent: string | null;
  logger?: Logger;
}): Record<string, unknown> | undefined {
  if (existingContent === null || existingContent.trim() === "") return undefined;
  let existing: unknown;
  try {
    existing = JSON.parse(blankBom(existingContent));
  } catch {
    logger?.warn(`Goose models: replacing ${relativePath}, which is not valid JSON.`);
    return undefined;
  }
  return isRecord(existing) ? existing : undefined;
}

function mergeOverExisting({
  existing,
  generated,
  relativePath,
  logger,
}: {
  existing: Record<string, unknown>;
  generated: GooseProvider;
  relativePath: string;
  logger?: Logger;
}): Record<string, unknown> {
  const existingModels = Array.isArray(existing.models) ? existing.models.filter(isRecord) : [];
  const models = (generated.models ?? []).map((model) => {
    const previous = existingModels.find((candidate) => candidate.name === model.name);
    return previous ? { ...withoutKeys(previous, GOOSE_MAPPED_MODEL_FIELDS), ...model } : model;
  });
  const merged: Record<string, unknown> = { ...existing, ...generated, models };
  if (existing.auth !== undefined && generated.api_key_env) {
    logger?.warn(
      `Goose models: ${relativePath} authenticates with \`auth.command\`, which Goose does not allow next to \`api_key_env\`, so the file keeps its command and the \`env\` name is not written.`,
    );
    merged.api_key_env = "";
  }
  return merged;
}

const gooseConfigPaths = (): ToolModelsSettablePaths => ({
  relativeDirPath: GOOSE_GLOBAL_DIR,
  relativeFilePath: GOOSE_CONFIG_FILE_NAME,
});

function readGooseDefault(config: Record<string, unknown>): ModelsDefault | undefined {
  // Goose's own lookup order, minus the process environment.
  const provider =
    typeof config.active_provider === "string"
      ? config.active_provider
      : typeof config.GOOSE_PROVIDER === "string"
        ? config.GOOSE_PROVIDER
        : undefined;
  if (provider === undefined) return undefined;
  const providers = isRecord(config.providers) ? config.providers : {};
  const entry = Object.hasOwn(providers, provider) ? providers[provider] : undefined;
  const model =
    isRecord(entry) && typeof entry.model === "string" && entry.model !== ""
      ? entry.model
      : typeof config.GOOSE_MODEL === "string"
        ? config.GOOSE_MODEL
        : undefined;
  if (model === undefined) return undefined;
  const candidate = { provider, model };
  return v.safeParse(ModelsDefaultSchema, candidate).success ? candidate : undefined;
}

/**
 * Whether a declared default is not written. A default that names a provider
 * the file declares but Goose cannot load (skipped with a warning of its own)
 * would point Goose at nothing. A provider Goose ships is not written either:
 * a default that names one without an `api` points at Goose's own provider,
 * which is what the ID means there, but one that declares an `api` meant a
 * different endpoint, so pointing at Goose's own would send prompts (and the
 * vendor credential) elsewhere than intended.
 */
function gooseDefaultIsSkipped({
  defaultValue,
  providers,
  logger,
}: {
  defaultValue: ModelsDefault | undefined;
  providers: Record<string, RulesyncModelProvider>;
  logger?: Logger;
}): boolean {
  if (defaultValue === undefined || !Object.hasOwn(providers, defaultValue.provider)) {
    return false;
  }
  const id = defaultValue.provider;
  const provider = providers[id]!;
  const declaresApi = provider.api !== undefined && provider.api !== "";
  if (GOOSE_BUILTIN_PROVIDER_IDS.has(id)) {
    if (!declaresApi) return false;
    logger?.warn(
      `Goose models: not writing the default model: its provider "${id}" declares an \`api\` but has the ID of a provider Goose ships, so Goose would use its own provider instead. Rename the provider in .rulesync/models.jsonc.`,
    );
    return true;
  }
  if (toGooseProvider({ id, provider }) !== undefined) return false;
  logger?.warn(`Goose models: not writing the default model: its provider "${id}" is skipped.`);
  return true;
}

/**
 * One Goose custom provider file. Rulesync writes it as a whole, and never
 * deletes it: Goose Desktop keeps the providers it creates in the same
 * directory, so a file that is no longer generated may be the user's.
 */
export class GooseCustomProvider extends ToolFile {
  override isDeletable(): boolean {
    return false;
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }
}

/**
 * Models generator for **Goose**. Its main file is Goose's `config.yaml`, which
 * carries the default (`active_provider` / `providers.<id>.model`); each
 * provider is an auxiliary custom provider file.
 */
export class GooseModels extends ToolModels {
  private readonly providers: Record<string, GooseProvider>;
  private readonly defaultValue: ModelsDefault | undefined;
  private readonly logger: Logger | undefined;

  constructor(
    params: ConstructorParameters<typeof ToolModels>[0] & {
      providers?: Record<string, GooseProvider>;
      logger?: Logger;
    },
  ) {
    super(params);
    this.providers = params.providers ?? {};
    this.logger = params.logger;
    let config: Record<string, unknown> = {};
    try {
      config = parseSharedConfigFile({
        fileKey: sharedConfigFileKey(gooseConfigPaths()),
        fileContent: this.fileContent ?? "",
      });
    } catch {
      // Import of an unreadable config reads no default; a write refuses it in
      // the gateway instead.
    }
    this.defaultValue = readGooseDefault(config);
  }

  /** config.yaml carries every other Goose setting. */
  override isDeletable(): boolean {
    return false;
  }

  /** Without a default, nothing is written to config.yaml; never create it empty. */
  override shouldSkipCreationWhenPayloadEmpty(): boolean {
    return true;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolModelsSettablePaths {
    return gooseConfigPaths();
  }

  private static async readProviders({
    outputRoot,
    logger,
  }: {
    outputRoot: string;
    logger?: Logger;
  }): Promise<Record<string, GooseProvider>> {
    const dirPath = join(outputRoot, GOOSE_CUSTOM_PROVIDERS_DIR_PATH);
    const out: Record<string, GooseProvider> = {};
    if (!(await directoryExists(dirPath))) return out;
    const fileNames = await listFileNames(dirPath, { nameFilter: (n) => n.endsWith(".json") });
    for (const fileName of fileNames.toSorted()) {
      const content = await readFileContentOrNull(join(dirPath, fileName));
      if (content === null) continue;
      const relativePath = join(GOOSE_CUSTOM_PROVIDERS_DIR_PATH, fileName);
      let raw: unknown;
      try {
        raw = JSON.parse(blankBom(content));
      } catch {
        // The parser's message quotes part of the input, which may hold a key.
        logger?.warn(`Goose models: skipping ${relativePath}: it is not valid JSON.`);
        continue;
      }
      const result = v.safeParse(GooseProviderSchema, raw);
      if (!result.success) {
        logger?.warn(`Goose models: skipping ${relativePath}: ${formatError(result.error)}`);
        continue;
      }
      const parsed = result.data;
      const fileId = fileName.slice(0, -".json".length);
      // Goose registers a custom provider under its `name`, not its file name.
      const id = parsed.name || fileId;
      if (id !== fileId) {
        logger?.warn(
          `Goose models: ${relativePath} declares the provider "${id}"; it is imported under that ID, which is the one Goose uses.`,
        );
      }
      if (isPrototypePollutionKey(id) || Object.hasOwn(out, id)) continue;
      out[id] = parsed;
    }
    return out;
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolModelsFromFileParams): Promise<GooseModels> {
    const paths = this.getSettablePaths();
    const fileContent = await readFileContentOrNull(
      join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
    );
    return new GooseModels({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: fileContent ?? "",
      validate,
      global,
      providers: await this.readProviders({ outputRoot, logger }),
      logger,
    });
  }

  /**
   * config.yaml with the default applied when the source declares one: Goose
   * saves its own pick there too, so a file without a `default` leaves it alone.
   */
  static async fromRulesyncModels({
    outputRoot = process.cwd(),
    rulesyncModels,
    validate = true,
    global = false,
    logger,
  }: ToolModelsFromRulesyncModelsParams): Promise<GooseModels> {
    const paths = this.getSettablePaths();
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const { providers, default: defaultValue } = forTargetModelConfig({
      config: rulesyncModels.getJson(),
      toolTarget: "goose",
    });
    let fileContent = existingContent;
    const defaultIsSkipped = gooseDefaultIsSkipped({ defaultValue, providers, logger });
    if (defaultValue && !defaultIsSkipped) {
      const fileKey = sharedConfigFileKey(paths);
      const config = parseSharedConfigFile({ fileKey, fileContent: existingContent, filePath });
      const existingProviders = isRecord(config.providers) ? config.providers : {};
      const existingEntry = Object.hasOwn(existingProviders, defaultValue.provider)
        ? existingProviders[defaultValue.provider]
        : undefined;
      // Goose's `set_active_provider`: the provider entry is enabled and
      // configured, and its `model` is the active model. Other providers'
      // entries, and other fields of this one, are kept.
      fileContent = applySharedConfigPatch({
        fileKey,
        feature: "models",
        existingContent,
        patch: {
          active_provider: defaultValue.provider,
          providers: {
            ...existingProviders,
            [defaultValue.provider]: {
              ...(isRecord(existingEntry) ? existingEntry : {}),
              enabled: true,
              model: resolveDefaultModelId({ defaultValue, providers }),
              configured: true,
            },
          },
        },
        filePath,
        logger,
      });
    }
    return new GooseModels({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
      logger,
    });
  }

  /** One custom provider file per provider Goose can load. */
  static override async getAuxiliaryFiles({
    outputRoot = process.cwd(),
    global = false,
    rulesyncModels,
    logger,
  }: {
    outputRoot?: string;
    global?: boolean;
    rulesyncModels: RulesyncModels;
    logger?: Logger;
  }): Promise<ToolFile[]> {
    const config = rulesyncModels.getJson();
    const { providers } = forTargetModelConfig({ config, toolTarget: "goose" });
    const gooseProviders = config.goose?.providers ?? {};
    const files: ToolFile[] = [];
    for (const [id, provider] of Object.entries(providers)) {
      if (isPrototypePollutionKey(id)) continue;
      const gooseProvider = Object.hasOwn(gooseProviders, id) ? gooseProviders[id] : undefined;
      if (gooseProvider === undefined && Object.hasOwn(provider, "dynamic_models")) {
        logger?.warn(
          `Goose models: provider "${id}" sets \`dynamic_models\` outside the \`goose\` block, where it is ignored; set it on \`goose.providers.${id}\` in .rulesync/models.jsonc.`,
        );
      }
      const entry = toGooseProvider({
        id,
        provider,
        dynamicModels: gooseProvider?.dynamic_models,
        logger,
      });
      if (!entry) continue;
      const relativeFilePath = `${id}.json`;
      const existingContent = await readFileContentOrNull(
        join(outputRoot, GOOSE_CUSTOM_PROVIDERS_DIR_PATH, relativeFilePath),
      );
      const merged = mergeGooseProvider({
        relativePath: join(GOOSE_CUSTOM_PROVIDERS_DIR_PATH, relativeFilePath),
        existingContent,
        generated: entry,
        logger,
      });
      files.push(
        new GooseCustomProvider({
          outputRoot,
          relativeDirPath: GOOSE_CUSTOM_PROVIDERS_DIR_PATH,
          relativeFilePath,
          fileContent: JSON.stringify(merged, null, 2),
          global,
        }),
      );
    }
    return files;
  }

  hasModelsContent(): boolean {
    return Object.keys(this.providers).length > 0 || this.defaultValue !== undefined;
  }

  toRulesyncModels(): RulesyncModels {
    const providers: Record<string, RulesyncModelProvider> = {};
    // A `dynamic_models` that generate would not write by itself is kept in
    // the `goose` block, so the shared provider stays free of Goose-only keys.
    const gooseProviders: Record<string, GooseModelProvider> = {};
    const skippedProviderIds = new Set<string>();
    for (const [id, provider] of Object.entries(this.providers)) {
      const entry = fromGooseProvider({ id, provider, skippedProviderIds, logger: this.logger });
      if (!entry) continue;
      providers[id] = entry;
      // Goose Desktop writes `null` on the providers it creates, which Goose
      // reads as `true`: generate would write `false` over it otherwise.
      const dynamicModels =
        provider.dynamic_models === null && Object.keys(entry.models ?? {}).length > 0
          ? true
          : provider.dynamic_models;
      if (
        typeof dynamicModels === "boolean" &&
        dynamicModels !== defaultGooseDynamicModels(Object.keys(entry.models ?? {}).length)
      ) {
        gooseProviders[id] = { ...entry, dynamic_models: dynamicModels };
      }
    }
    const defaultValue = defaultUnlessSkipped({
      label: "Goose models",
      defaultValue: this.defaultValue,
      skippedProviderIds,
      logger: this.logger,
    });
    const json: RulesyncModelsFile = {
      providers,
      ...(defaultValue !== undefined && { default: defaultValue }),
      ...(Object.keys(gooseProviders).length > 0 && { goose: { providers: gooseProviders } }),
    };
    return this.toRulesyncModelsDefault({ json });
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolModelsForDeletionParams): GooseModels {
    return new GooseModels({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      global,
    });
  }
}
