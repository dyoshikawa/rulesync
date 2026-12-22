// Qwen Code mapping for the `models` feature: the models.dev-shaped source is
// written into the `modelProviders` catalog of Qwen Code's `settings.json`
// (`.qwen/settings.json` in a project, `~/.qwen/settings.json` for the user),
// with a `providerProtocol` mapping for each provider ID that is not itself
// the protocol it speaks, and the default into `model.name` plus
// `security.auth.selectedType`. A credential is only ever the name of an
// environment variable (`envKey`), never a literal key.
//
// @see https://github.com/QwenLM/qwen-code/blob/main/docs/users/configuration/model-providers.md
// @see https://github.com/QwenLM/qwen-code/blob/main/docs/users/configuration/auth.md
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { QWENCODE_DIR, QWENCODE_SETTINGS_FILE_NAME } from "../../constants/qwencode-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { parseJsonc } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isPlainObject } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
import { isImportableBaseUrl } from "./import-url-guard.js";
import {
  forTargetModelConfig,
  type ModelsDefault,
  ModelsDefaultSchema,
  MODELS_DEV_MODALITIES,
  type RulesyncModel,
  type RulesyncModelProvider,
  type RulesyncModels,
  resolveDefaultModelId,
} from "./rulesync-models.js";
import {
  ToolModels,
  type ToolModelsForDeletionParams,
  type ToolModelsFromFileParams,
  type ToolModelsFromRulesyncModelsParams,
  type ToolModelsSettablePaths,
} from "./tool-models.js";

// Loose so every key Qwen Code adds to a model entry (`description`,
// `capabilities`, `generationConfig.samplingParams`, ...) survives.
const QwenModelSchema = v.looseObject({
  id: v.optional(v.unknown()),
  name: v.optional(v.unknown()),
  envKey: v.optional(v.unknown()),
  baseUrl: v.optional(v.unknown()),
  wireApi: v.optional(v.unknown()),
  generationConfig: v.optional(v.unknown()),
});

const QwenSettingsSchema = v.looseObject({
  modelProviders: v.optional(v.unknown()),
  providerProtocol: v.optional(v.unknown()),
  model: v.optional(v.unknown()),
  security: v.optional(v.unknown()),
});

type QwenModel = v.InferOutput<typeof QwenModelSchema>;
type QwenSettings = v.InferOutput<typeof QwenSettingsSchema>;

/** The protocols (auth types) a `modelProviders` key or `providerProtocol` value names. */
const QWEN_PROTOCOLS = ["openai", "openai-responses", "anthropic", "gemini", "vertex-ai"] as const;
type QwenProtocol = (typeof QWEN_PROTOCOLS)[number];
const isQwenProtocol = (value: unknown): value is QwenProtocol =>
  typeof value === "string" && (QWEN_PROTOCOLS as readonly string[]).includes(value);

/**
 * Qwen Code's own sign-in auth types: the legacy free Qwen OAuth models are
 * hard-coded and "cannot be overridden", and Qwen Account with Subscription
 * serves the models of the subscription with no `modelProviders` entry, so a
 * provider with either ID is never written. Either may still name a default.
 */
const QWEN_ACCOUNT_AUTH_TYPES = ["qwen-oauth", "qwen-subscription"] as const;
const isQwenAccountAuthType = (value: string): boolean =>
  (QWEN_ACCOUNT_AUTH_TYPES as readonly string[]).includes(value);

/**
 * The Qwen Code protocol (and, for OpenAI's own API, the Responses wire) for
 * each models.dev `npm` package whose protocol Qwen Code speaks with only a
 * base URL and a key. A provider without `npm` speaks the OpenAI-compatible
 * protocol, because `api` is an OpenAI-compatible base URL.
 */
const QWEN_PROTOCOL_BY_NPM: Readonly<
  Record<string, { protocol: Exclude<QwenProtocol, "openai-responses">; wireApi?: "responses" }>
> = {
  "@ai-sdk/openai-compatible": { protocol: "openai" },
  "@ai-sdk/openai": { protocol: "openai", wireApi: "responses" },
  "@ai-sdk/anthropic": { protocol: "anthropic" },
  "@ai-sdk/google": { protocol: "gemini" },
  "@ai-sdk/google-vertex": { protocol: "vertex-ai" },
};

