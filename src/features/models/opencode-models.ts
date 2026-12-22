// OpenCode mapping for the `models` feature: the models.dev-shaped source is
// written into OpenCode's provider config. OpenCode 2.x (`opencode`) gets the
// native V2 `providers` map; OpenCode 1.x (`opencodev1`) gets the V1 `provider`
// map. A credential is only ever an environment variable reference, never a
// literal key.
import { join } from "node:path";

import { OPENCODE_LAYOUT, type OpencodeLayout } from "../../constants/opencode-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { parseJsonc } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isPlainObject } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import {
  lowerOpencodeV2ModelSelection,
  readOpencodeDotDirConfigLayers,
  warnOpencodeDotDirOverrides,
} from "../opencode-config.js";
import {
  applySharedConfigPatch,
  parseSharedConfigFile,
  sharedConfigFileKey,
  undefinedWhenEmpty,
} from "../shared/shared-config-gateway.js";
import {
  defaultUnlessSkipped,
  isImportableBaseUrl,
  type ToolEnvReference,
  urlRestImportRefusal,
} from "./import-url-guard.js";
import {
  forTargetModelConfig,
  type ModelsDefault,
  type ModelsOverrideToolTarget,
  type OpencodeDiscovery,
  type OpencodeModelProvider,
  type RulesyncModel,
  type RulesyncModelProvider,
  type RulesyncModels,
  type RulesyncModelsFile,
  MODELS_DEV_MODALITIES,
  MODELS_DEV_RELEASE_DATE_PATTERN,
  ModelsDefaultSchema,
  OpencodeDiscoverySchema,
} from "./rulesync-models.js";
import {
  ToolModels,
  type ToolModelsForDeletionParams,
  type ToolModelsFromFileParams,
  type ToolModelsFromRulesyncModelsParams,
  type ToolModelsSettablePaths,
} from "./tool-models.js";

const LimitSchema = v.looseObject({
  context: v.optional(v.number()),
  input: v.optional(v.number()),
  output: v.optional(v.number()),
});

const ModalitiesSchema = v.looseObject({
  input: v.optional(v.array(v.string())),
  output: v.optional(v.array(v.string())),
});

// models.dev cost fields (USD per million tokens), used as is by OpenCode V1.
const CostSchema = v.looseObject({
  input: v.optional(v.number()),
  output: v.optional(v.number()),
  cache_read: v.optional(v.number()),
  cache_write: v.optional(v.number()),
});

// OpenCode V2 cost: cache pricing moves under `cache.read` / `cache.write`.
const OpencodeV2CostSchema = v.looseObject({
  input: v.optional(v.number()),
  output: v.optional(v.number()),
  cache: v.optional(
    v.looseObject({
      read: v.optional(v.number()),
      write: v.optional(v.number()),
    }),
  ),
});

// OpenCode V1 (`provider.<id>`): `npm`, `options.baseURL`, `options.apiKey`
// (`{env:VAR}`), and models.dev-style model entries.
// @see https://opencode.ai/v1/docs/providers/
const OpencodeV1ModelSchema = v.looseObject({
  id: v.optional(v.string()),
  name: v.optional(v.string()),
  family: v.optional(v.string()),
  limit: v.optional(LimitSchema),
  tool_call: v.optional(v.boolean()),
  reasoning: v.optional(v.boolean()),
  attachment: v.optional(v.boolean()),
  temperature: v.optional(v.boolean()),
  release_date: v.optional(v.string()),
  modalities: v.optional(ModalitiesSchema),
  cost: v.optional(CostSchema),
});

const OpencodeV1ProviderSchema = v.looseObject({
  api: v.optional(v.string()),
  npm: v.optional(v.string()),
  name: v.optional(v.string()),
  env: v.optional(v.array(v.string())),
  options: v.optional(
    v.looseObject({
      baseURL: v.optional(v.string()),
      apiKey: v.optional(v.string()),
    }),
  ),
  models: v.optional(v.record(v.string(), OpencodeV1ModelSchema)),
});

// OpenCode V2 (`providers.<id>`): `env`, `package`, `settings.baseURL`, and
// model entries with `modelID`, `capabilities` and `limit`.
// @see https://opencode.ai/docs/providers/
// @see https://opencode.ai/docs/models/
const OpencodeV2ModelSchema = v.looseObject({
  modelID: v.optional(v.string()),
  name: v.optional(v.string()),
  family: v.optional(v.string()),
  releaseDate: v.optional(v.string()),
  capabilities: v.optional(
    v.looseObject({
      tools: v.optional(v.boolean()),
      input: v.optional(v.array(v.string())),
      output: v.optional(v.array(v.string())),
      temperature: v.optional(v.boolean()),
      reasoning: v.optional(v.looseObject({ supported: v.optional(v.boolean()) })),
    }),
  ),
  limit: v.optional(LimitSchema),
  // A single price, or tiered prices (`tier: { type: "context", size }`).
  cost: v.optional(v.union([OpencodeV2CostSchema, v.array(OpencodeV2CostSchema)])),
});

const OpencodeV2ProviderSchema = v.looseObject({
  name: v.optional(v.string()),
  env: v.optional(v.array(v.string())),
  package: v.optional(v.string()),
  settings: v.optional(
    v.looseObject({
      baseURL: v.optional(v.string()),
      apiKey: v.optional(v.string()),
    }),
  ),
  models: v.optional(v.record(v.string(), OpencodeV2ModelSchema)),
});

// Loose so every other OpenCode key survives untouched.
const OpencodeModelsConfigSchema = v.looseObject({
  provider: v.optional(v.record(v.string(), OpencodeV1ProviderSchema)),
  providers: v.optional(v.record(v.string(), OpencodeV2ProviderSchema)),
  // A `provider/model[#variant]` string, or V2's `{ providerID, model, variant }`.
  model: v.optional(v.union([v.string(), v.looseObject({})])),
});