const NPM_BY_QWEN_PROTOCOL: Readonly<Record<QwenProtocol, string>> = {
  openai: "@ai-sdk/openai-compatible",
  "openai-responses": "@ai-sdk/openai",
  anthropic: "@ai-sdk/anthropic",
  gemini: "@ai-sdk/google",
  "vertex-ai": "@ai-sdk/google-vertex",
};

/** Qwen Code's `generationConfig.modalities` keys (text is always supported). */
const QWEN_INPUT_MODALITIES = ["image", "pdf", "audio", "video"] as const;

const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

type QwenProviderRoute = { protocol: Exclude<QwenProtocol, "openai-responses">; wireApi?: string };

/**
 * How one provider is written under its `modelProviders` ID: the
 * `providerProtocol` mapping it needs (none when the ID already routes to the
 * protocol), the `wireApi` its models must state, and the auth type that
 * selects it as the default.
 */
type QwenBucketRoute = {
  protocol: QwenProviderRoute["protocol"];
  mapping: string | undefined;
  wireApi: string | undefined;
  /** The only `wireApi` an existing model may keep, when the ID implies one. */
  impliedWireApi?: string;
  selectedType: string;
};

function toQwenBucketRoute({
  id,
  route,
}: {
  id: string;
  route: QwenProviderRoute;
}): QwenBucketRoute {
  // The legacy `openai-responses` bucket (Qwen Code v0.23.3) already routes to
  // the Responses API, so it needs neither a mapping nor a per-model `wireApi`.
  if (id === "openai-responses" && route.protocol === "openai" && route.wireApi === "responses") {
    return {
      protocol: route.protocol,
      mapping: undefined,
      wireApi: undefined,
      impliedWireApi: "responses",
      selectedType: "openai-responses",
    };
  }
  return {
    protocol: route.protocol,
    mapping: id === route.protocol ? undefined : route.protocol,
    wireApi: route.wireApi,
    selectedType: route.protocol,
  };
}

/**
 * The `wireApi` a generated model states. `@ai-sdk/openai` decides it
 * (`responses`); otherwise an OpenAI-compatible model keeps the one it already
 * has, because `.rulesync/models.jsonc` has no per-model slot for it, unless
 * it contradicts the API a legacy `openai-responses` ID implies. A
 * non-OpenAI protocol rejects `wireApi`, so it is removed there. Changing or
 * removing an existing value is reported.
 */
function toQwenWireApi({
  providerId,
  modelId,
  route,
  existing,
  logger,
}: {
  providerId: string;
  modelId: string;
  route: QwenBucketRoute;
  existing: unknown;
  logger?: Logger;
}): unknown {
  const keepsExisting =
    route.protocol === "openai" &&
    (route.impliedWireApi === undefined || existing === route.impliedWireApi);
  const wireApi = route.wireApi ?? (keepsExisting ? existing : undefined);
  if (existing !== undefined && existing !== wireApi) {
    logger?.warn(
      `Qwen Code models: ${wireApi === undefined ? "removing" : "replacing"} the \`wireApi\` ${JSON.stringify(existing)} of model "${modelId}" of provider "${providerId}"${wireApi === undefined ? "" : ` with ${JSON.stringify(wireApi)}`}, which changes the API the model is called with.`,
    );
  }
  return wireApi;
}

function toQwenRoute({
  providerId,
  npm,
  logger,
}: {
  providerId: string;
  npm: string | undefined;
  logger?: Logger;
}): QwenProviderRoute | undefined {
  if (npm === undefined) return { protocol: "openai" };
  const route = Object.hasOwn(QWEN_PROTOCOL_BY_NPM, npm) ? QWEN_PROTOCOL_BY_NPM[npm] : undefined;
  if (route === undefined) {
    logger?.warn(
      `Qwen Code models: skipping provider "${providerId}": its package "${npm}" has no Qwen Code protocol.`,
    );
  }
  return route;
}

function toQwenModalities(input: RulesyncModel["modalities"]): Record<string, boolean> | undefined {
  const modalities = input?.input;
  if (modalities === undefined) return undefined;
  const out: Record<string, boolean> = {};
  for (const modality of QWEN_INPUT_MODALITIES) {
    if (modalities.includes(modality)) out[modality] = true;
  }
  return out;
}

/**
 * One generated `ModelConfig`. An existing entry with the same `id` keeps
 * every field Rulesync does not map (`description`, `capabilities`, the rest
 * of `generationConfig`, ...); the mapped fields always follow the source.
 */
function toQwenModel({
  providerId,
  model,
  provider,
  route,
  existing,
  logger,
}: {
  providerId: string;
  model: RulesyncModel;
  provider: RulesyncModelProvider;
  route: QwenBucketRoute;
  existing: Record<string, unknown> | undefined;
  logger?: Logger;
}): Record<string, unknown> {
  const {
    name: _name,
    envKey: _envKey,
    baseUrl: _baseUrl,
    wireApi: existingWireApi,
    ...kept
  } = existing ?? {};
  const wireApi = toQwenWireApi({
    providerId,
    modelId: model.id,
    route,
    existing: existingWireApi,
    logger,
  });
  const generationConfig: Record<string, unknown> = isPlainObject(kept.generationConfig)
    ? { ...kept.generationConfig }
    : {};
  delete kept.generationConfig;
  delete generationConfig.contextWindowSize;
  delete generationConfig.modalities;
  if (isPositiveInteger(model.limit?.context)) {
    generationConfig.contextWindowSize = model.limit.context;
  }
  const modalities = toQwenModalities(model.modalities);
  if (modalities !== undefined) generationConfig.modalities = modalities;

  const name = nonEmptyString(model.name);
  const envKey = provider.env?.[0];
  const baseUrl = nonEmptyString(provider.api);
  return {
    ...kept,
    id: model.id,
    ...(wireApi !== undefined && { wireApi }),
    ...(name !== undefined && { name }),
    ...(envKey !== undefined && { envKey }),
    ...(baseUrl !== undefined && { baseUrl }),
    ...(Object.keys(generationConfig).length > 0 && { generationConfig }),
  };
}

function existingModelsById(bucket: unknown): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(bucket)) return out;
  for (const entry of bucket) {
    if (!isPlainObject(entry) || typeof entry.id !== "string") continue;
    if (!out.has(entry.id)) out.set(entry.id, entry);
  }
  return out;
}

/**
 * The model list of one provider, or `undefined` (with a warning) when it has
 * no model to write. Warns when it replaces a different existing list.
 */
function toQwenBucket({
  id,
  provider,
  route,
  existingBucket,
  logger,
}: {
  id: string;
  provider: RulesyncModelProvider;
  route: QwenBucketRoute;
  existingBucket: unknown;
  logger?: Logger;
}): Record<string, unknown>[] | undefined {
  const existingById = existingModelsById(existingBucket);
  const models: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const [modelKey, model] of Object.entries(provider.models ?? {})) {
    if (isPrototypePollutionKey(modelKey)) continue;
    if (model.id === "") {
      logger?.warn(
        `Qwen Code models: skipping model "${modelKey}" of provider "${id}": its id is empty.`,
      );
      continue;
    }
    // Qwen Code identifies a model by protocol, `id` and `baseUrl`, and
    // skips a later duplicate, so one entry per `id` is written.
    if (seen.has(model.id)) {
      logger?.warn(
        `Qwen Code models: skipping model "${modelKey}" of provider "${id}": another model of the provider already has the id "${model.id}".`,
      );
      continue;
    }
    seen.add(model.id);
    models.push(
      toQwenModel({
        providerId: id,
        model,
        provider,
        route,
        existing: existingById.get(model.id),
        logger,
      }),
    );
  }
  if (models.length === 0) {
    logger?.warn(
      `Qwen Code models: skipping provider "${id}": it declares no models, and a Qwen Code provider is its list of models.`,
    );
    return undefined;
  }
  if (existingBucket !== undefined && !isDeepStrictEqual(existingBucket, models)) {
    const removed = [...existingById.keys()].filter((modelId) => !seen.has(modelId));
    logger?.warn(
      `Qwen Code models: replacing the models of provider "${id}" with the generated entries${removed.length > 0 ? ` (removing ${removed.join(", ")})` : ""}; fields Rulesync does not map are kept.`,
    );
  }
  return models;
}