type OpencodeModelsConfig = v.InferOutput<typeof OpencodeModelsConfigSchema>;
type OpencodeV1Provider = v.InferOutput<typeof OpencodeV1ProviderSchema>;
type OpencodeV1Model = v.InferOutput<typeof OpencodeV1ModelSchema>;
type OpencodeV2Provider = v.InferOutput<typeof OpencodeV2ProviderSchema>;
type OpencodeV2Model = v.InferOutput<typeof OpencodeV2ModelSchema>;

// AI SDK packages carry the `aisdk:` prefix in OpenCode V2's `package` field.
// A models.dev `npm` value is an AI SDK provider package by definition (in or
// outside the `@ai-sdk/` scope, e.g. `@openrouter/ai-sdk-provider`), so every
// value gets the prefix except OpenCode's own native runtime packages and
// local `file://` packages, which V2 loads without one.
// @see https://opencode.ai/docs/migrate-v1/
// @see https://opencode.ai/docs/providers/
const AISDK_PACKAGE_PREFIX = "aisdk:";
const OPENCODE_NATIVE_PACKAGE_PREFIXES = ["@opencode/", "file://"] as const;

const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Env names read from a tool config, keeping only plain variable names. */
function pickEnvNames(env: string[] | undefined): string[] | undefined {
  const names = env?.filter((name) => ENV_VAR_NAME_PATTERN.test(name));
  return names && names.length > 0 ? names : undefined;
}

type ModelsDevModality = (typeof MODELS_DEV_MODALITIES)[number];

const isModelsDevModality = (value: string): value is ModelsDevModality =>
  (MODELS_DEV_MODALITIES as readonly string[]).includes(value);

/** Media types read from a tool config, keeping only the models.dev set. */
function pickKnownModalities(values: string[] | undefined): ModelsDevModality[] | undefined {
  const known = values?.filter(isModelsDevModality);
  return known && known.length > 0 ? known : undefined;
}

/** A release date read from a tool config, kept only in the models.dev format. */
function pickReleaseDate(value: string | undefined): string | undefined {
  return value !== undefined && MODELS_DEV_RELEASE_DATE_PATTERN.test(value) ? value : undefined;
}

const isOpencodeNativePackage = (pkg: string): boolean =>
  OPENCODE_NATIVE_PACKAGE_PREFIXES.some((prefix) => pkg.startsWith(prefix));

// Matches OpenCode's `{env:VAR}` reference with a plain variable name.
const OPENCODE_ENV_REFERENCE_PATTERN = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/;

// OpenCode resolves `{env:VAR}` anywhere in its config, so an imported URL may
// take one as a query value, as it may a `${VAR}`.
const OPENCODE_ENV_REFERENCE: ToolEnvReference = {
  pattern: OPENCODE_ENV_REFERENCE_PATTERN,
  form: "{env:VAR}",
};

function pickLimit(limit: RulesyncModel["limit"]): v.InferOutput<typeof LimitSchema> | undefined {
  if (!limit) return undefined;
  const picked = {
    // Token limits are integers (a fractional one would make OpenCode 2.x
    // reject the config, and the source file rejects it too).
    ...(Number.isSafeInteger(limit.context) && { context: limit.context }),
    ...(Number.isSafeInteger(limit.input) && { input: limit.input }),
    ...(Number.isSafeInteger(limit.output) && { output: limit.output }),
  };
  return Object.keys(picked).length > 0 ? picked : undefined;
}

function pickModalities<T extends string>(
  modalities: { input?: T[] | undefined; output?: T[] | undefined } | undefined,
): { input?: T[]; output?: T[] } | undefined {
  if (!modalities) return undefined;
  const picked = {
    ...(modalities.input !== undefined && { input: modalities.input }),
    ...(modalities.output !== undefined && { output: modalities.output }),
  };
  return Object.keys(picked).length > 0 ? picked : undefined;
}

/** `npm` becomes V2's `package`; AI SDK packages get the `aisdk:` prefix. */
export function toOpencodeV2Package(npm: string | undefined): string | undefined {
  if (npm === undefined) return undefined;
  if (npm.startsWith(AISDK_PACKAGE_PREFIX) || isOpencodeNativePackage(npm)) return npm;
  return `${AISDK_PACKAGE_PREFIX}${npm}`;
}

/**
 * V2's `package` back to `npm`: the `aisdk:` prefix is stripped, and an
 * OpenCode native or `file://` package is kept as is so it round-trips. A bare
 * package name without the prefix is an OpenCode provider package, not an AI
 * SDK one, so it has no models.dev `npm` equivalent and is not imported.
 */
function fromOpencodeV2Package(pkg: string | undefined): string | undefined {
  if (pkg === undefined) return undefined;
  if (pkg.startsWith(AISDK_PACKAGE_PREFIX)) return pkg.slice(AISDK_PACKAGE_PREFIX.length);
  return isOpencodeNativePackage(pkg) ? pkg : undefined;
}

/** OpenCode V1 loads AI SDK packages only; V2-native packages have no V1 slot. */
function toOpencodeV1Npm(npm: string | undefined): string | undefined {
  if (npm === undefined || isOpencodeNativePackage(npm)) return undefined;
  return npm.startsWith(AISDK_PACKAGE_PREFIX) ? npm.slice(AISDK_PACKAGE_PREFIX.length) : npm;
}

/** The first `env` name becomes OpenCode V1's `{env:VAR}` `apiKey`. */
export function toOpencodeV1ApiKey(env: string[] | undefined): string | undefined {
  const name = env?.[0];
  return name ? `{env:${name}}` : undefined;
}

function fromOpencodeV1ApiKey(apiKey: string | undefined): string[] | undefined {
  if (!apiKey) return undefined;
  const match = OPENCODE_ENV_REFERENCE_PATTERN.exec(apiKey.trim());
  return match?.[1] ? [match[1]] : undefined;
}

/** A `provider` + `model` pair becomes OpenCode's `<provider>/<model>` string. */
export function toOpencodeDefault(defaultValue: ModelsDefault | undefined): string | undefined {
  if (!defaultValue) return undefined;
  return `${defaultValue.provider}/${defaultValue.model}`;
}