type GeneratedQwenProviders = {
  modelProviders: Record<string, unknown>;
  providerProtocol: Record<string, unknown> | undefined;
  /** Provider IDs written, with how each is routed. */
  written: Map<string, QwenBucketRoute>;
};

/**
 * The `modelProviders` and `providerProtocol` maps after the source's
 * providers are written into them. Buckets and mappings for provider IDs the
 * source does not declare are kept, so providers added with `/auth` survive.
 */
export function toQwenModelProviders({
  providers,
  existing,
  logger,
}: {
  providers: Record<string, RulesyncModelProvider>;
  existing: QwenSettings;
  logger?: Logger;
}): GeneratedQwenProviders {
  const modelProviders: Record<string, unknown> = isPlainObject(existing.modelProviders)
    ? { ...existing.modelProviders }
    : {};
  const existingProtocol = isPlainObject(existing.providerProtocol)
    ? existing.providerProtocol
    : undefined;
  const providerProtocol: Record<string, unknown> = { ...existingProtocol };
  const written = new Map<string, QwenBucketRoute>();

  for (const [id, provider] of Object.entries(providers)) {
    if (isPrototypePollutionKey(id)) continue;
    if (isQwenAccountAuthType(id)) {
      logger?.warn(
        `Qwen Code models: skipping provider "${id}": it is Qwen Code's own sign-in, whose models are built in.`,
      );
      continue;
    }
    const providerRoute = toQwenRoute({ providerId: id, npm: provider.npm, logger });
    if (providerRoute === undefined) continue;
    const route = toQwenBucketRoute({ id, route: providerRoute });

    const models = toQwenBucket({
      id,
      provider,
      route,
      existingBucket: modelProviders[id],
      logger,
    });
    if (models === undefined) continue;
    modelProviders[id] = models;
    // An explicit mapping wins over a built-in provider ID, so one that names
    // another protocol is removed when the ID routes by itself.
    if (route.mapping === undefined) {
      delete providerProtocol[id];
    } else {
      providerProtocol[id] = route.mapping;
    }
    written.set(id, route);
  }

  return {
    modelProviders,
    providerProtocol:
      existingProtocol === undefined && Object.keys(providerProtocol).length === 0
        ? undefined
        : providerProtocol,
    written,
  };
}

/**
 * The `model` and `security` blocks with the default selected the way Qwen
 * Code's `/model` picker does: `model.name` (with `model.baseUrl` naming the
 * provider's endpoint, since several providers may serve the same model ID)
 * and `security.auth.selectedType`. Every other key of both blocks is kept.
 */
function toQwenDefaultPatch({
  defaultValue,
  providers,
  written,
  existing,
  logger,
}: {
  defaultValue: ModelsDefault;
  providers: Record<string, RulesyncModelProvider>;
  written: Map<string, QwenBucketRoute>;
  existing: QwenSettings;
  logger?: Logger;
}): Record<string, unknown> | undefined {
  const declared = Object.hasOwn(providers, defaultValue.provider);
  let selectedType: string;
  let baseUrl: string | undefined;
  // Qwen Code's own sign-ins are never written as providers, but still name a
  // default even when the source declares one of them.
  if (isQwenAccountAuthType(defaultValue.provider)) {
    selectedType = defaultValue.provider;
  } else if (declared) {
    const route = written.get(defaultValue.provider);
    if (route === undefined) {
      logger?.warn(
        `Qwen Code models: the default model is not written, because its provider "${defaultValue.provider}" is skipped.`,
      );
      return undefined;
    }
    selectedType = route.selectedType;
    baseUrl = nonEmptyString(providers[defaultValue.provider]?.api);
  } else if (isQwenProtocol(defaultValue.provider)) {
    selectedType = defaultValue.provider;
  } else {
    logger?.warn(
      `Qwen Code models: the default model is not written, because its provider "${defaultValue.provider}" is neither declared in .rulesync/models.jsonc nor a Qwen Code auth type (${[...QWEN_PROTOCOLS, ...QWEN_ACCOUNT_AUTH_TYPES].join(", ")}).`,
    );
    return undefined;
  }

  const model: Record<string, unknown> = isPlainObject(existing.model) ? { ...existing.model } : {};
  model.name = resolveDefaultModelId({ defaultValue, providers });
  // A stale `model.baseUrl` left by the model picker would point the name at
  // another provider's endpoint.
  if (baseUrl === undefined) {
    delete model.baseUrl;
  } else {
    model.baseUrl = baseUrl;
  }
  const security: Record<string, unknown> = isPlainObject(existing.security)
    ? { ...existing.security }
    : {};
  const auth: Record<string, unknown> = isPlainObject(security.auth) ? { ...security.auth } : {};
  auth.selectedType = selectedType;
  security.auth = auth;
  if (typeof auth.enforcedType === "string" && auth.enforcedType !== selectedType) {
    logger?.warn(
      `Qwen Code models: \`security.auth.enforcedType\` is "${auth.enforcedType}", which differs from the default's auth type "${selectedType}", so Qwen Code will ask to re-authenticate.`,
    );
  }
  return { model, security };
}

function readQwenSettings(content: string): QwenSettings {
  const parsed = v.safeParse(QwenSettingsSchema, parseJsonc(content || "{}"));
  return parsed.success ? parsed.data : {};
}

function fromQwenModalities(value: unknown): RulesyncModel["modalities"] {
  if (!isPlainObject(value)) return undefined;
  const input: (typeof MODELS_DEV_MODALITIES)[number][] = ["text"];
  for (const modality of QWEN_INPUT_MODALITIES) {
    if (value[modality] === true) input.push(modality);
  }
  return { input };
}

function fromQwenModel(model: QwenModel & { id: string }): RulesyncModel {
  const generationConfig = isPlainObject(model.generationConfig)
    ? model.generationConfig
    : undefined;
  const context = generationConfig?.contextWindowSize;
  const modalities = fromQwenModalities(generationConfig?.modalities);
  return {
    id: model.id,
    ...(typeof model.name === "string" && { name: model.name }),
    ...(isPositiveInteger(context) && { limit: { context } }),
    ...(modalities !== undefined && { modalities }),
  };
}

function resolveImportProtocol({
  id,
  providerProtocol,
}: {
  id: string;
  providerProtocol: Record<string, unknown>;
}): QwenProtocol | undefined {
  const explicit = Object.hasOwn(providerProtocol, id) ? providerProtocol[id] : undefined;
  const protocol = explicit ?? id;
  return isQwenProtocol(protocol) ? protocol : undefined;
}

/**
 * The models.dev package for an imported provider's protocol: an `openai`
 * provider whose models all use the Responses API is `@ai-sdk/openai`.
 */
function fromQwenProtocol({
  id,
  entries,
  protocol,
  logger,
}: {
  id: string;
  entries: QwenModel[];
  protocol: QwenProtocol;
  logger?: Logger;
}): string {
  // A Rulesync provider has one `npm` package, so a provider whose models call
  // both OpenAI APIs cannot be represented; regenerating keeps each existing
  // model's own `wireApi`.
  const isResponses = (entry: QwenModel) =>
    entry.wireApi === "responses" ||
    (protocol === "openai-responses" && entry.wireApi === undefined);
  const responsesCount = entries.filter(isResponses).length;
  if (protocol.startsWith("openai") && responsesCount > 0 && responsesCount < entries.length) {
    logger?.warn(
      `Qwen Code models: provider "${id}" mixes models on the Chat Completions and Responses APIs (\`wireApi\`), which .rulesync/models.jsonc cannot express; it is imported as ${protocol === "openai" ? "@ai-sdk/openai-compatible" : "@ai-sdk/openai"}, and generate keeps each existing model's \`wireApi\`.`,
    );
  }
  return protocol === "openai" && responsesCount === entries.length
    ? NPM_BY_QWEN_PROTOCOL["openai-responses"]
    : NPM_BY_QWEN_PROTOCOL[protocol];
}