/**
 * OpenCode's default model selection back to a `provider` + `model` pair. The
 * string form is split on the first `/` only, so model ids containing `/` stay
 * intact; V2's object form `{ providerID, model }` is read as is. A variant
 * (`#variant` or `variant`) has no models.dev equivalent and is dropped.
 */
function fromOpencodeDefault(model: unknown): ModelsDefault | undefined {
  let candidate: ModelsDefault | undefined;
  if (typeof model === "object" && model !== null && !Array.isArray(model)) {
    // V2's object form already separates the provider from the model.
    const { providerID, model: modelID } = model as Record<string, unknown>;
    if (typeof providerID === "string" && typeof modelID === "string") {
      candidate = { provider: providerID, model: modelID };
    }
  } else {
    const selection = lowerOpencodeV2ModelSelection(model).model;
    const slash = selection?.indexOf("/") ?? -1;
    if (selection && slash > 0) {
      candidate = { provider: selection.slice(0, slash), model: selection.slice(slash + 1) };
    }
  }
  // Checked against the source schema so a pair it would reject (e.g. a `#`
  // or `/` in the object form's `providerID`) is dropped rather than failing
  // the whole import.
  return candidate && v.safeParse(ModelsDefaultSchema, candidate).success ? candidate : undefined;
}

/**
 * OpenCode (V1 and V2) requires both `input` and `output` in a cost entry, as
 * models.dev does, so a partial cost is not written rather than producing a
 * config OpenCode rejects.
 */
function pickCost(cost: RulesyncModel["cost"]): v.InferOutput<typeof CostSchema> | undefined {
  if (!cost || cost.input === undefined || cost.output === undefined) return undefined;
  const picked = {
    ...(cost.input !== undefined && { input: cost.input }),
    ...(cost.output !== undefined && { output: cost.output }),
    ...(cost.cache_read !== undefined && { cache_read: cost.cache_read }),
    ...(cost.cache_write !== undefined && { cache_write: cost.cache_write }),
  };
  return picked;
}

/** OpenCode V1 requires both `context` and `output` in a model's `limit`. */
function pickV1Limit(limit: RulesyncModel["limit"]): v.InferOutput<typeof LimitSchema> | undefined {
  const picked = pickLimit(limit);
  return picked?.context !== undefined && picked.output !== undefined ? picked : undefined;
}

function toOpencodeV2Cost(
  cost: RulesyncModel["cost"],
): v.InferOutput<typeof OpencodeV2CostSchema> | undefined {
  const picked = pickCost(cost);
  if (!picked) return undefined;
  const cache = {
    ...(picked.cache_read !== undefined && { read: picked.cache_read }),
    ...(picked.cache_write !== undefined && { write: picked.cache_write }),
  };
  return {
    ...(picked.input !== undefined && { input: picked.input }),
    ...(picked.output !== undefined && { output: picked.output }),
    ...(Object.keys(cache).length > 0 && { cache }),
  };
}

function fromOpencodeV2Cost(
  value:
    | v.InferOutput<typeof OpencodeV2CostSchema>
    | v.InferOutput<typeof OpencodeV2CostSchema>[]
    | undefined,
): RulesyncModel["cost"] {
  // Tiered prices have no models.dev equivalent; the entry without a tier (the base
  // price) is imported when there is one.
  const cost = Array.isArray(value) ? value.find((entry) => entry.tier === undefined) : value;
  if (!cost) return undefined;
  return pickCost({
    input: cost.input,
    output: cost.output,
    cache_read: cost.cache?.read,
    cache_write: cost.cache?.write,
  });
}

function toOpencodeV1Model(modelKey: string, model: RulesyncModel): OpencodeV1Model {
  const limit = pickV1Limit(model.limit);
  const modalities = pickModalities(model.modalities);
  const cost = pickCost(model.cost);
  return {
    // The map key is the id OpenCode shows; `id` is only needed when the id
    // sent to the provider differs from it.
    ...(model.id !== modelKey && { id: model.id }),
    ...(model.name !== undefined && { name: model.name }),
    ...(model.family !== undefined && { family: model.family }),
    ...(limit !== undefined && { limit }),
    ...(model.tool_call !== undefined && { tool_call: model.tool_call }),
    ...(model.reasoning !== undefined && { reasoning: model.reasoning }),
    ...(model.attachment !== undefined && { attachment: model.attachment }),
    ...(model.temperature !== undefined && { temperature: model.temperature }),
    ...(model.release_date !== undefined && { release_date: model.release_date }),
    ...(modalities !== undefined && { modalities }),
    ...(cost !== undefined && { cost }),
  };
}

function toOpencodeV2Model(modelKey: string, model: RulesyncModel): OpencodeV2Model {
  const limit = pickLimit(model.limit);
  const cost = toOpencodeV2Cost(model.cost);
  const capabilities = {
    ...(model.tool_call !== undefined && { tools: model.tool_call }),
    ...(model.modalities?.input !== undefined && { input: model.modalities.input }),
    ...(model.modalities?.output !== undefined && { output: model.modalities.output }),
    ...(model.temperature !== undefined && { temperature: model.temperature }),
    ...(model.reasoning !== undefined && { reasoning: { supported: model.reasoning } }),
  };
  return {
    ...(model.id !== modelKey && { modelID: model.id }),
    ...(model.name !== undefined && { name: model.name }),
    ...(model.family !== undefined && { family: model.family }),
    ...(model.release_date !== undefined && { releaseDate: model.release_date }),
    ...(Object.keys(capabilities).length > 0 && { capabilities }),
    ...(limit !== undefined && { limit }),
    ...(cost !== undefined && { cost }),
  };
}