function fromQwenProvider({
  id,
  bucket,
  protocol,
  logger,
}: {
  id: string;
  bucket: unknown[];
  protocol: QwenProtocol;
  logger?: Logger;
}): RulesyncModelProvider | undefined {
  const entries = bucket.filter(
    (entry): entry is QwenModel & { id: string } =>
      isPlainObject(entry) &&
      typeof entry.id === "string" &&
      entry.id !== "" &&
      !isPrototypePollutionKey(entry.id),
  );
  if (entries.length === 0) return undefined;

  // A Rulesync provider has one endpoint and one key, so the first model's
  // are used for all of them.
  const first = entries[0];
  const api = nonEmptyString(first?.baseUrl);
  const envKey = nonEmptyString(first?.envKey);
  const disagreeing = entries.filter(
    (entry) => nonEmptyString(entry.baseUrl) !== api || nonEmptyString(entry.envKey) !== envKey,
  );
  if (disagreeing.length > 0) {
    logger?.warn(
      `Qwen Code models: models of provider "${id}" use different \`baseUrl\` or \`envKey\` values; the first model's are imported for the whole provider.`,
    );
  }
  if (
    api !== undefined &&
    !isImportableBaseUrl({
      label: "Qwen Code models",
      providerId: id,
      field: "baseUrl",
      baseUrl: api,
      logger,
    })
  ) {
    return undefined;
  }
  if (envKey !== undefined && !ENV_VAR_NAME_PATTERN.test(envKey)) {
    logger?.warn(
      `Qwen Code models: the \`envKey\` of provider "${id}" is not an environment variable name, so it is not imported.`,
    );
  }

  const npm = fromQwenProtocol({ id, entries, protocol, logger });

  const models: Record<string, RulesyncModel> = {};
  for (const entry of entries) {
    if (Object.hasOwn(models, entry.id)) continue;
    models[entry.id] = fromQwenModel(entry);
  }
  return {
    ...(api !== undefined && { api }),
    ...(envKey !== undefined && ENV_VAR_NAME_PATTERN.test(envKey) && { env: [envKey] }),
    npm,
    models,
  };
}

function fromQwenModelProviders({
  settings,
  logger,
}: {
  settings: QwenSettings;
  logger?: Logger;
}): Record<string, RulesyncModelProvider> {
  const out: Record<string, RulesyncModelProvider> = {};
  if (!isPlainObject(settings.modelProviders)) return out;
  const providerProtocol = isPlainObject(settings.providerProtocol)
    ? settings.providerProtocol
    : {};
  for (const [id, bucket] of Object.entries(settings.modelProviders)) {
    // Tool files are untrusted input: `out[id] = ...` on `__proto__` would
    // set the prototype instead of an entry.
    if (isPrototypePollutionKey(id) || !Array.isArray(bucket)) continue;
    const protocol = resolveImportProtocol({ id, providerProtocol });
    if (protocol === undefined) {
      logger?.warn(
        `Qwen Code models: provider "${id}" has no protocol Rulesync maps to a models.dev package, so it is not imported.`,
      );
      continue;
    }
    const provider = fromQwenProvider({ id, bucket, protocol, logger });
    if (provider) out[id] = provider;
  }
  return out;
}

/**
 * The default as the imported provider that serves `model.name` (at
 * `model.baseUrl` when set) over the protocol `security.auth.selectedType`
 * names. A default that names no imported provider is not imported.
 */