export function toOpencodeV1Providers(
  providers: Record<string, RulesyncModelProvider>,
): Record<string, OpencodeV1Provider> {
  const out: Record<string, OpencodeV1Provider> = {};
  for (const [id, provider] of Object.entries(providers)) {
    if (isPrototypePollutionKey(id)) continue;
    const models: Record<string, OpencodeV1Model> = {};
    for (const [modelKey, model] of Object.entries(provider.models ?? {})) {
      if (isPrototypePollutionKey(modelKey)) continue;
      models[modelKey] = toOpencodeV1Model(modelKey, model);
    }
    const apiKey = toOpencodeV1ApiKey(provider.env);
    const npm = toOpencodeV1Npm(provider.npm);
    out[id] = {
      ...(npm !== undefined && { npm }),
      ...(provider.name !== undefined && { name: provider.name }),
      ...((provider.api !== undefined || apiKey !== undefined) && {
        options: {
          ...(provider.api !== undefined && { baseURL: provider.api }),
          ...(apiKey !== undefined && { apiKey }),
        },
      }),
      ...(Object.keys(models).length > 0 && { models }),
    };
  }
  return out;
}

export function toOpencodeV2Providers(
  providers: Record<string, RulesyncModelProvider>,
): Record<string, OpencodeV2Provider> {
  const out: Record<string, OpencodeV2Provider> = {};
  for (const [id, provider] of Object.entries(providers)) {
    if (isPrototypePollutionKey(id)) continue;
    const models: Record<string, OpencodeV2Model> = {};
    for (const [modelKey, model] of Object.entries(provider.models ?? {})) {
      if (isPrototypePollutionKey(modelKey)) continue;
      models[modelKey] = toOpencodeV2Model(modelKey, model);
    }
    const pkg = toOpencodeV2Package(provider.npm);
    out[id] = {
      ...(provider.name !== undefined && { name: provider.name }),
      ...(provider.env !== undefined && provider.env.length > 0 && { env: provider.env }),
      ...(pkg !== undefined && { package: pkg }),
      ...(provider.api !== undefined && { settings: { baseURL: provider.api } }),
      ...(Object.keys(models).length > 0 && { models }),
    };
  }
  return out;
}

/** The `discovery` keys OpenCode reads; anything else in the source is not written. */
function pickOpencodeDiscovery(discovery: OpencodeDiscovery): OpencodeDiscovery {
  return {
    format: discovery.format,
    ...(discovery.path !== undefined && { path: discovery.path }),
  };
}

// The V2 provider and model keys Rulesync writes. Every other key of an
// existing entry (`canonical`, `compatibility`, `headers`, `body`, `identity`,
// `discovery`, a model's `variants`, `settings`, `disabled`, ...) is kept.
// A mapped key is replaced as a whole, so a model's `capabilities` and `cost`
// are not merged with the file's. `settings` is shared with keys Rulesync
// does not write, so only its `baseURL` is owned, plus an `{env:VAR}`
// `apiKey`, which import reads as `env`.
const OPENCODE_V2_MAPPED_PROVIDER_KEYS = ["name", "env", "package", "models"] as const;
const OPENCODE_V2_MAPPED_MODEL_KEYS = [
  "modelID",
  "name",
  "family",
  "releaseDate",
  "capabilities",
  "limit",
  "cost",
] as const;

/** `generated` over `existing`: keys in `mappedKeys` come from `generated` only. */
function mergeOwnedKeys({
  existing,
  generated,
  mappedKeys,
}: {
  existing: unknown;
  generated: Record<string, unknown>;
  mappedKeys: readonly string[];
}): Record<string, unknown> {
  if (!isPlainObject(existing)) return { ...generated };
  const merged: Record<string, unknown> = { ...existing, ...generated };
  for (const key of mappedKeys) {
    if (!Object.hasOwn(generated, key)) delete merged[key];
  }
  return merged;
}

/**
 * Whether an existing `settings.apiKey` stays. A literal key is the user's and
 * is kept. An `{env:VAR}` reference is what import reads as `env`, so it is
 * owned: it stays only while the source's `env` still names that variable,
 * since OpenCode would otherwise fall back to a variable the source dropped.
 */
function keepsOpencodeV2ApiKey({
  apiKey,
  env,
}: {
  apiKey: unknown;
  env: string[] | undefined;
}): boolean {
  if (apiKey === undefined) return false;
  if (typeof apiKey !== "string") return true;
  const name = OPENCODE_ENV_REFERENCE_PATTERN.exec(apiKey.trim())?.[1];
  return name === undefined || (env ?? []).includes(name);
}

/** `settings`: the file's own keys, with `baseURL` and an `{env:VAR}` `apiKey` owned. */
function mergeOpencodeV2Settings({
  previous,
  provider,
}: {
  previous: unknown;
  provider: OpencodeV2Provider;
}): Record<string, unknown> {
  const previousSettings =
    isPlainObject(previous) && isPlainObject(previous.settings) ? previous.settings : {};
  const { baseURL: _ownedBaseURL, apiKey, ...keptSettings } = previousSettings;
  return {
    ...keptSettings,
    ...(keepsOpencodeV2ApiKey({ apiKey, env: provider.env }) && { apiKey }),
    ...provider.settings,
  };
}

/**
 * Warns when a provider's endpoint changes while it keeps credentials or
 * request keys from the file (`headers`, `identity`, `settings.apiKey`):
 * OpenCode sends those to the new endpoint too.
 */
function warnOpencodeV2EndpointChange({
  id,
  previous,
  merged,
  filePath,
  logger,
}: {
  id: string;
  previous: unknown;
  merged: Record<string, unknown>;
  filePath: string;
  logger?: Logger;
}): void {
  if (!logger || !isPlainObject(previous)) return;
  const previousBaseURL = isPlainObject(previous.settings) ? previous.settings.baseURL : undefined;
  const settings = isPlainObject(merged.settings) ? merged.settings : {};
  if (previousBaseURL === settings.baseURL) return;
  const kept = [
    ...(Object.hasOwn(merged, "headers") ? ["`headers`"] : []),
    ...(Object.hasOwn(merged, "identity") ? ["`identity`"] : []),
    ...(Object.hasOwn(settings, "apiKey") ? ["`settings.apiKey`"] : []),
  ];
  if (kept.length === 0) return;
  const target =
    typeof settings.baseURL === "string" ? settings.baseURL : "its package's default endpoint";
  logger.warn(
    `OpenCode models: provider "${id}" in ${filePath} now points at ${target}, and keeps ${kept.join(", ")} from the file, which OpenCode will send there. Check them, or remove them from ${filePath}.`,
  );
}