function fromQwenDefault({
  settings,
  providers,
}: {
  settings: QwenSettings;
  providers: Record<string, RulesyncModelProvider>;
}): ModelsDefault | undefined {
  const model = isPlainObject(settings.model) ? settings.model : undefined;
  const name = nonEmptyString(model?.name);
  if (name === undefined) return undefined;
  const baseUrl = nonEmptyString(model?.baseUrl);
  const auth = isPlainObject(settings.security) ? settings.security.auth : undefined;
  const selectedType = isPlainObject(auth) ? auth.selectedType : undefined;
  const providerProtocol = isPlainObject(settings.providerProtocol)
    ? settings.providerProtocol
    : {};
  const sameFamily = (protocol: QwenProtocol | undefined) =>
    typeof selectedType !== "string" ||
    protocol === selectedType ||
    (protocol?.startsWith("openai") === true && selectedType.startsWith("openai"));

  for (const [id, provider] of Object.entries(providers)) {
    if (!sameFamily(resolveImportProtocol({ id, providerProtocol }))) continue;
    if (baseUrl !== undefined && provider.api !== baseUrl) continue;
    if (!Object.hasOwn(provider.models ?? {}, name)) continue;
    const candidate = { provider: id, model: name };
    if (v.safeParse(ModelsDefaultSchema, candidate).success) return candidate;
  }
  return undefined;
}

/**
 * Models generator for **Qwen Code**. It writes the `modelProviders` catalog
 * (plus `providerProtocol`) of `.qwen/settings.json` or `~/.qwen/settings.json`
 * and, when the source declares a default, `model.name` and
 * `security.auth.selectedType`. The file carries every other Qwen Code
 * setting, so it is never deleted.
 */
export class QwencodeModels extends ToolModels {
  private readonly settings: QwenSettings;
  private readonly logger: Logger | undefined;

  constructor(
    params: ConstructorParameters<typeof ToolModels>[0] & {
      logger?: Logger;
    },
  ) {
    super(params);
    if (params.validate) {
      const result = this.validate();
      if (!result.success) throw result.error;
    }
    this.settings = readQwenSettings(this.fileContent);
    this.logger = params.logger;
  }

  override isDeletable(): boolean {
    return false;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolModelsSettablePaths {
    return { relativeDirPath: QWENCODE_DIR, relativeFilePath: QWENCODE_SETTINGS_FILE_NAME };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolModelsFromFileParams): Promise<QwencodeModels> {
    const paths = this.getSettablePaths({ global });
    const fileContent = await readFileContentOrNull(
      join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
    );
    return new QwencodeModels({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: fileContent ?? "{}",
      validate,
      global,
      logger,
    });
  }

  static async fromRulesyncModels({
    outputRoot = process.cwd(),
    rulesyncModels,
    validate = true,
    global = false,
    logger,
  }: ToolModelsFromRulesyncModelsParams): Promise<QwencodeModels> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const existing = readQwenSettings(existingContent);
    const { providers, default: defaultValue } = forTargetModelConfig({
      config: rulesyncModels.getJson(),
      toolTarget: "qwencode",
    });
    const { modelProviders, providerProtocol, written } = toQwenModelProviders({
      providers,
      existing,
      logger,
    });
    const defaultPatch =
      defaultValue === undefined
        ? undefined
        : toQwenDefaultPatch({ defaultValue, providers, written, existing, logger });
    return new QwencodeModels({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "models",
        existingContent,
        patch: {
          ...(Object.keys(modelProviders).length > 0 && { modelProviders }),
          ...(providerProtocol !== undefined && { providerProtocol }),
          ...defaultPatch,
        },
        filePath,
        logger,
      }),
      validate,
      global,
      logger,
    });
  }

  hasModelsContent(): boolean {
    return (
      isPlainObject(this.settings.modelProviders) &&
      Object.keys(this.settings.modelProviders).length > 0
    );
  }

  toRulesyncModels(): RulesyncModels {
    const providers = fromQwenModelProviders({ settings: this.settings, logger: this.logger });
    const defaultValue = fromQwenDefault({ settings: this.settings, providers });
    return this.toRulesyncModelsDefault({
      json: {
        providers,
        ...(defaultValue !== undefined && { default: defaultValue }),
      },
    });
  }

  validate(): ValidationResult {
    const parsed = parseJsonc(this.fileContent || "{}");
    if (!isPlainObject(parsed)) {
      return {
        success: false,
        error: new Error(`${this.getRelativePathFromCwd()} is not a JSON object.`),
      };
    }
    return { success: true, error: null };
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolModelsForDeletionParams): QwencodeModels {
    return new QwencodeModels({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