/**
 * The `discovery` of a merged provider: the one in the `opencode` block wins
 * and `null` there removes it; otherwise the file's own is kept, with a
 * warning that says how to manage or remove it.
 */
function applyOpencodeV2Discovery({
  id,
  merged,
  blockDiscovery,
  filePath,
  logger,
}: {
  id: string;
  merged: Record<string, unknown>;
  blockDiscovery: OpencodeDiscovery | null | undefined;
  filePath: string;
  logger?: Logger;
}): void {
  if (blockDiscovery === null) {
    delete merged.discovery;
    return;
  }
  if (blockDiscovery !== undefined) {
    merged.discovery = pickOpencodeDiscovery(blockDiscovery);
    return;
  }
  if (!Object.hasOwn(merged, "discovery")) return;
  logger?.warn(
    v.safeParse(OpencodeDiscoverySchema, merged.discovery).success
      ? `OpenCode models: provider "${id}" keeps the \`discovery\` in ${filePath}, which .rulesync/models.jsonc does not declare; set it on \`opencode.providers.${id}\` to manage it there, or set \`"discovery": null\` there to remove it.`
      : `OpenCode models: provider "${id}" keeps a \`discovery\` in ${filePath} that OpenCode rejects (\`format\` must be openai, openrouter or litellm, and \`path\` a path on the base URL's host); fix it, or set \`"discovery": null\` on \`opencode.providers.${id}\` in .rulesync/models.jsonc to remove it.`,
  );
}

/**
 * The generated V2 providers merged over the providers already in the file.
 * A provider the source declares keeps every key Rulesync does not write, and
 * each of its models still declared keeps its own unmapped keys, so a
 * hand-written `headers`, `identity` or `discovery` survives regeneration.
 * `discovery` is written from the provider in the `opencode` block of
 * `.rulesync/models.jsonc` (see {@link applyOpencodeV2Discovery}). Providers
 * the source does not declare are not kept (see
 * {@link warnRemovedOpencodeProviders}).
 */
function mergeOpencodeV2Providers({
  generated,
  existing,
  discoveries,
  filePath,
  logger,
}: {
  generated: Record<string, OpencodeV2Provider>;
  existing: unknown;
  discoveries: Record<string, OpencodeDiscovery | null>;
  filePath: string;
  logger?: Logger;
}): Record<string, Record<string, unknown>> {
  const existingProviders = isPlainObject(existing) ? existing : {};
  const out: Record<string, Record<string, unknown>> = {};
  for (const [id, provider] of Object.entries(generated)) {
    if (isPrototypePollutionKey(id)) continue;
    const previous = Object.hasOwn(existingProviders, id) ? existingProviders[id] : undefined;
    const merged = mergeOwnedKeys({
      existing: previous,
      generated: provider,
      mappedKeys: OPENCODE_V2_MAPPED_PROVIDER_KEYS,
    });

    const settings = mergeOpencodeV2Settings({ previous, provider });
    if (Object.keys(settings).length > 0) merged.settings = settings;
    else delete merged.settings;

    if (provider.models !== undefined) {
      const previousModels =
        isPlainObject(previous) && isPlainObject(previous.models) ? previous.models : {};
      const models: Record<string, unknown> = {};
      for (const [modelKey, model] of Object.entries(provider.models)) {
        models[modelKey] = mergeOwnedKeys({
          existing: Object.hasOwn(previousModels, modelKey) ? previousModels[modelKey] : undefined,
          generated: model,
          mappedKeys: OPENCODE_V2_MAPPED_MODEL_KEYS,
        });
      }
      merged.models = models;
    }

    applyOpencodeV2Discovery({
      id,
      merged,
      blockDiscovery: Object.hasOwn(discoveries, id) ? discoveries[id] : undefined,
      filePath,
      logger,
    });
    warnOpencodeV2EndpointChange({ id, previous, merged, filePath, logger });
    out[id] = merged;
  }
  return out;
}

/**
 * Warns about the providers a write removes from the provider map it owns:
 * Rulesync owns the whole map, so a provider written by hand (for example one
 * that relies on `discovery` only) and not declared in the source is removed.
 */
function warnRemovedOpencodeProviders({
  existing,
  generated,
  mapKey,
  filePath,
  logger,
}: {
  existing: unknown;
  generated: Record<string, unknown>;
  mapKey: "provider" | "providers";
  filePath: string;
  logger?: Logger;
}): void {
  if (!logger || !isPlainObject(existing)) return;
  const removed = Object.keys(existing).filter((id) => !Object.hasOwn(generated, id));
  if (removed.length === 0) return;
  logger.warn(
    `OpenCode models: removing provider(s) not in .rulesync/models.jsonc from \`${mapKey}\` in ${filePath}: ${removed.join(", ")}. Declare them in .rulesync/models.jsonc to keep them.`,
  );
}

/**
 * Warns when a write removes the other OpenCode generation's provider map,
 * which each target retracts so that the two cannot mix.
 */
function warnRetractedOpencodeProviderMap({
  existing,
  mapKey,
  toolTarget,
  filePath,
  logger,
}: {
  existing: unknown;
  mapKey: "provider" | "providers";
  toolTarget: string;
  filePath: string;
  logger?: Logger;
}): void {
  if (!logger || !isPlainObject(existing)) return;
  const ids = Object.keys(existing);
  if (ids.length === 0) return;
  logger.warn(
    `OpenCode models: removing \`${mapKey}\` from ${filePath} (${ids.join(", ")}), the provider map of the other OpenCode generation, which the \`${toolTarget}\` target does not write. Declare the providers to keep in .rulesync/models.jsonc.`,
  );
}

/** The `discovery` (or `null`, to remove it) of each provider in the `opencode` block. */
function opencodeBlockDiscoveries(
  config: RulesyncModelsFile,
): Record<string, OpencodeDiscovery | null> {
  const out: Record<string, OpencodeDiscovery | null> = {};
  for (const [id, provider] of Object.entries(config.opencode?.providers ?? {})) {
    if (isPrototypePollutionKey(id) || provider.discovery === undefined) continue;
    out[id] = provider.discovery;
  }
  return out;
}

/**
 * Warns about a `discovery` that the given target does not write: only the
 * `opencode` target (OpenCode 2.x) reads one, and only from the provider in
 * the `opencode` block. A `discovery` on a shared provider is ignored by every
 * target, and one in another tool's block by that tool.
 */
export function warnIgnoredOpencodeDiscovery({
  config,
  toolTarget,
  logger,
}: {
  config: RulesyncModelsFile;
  toolTarget: ModelsOverrideToolTarget;
  logger?: Logger;
}): void {
  if (!logger) return;
  const { providers } = forTargetModelConfig({ config, toolTarget });
  const blockProviders: Record<string, OpencodeModelProvider> =
    toolTarget === "opencode" ? (config.opencode?.providers ?? {}) : {};
  for (const [id, provider] of Object.entries(providers)) {
    // `null` only says "no discovery", which every target already does.
    if (provider.discovery === undefined || provider.discovery === null) continue;
    if (Object.hasOwn(blockProviders, id)) continue;
    logger.warn(
      toolTarget === "opencode"
        ? `OpenCode models: provider "${id}" sets \`discovery\` outside the \`opencode\` block, where it is ignored; set it on \`opencode.providers.${id}\` in .rulesync/models.jsonc.`
        : `Models: provider "${id}" sets \`discovery\`, which only the \`opencode\` target (OpenCode 2.x) reads from the \`opencode\` block of .rulesync/models.jsonc; the \`${toolTarget}\` target ignores it.`,
    );
  }
}

function fromOpencodeV1Model(modelKey: string, model: OpencodeV1Model): RulesyncModel {
  const limit = pickLimit(model.limit);
  const modalities = pickModalities({
    input: pickKnownModalities(model.modalities?.input),
    output: pickKnownModalities(model.modalities?.output),
  });
  const cost = pickCost(model.cost);
  return {
    id: model.id ?? modelKey,
    ...(model.name !== undefined && { name: model.name }),
    ...(model.family !== undefined && { family: model.family }),
    ...(limit !== undefined && { limit }),
    ...(model.tool_call !== undefined && { tool_call: model.tool_call }),
    ...(model.reasoning !== undefined && { reasoning: model.reasoning }),
    ...(model.attachment !== undefined && { attachment: model.attachment }),
    ...(model.temperature !== undefined && { temperature: model.temperature }),
    ...(pickReleaseDate(model.release_date) !== undefined && {
      release_date: model.release_date,
    }),
    ...(modalities !== undefined && { modalities }),
    ...(cost !== undefined && { cost }),
  };
}

function fromOpencodeV2Model(modelKey: string, model: OpencodeV2Model): RulesyncModel {
  const limit = pickLimit(model.limit);
  const cost = fromOpencodeV2Cost(model.cost);
  const capabilities = model.capabilities;
  // V2 capability media types are free strings; only the models.dev set maps.
  const modalities = pickModalities({
    input: pickKnownModalities(capabilities?.input),
    output: pickKnownModalities(capabilities?.output),
  });
  return {
    id: model.modelID ?? modelKey,
    ...(model.name !== undefined && { name: model.name }),
    ...(model.family !== undefined && { family: model.family }),
    ...(pickReleaseDate(model.releaseDate) !== undefined && { release_date: model.releaseDate }),
    ...(limit !== undefined && { limit }),
    ...(capabilities?.tools !== undefined && { tool_call: capabilities.tools }),
    ...(capabilities?.temperature !== undefined && { temperature: capabilities.temperature }),
    ...(capabilities?.reasoning?.supported !== undefined && {
      reasoning: capabilities.reasoning.supported,
    }),
    ...(modalities !== undefined && { modalities }),
    ...(cost !== undefined && { cost }),
  };
}

function fromOpencodeV1Providers({
  providers,
  skippedProviderIds,
  logger,
}: {
  providers: Record<string, OpencodeV1Provider>;
  skippedProviderIds?: Set<string>;
  logger?: Logger;
}): Record<string, RulesyncModelProvider> {
  const out: Record<string, RulesyncModelProvider> = {};
  for (const [id, provider] of Object.entries(providers)) {
    // Tool files are untrusted input: `out[id] = ...` on `__proto__` would
    // set the prototype instead of an entry.
    if (isPrototypePollutionKey(id)) continue;
    const baseURL = provider.options?.baseURL ?? provider.api;
    if (
      baseURL !== undefined &&
      !isImportableBaseUrl({
        label: "OpenCode models",
        providerId: id,
        field: provider.options?.baseURL === undefined ? "api" : "options.baseURL",
        baseUrl: baseURL,
        toolEnvReference: OPENCODE_ENV_REFERENCE,
        skippedProviderIds,
        logger,
      })
    ) {
      continue;
    }
    const models: Record<string, RulesyncModel> = {};
    for (const [modelKey, model] of Object.entries(provider.models ?? {})) {
      if (isPrototypePollutionKey(modelKey)) continue;
      models[modelKey] = fromOpencodeV1Model(modelKey, model);
    }
    // A literal `apiKey` is never imported; only an `{env:VAR}` reference is.
    const env = pickEnvNames(provider.env) ?? fromOpencodeV1ApiKey(provider.options?.apiKey);
    out[id] = {
      ...(provider.name !== undefined && { name: provider.name }),
      ...(baseURL !== undefined && { api: baseURL }),
      ...(env !== undefined && { env }),
      ...(provider.npm !== undefined && { npm: provider.npm }),
      ...(Object.keys(models).length > 0 && { models }),
    };
  }
  return out;
}

function fromOpencodeV2Providers({
  providers,
  skippedProviderIds,
  logger,
}: {
  providers: Record<string, OpencodeV2Provider>;
  skippedProviderIds?: Set<string>;
  logger?: Logger;
}): Record<string, RulesyncModelProvider> {
  const out: Record<string, RulesyncModelProvider> = {};
  for (const [id, provider] of Object.entries(providers)) {
    if (isPrototypePollutionKey(id)) continue;
    const baseURL = provider.settings?.baseURL;
    if (
      baseURL !== undefined &&
      !isImportableBaseUrl({
        label: "OpenCode models",
        providerId: id,
        field: "settings.baseURL",
        baseUrl: baseURL,
        toolEnvReference: OPENCODE_ENV_REFERENCE,
        skippedProviderIds,
        logger,
      })
    ) {
      continue;
    }
    const models: Record<string, RulesyncModel> = {};
    for (const [modelKey, model] of Object.entries(provider.models ?? {})) {
      if (isPrototypePollutionKey(modelKey)) continue;
      models[modelKey] = fromOpencodeV2Model(modelKey, model);
    }
    const npm = fromOpencodeV2Package(provider.package);
    // `settings.apiKey` is where `migrate-v1` moves V1's `options.apiKey`; as
    // there, only an `{env:VAR}` reference is imported, never a literal key.
    const env = pickEnvNames(provider.env) ?? fromOpencodeV1ApiKey(provider.settings?.apiKey);
    out[id] = {
      ...(provider.name !== undefined && { name: provider.name }),
      ...(baseURL !== undefined && { api: baseURL }),
      ...(env !== undefined && { env }),
      ...(npm !== undefined && { npm }),
      ...(Object.keys(models).length > 0 && { models }),
    };
  }
  return out;
}

/**
 * The `opencode` block providers that carry a V2 `discovery`: since it is
 * OpenCode 2.x-only, it goes on a copy of the imported provider in the
 * `opencode` block (which replaces the shared provider wholesale for that
 * target), so the shared provider stays free of it. A `discovery` OpenCode
 * would reject (an unknown `format` or a `path` on another host), or whose
 * `path` may hold a key as a base URL may (see {@link urlRestImportRefusal}),
 * is not imported, with a warning that does not show the path.
 */
function fromOpencodeV2Discoveries({
  providers,
  imported,
  logger,
}: {
  providers: Record<string, OpencodeV2Provider>;
  imported: Record<string, RulesyncModelProvider>;
  logger?: Logger;
}): Record<string, OpencodeModelProvider> {
  const out: Record<string, OpencodeModelProvider> = {};
  for (const [id, provider] of Object.entries(providers)) {
    if (isPrototypePollutionKey(id) || !Object.hasOwn(imported, id)) continue;
    if (!Object.hasOwn(provider, "discovery")) continue;
    const parsed = v.safeParse(OpencodeDiscoverySchema, provider.discovery);
    if (!parsed.success) {
      logger?.warn(
        `OpenCode models: not importing the \`discovery\` of provider "${id}": OpenCode rejects it (\`format\` must be openai, openrouter or litellm, and \`path\` a path on the base URL's host).`,
      );
      continue;
    }
    const refusal =
      parsed.data.path === undefined
        ? undefined
        : urlRestImportRefusal({ url: parsed.data.path, toolEnvReference: OPENCODE_ENV_REFERENCE });
    if (refusal !== undefined) {
      logger?.warn(
        `OpenCode models: not importing the \`discovery\` of provider ${quoteForLog(id)}: its \`path\` is written ${refusal.reason}. The provider is imported without it; to keep it, set it by hand on the provider in the \`opencode\` block of .rulesync/models.jsonc.`,
      );
      continue;
    }
    out[id] = { ...imported[id], discovery: pickOpencodeDiscovery(parsed.data) };
  }
  return out;
}

/**
 * Models generator for **OpenCode 2.x**. It writes the native V2 `providers`
 * map plus the top-level default `model` into `opencode.json(c)`.
 */
export class OpencodeModels extends ToolModels {
  protected static readonly layout: OpencodeLayout = OPENCODE_LAYOUT;

  private readonly json: OpencodeModelsConfig;
  private readonly logger: Logger | undefined;

  constructor(params: ConstructorParameters<typeof ToolModels>[0] & { logger?: Logger }) {
    super(params);
    this.logger = params.logger;
    if (params.validate) {
      const result = this.validate();
      if (!result.success) throw result.error;
    }
    // Without validation (e.g. the deletion stub) a shape this feature does
    // not recognize reads as "no models content" instead of failing.
    const parsed = v.safeParse(OpencodeModelsConfigSchema, parseJsonc(this.fileContent || "{}"));
    this.json = parsed.success ? parsed.data : {};
  }

  /** opencode.json carries other settings, so it is never deleted. */
  override isDeletable(): boolean {
    return false;
  }

  static getSettablePaths({ global }: { global?: boolean } = {}): ToolModelsSettablePaths {
    return {
      relativeDirPath: global ? this.layout.globalDir : this.layout.configDir,
      relativeFilePath: this.layout.jsonFileName,
    };
  }

  /** Reads the preferred `.jsonc` twin first, then the `.json` file. */
  protected static async readExistingConfig({
    outputRoot,
    global,
  }: {
    outputRoot: string;
    global: boolean;
  }): Promise<{ fileContent: string | null; relativeFilePath: string }> {
    const basePaths = this.getSettablePaths({ global });
    const dir = join(outputRoot, basePaths.relativeDirPath);
    const jsoncContent = await readFileContentOrNull(join(dir, this.layout.jsoncFileName));
    if (jsoncContent) {
      return { fileContent: jsoncContent, relativeFilePath: this.layout.jsoncFileName };
    }
    const jsonContent = await readFileContentOrNull(join(dir, this.layout.jsonFileName));
    if (jsonContent) {
      return { fileContent: jsonContent, relativeFilePath: this.layout.jsonFileName };
    }
    // Neither exists: a new file uses the preferred JSONC spelling.
    return { fileContent: null, relativeFilePath: this.layout.jsoncFileName };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolModelsFromFileParams): Promise<OpencodeModels> {
    const basePaths = this.getSettablePaths({ global });
    const { fileContent, relativeFilePath } = await this.readExistingConfig({
      outputRoot,
      global,
    });
    return new this({
      outputRoot,
      relativeDirPath: basePaths.relativeDirPath,
      relativeFilePath,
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
  }: ToolModelsFromRulesyncModelsParams): Promise<OpencodeModels> {
    const basePaths = this.getSettablePaths({ global });
    const { fileContent, relativeFilePath } = await this.readExistingConfig({
      outputRoot,
      global,
    });

    const config = rulesyncModels.getJson();
    const { providers, default: defaultValue } = forTargetModelConfig({
      config,
      toolTarget: this.layout.toolTarget === "opencodev1" ? "opencodev1" : "opencode",
    });

    // Keyed by the base settable paths: a resolved `.jsonc` twin shares the
    // `.json` ownership declaration.
    const fileKey = sharedConfigFileKey(basePaths);
    const filePath = join(outputRoot, basePaths.relativeDirPath, relativeFilePath);
    const existingRoot = parseSharedConfigFile({
      fileKey,
      fileContent: fileContent ?? "",
      filePath,
    });

    // Each generation writes one provider map and retracts the other, so a
    // map left over from the other generation (or written by hand) cannot
    // shadow or mix with the generated entries: OpenCode 2.x reads both maps,
    // and OpenCode 1.x ignores the V2 one.
    const displayPath = join(basePaths.relativeDirPath, relativeFilePath);
    const ownMapKey = this.layout.configVersion === "v2" ? "providers" : "provider";
    const otherMapKey = ownMapKey === "providers" ? "provider" : "providers";
    const generatedProviders =
      ownMapKey === "providers"
        ? mergeOpencodeV2Providers({
            generated: toOpencodeV2Providers(providers),
            existing: existingRoot.providers,
            discoveries: opencodeBlockDiscoveries(config),
            filePath: displayPath,
            logger,
          })
        : toOpencodeV1Providers(providers);
    warnRemovedOpencodeProviders({
      existing: existingRoot[ownMapKey],
      generated: generatedProviders,
      mapKey: ownMapKey,
      filePath: displayPath,
      logger,
    });
    warnRetractedOpencodeProviderMap({
      existing: existingRoot[otherMapKey],
      mapKey: otherMapKey,
      toolTarget: this.layout.toolTarget,
      filePath: displayPath,
      logger,
    });
    const patch = {
      [ownMapKey]: undefinedWhenEmpty(generatedProviders),
      [otherMapKey]: undefined,
    };
    const model = toOpencodeDefault(defaultValue);

    // A key this run actually retracts from the root config (it was there and
    // is now removed) is reported as a whole when an overlay sets it again,
    // since the overlay brings back exactly what the retraction removed.
    const generated = Object.fromEntries(
      Object.entries({ ...patch, model }).map(([key, value]) => [
        key,
        value === undefined && Object.hasOwn(existingRoot, key) ? null : value,
      ]),
    );

    await this.warnDotDirOverrides({
      generated,
      outputRoot,
      global,
      rootFileName: relativeFilePath,
      logger,
    });

    return new this({
      outputRoot,
      relativeDirPath: basePaths.relativeDirPath,
      relativeFilePath,
      // `model` is retracted when no default is declared.
      fileContent: applySharedConfigPatch({
        fileKey,
        feature: "models",
        existingContent: fileContent ?? "",
        patch: { ...patch, model },
        filePath,
        logger,
      }),
      validate,
      global,
    });
  }

  /**
   * OpenCode merges `.opencode/opencode.json(c)` over the root config, so a
   * provider map or `model` there silently wins over what was generated.
   */
  private static async warnDotDirOverrides({
    generated,
    outputRoot,
    global,
    rootFileName,
    logger,
  }: {
    generated: Record<string, unknown>;
    outputRoot: string;
    global: boolean;
    rootFileName: string;
    logger?: Logger;
  }): Promise<void> {
    warnOpencodeDotDirOverrides({
      generated,
      overlays: await readOpencodeDotDirConfigLayers({ outputRoot, global, layout: this.layout }),
      rootFileName,
      logger,
    });
  }

  hasModelsContent(): boolean {
    return (
      Object.keys(this.json.providers ?? {}).length > 0 ||
      Object.keys(this.json.provider ?? {}).length > 0 ||
      fromOpencodeDefault(this.json.model) !== undefined
    );
  }

  /**
   * Reads both the V2 `providers` map and the V1 `provider` map (OpenCode 2.x
   * accepts either); a V2 entry wins over a V1 entry with the same id. The V1
   * entry is not read at all then, so it cannot stand in for a V2 entry that
   * is skipped for its base URL.
   */
  toRulesyncModels(): RulesyncModels {
    const v2Providers = this.json.providers ?? {};
    const v1Providers = Object.fromEntries(
      Object.entries(this.json.provider ?? {}).filter(([id]) => !Object.hasOwn(v2Providers, id)),
    );
    const skippedProviderIds = new Set<string>();
    const providers = {
      ...fromOpencodeV1Providers({
        providers: v1Providers,
        skippedProviderIds,
        logger: this.logger,
      }),
      ...fromOpencodeV2Providers({
        providers: v2Providers,
        skippedProviderIds,
        logger: this.logger,
      }),
    };
    const defaultValue = defaultUnlessSkipped({
      label: "OpenCode models",
      defaultValue: fromOpencodeDefault(this.json.model),
      skippedProviderIds,
      logger: this.logger,
    });
    const blockProviders =
      (this.constructor as typeof OpencodeModels).layout.configVersion === "v2"
        ? fromOpencodeV2Discoveries({
            providers: v2Providers,
            imported: providers,
            logger: this.logger,
          })
        : {};
    return this.toRulesyncModelsDefault({
      json: {
        providers,
        ...(defaultValue !== undefined && { default: defaultValue }),
        ...(Object.keys(blockProviders).length > 0 && {
          opencode: { providers: blockProviders },
        }),
      },
    });
  }

  validate(): ValidationResult {
    const result = v.safeParse(OpencodeModelsConfigSchema, parseJsonc(this.fileContent || "{}"));
    if (!result.success) {
      return { success: false, error: result.error };
    }
    return { success: true, error: null };
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolModelsForDeletionParams): OpencodeModels {
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
