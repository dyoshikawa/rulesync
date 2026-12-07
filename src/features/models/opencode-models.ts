// OpenCode mapping for the `models` feature: the models.dev-shaped source is
// written into OpenCode's provider config. OpenCode 2.x (`opencode`) gets the
// native V2 `providers` map; OpenCode 1.x (`opencodev1`) gets the V1 `provider`
// map. A credential is only ever an environment variable reference, never a
// literal key.
import { join } from "node:path";

import { z } from "zod/mini";

import { OPENCODE_LAYOUT, type OpencodeLayout } from "../../constants/opencode-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { parseJsonc } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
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
  forTargetModelConfig,
  type ModelsDefault,
  type RulesyncModel,
  type RulesyncModelProvider,
  type RulesyncModels,
  MODELS_DEV_MODALITIES,
  MODELS_DEV_RELEASE_DATE_PATTERN,
  ModelsDefaultSchema,
} from "./rulesync-models.js";
import {
  ToolModels,
  type ToolModelsForDeletionParams,
  type ToolModelsFromFileParams,
  type ToolModelsFromRulesyncModelsParams,
  type ToolModelsSettablePaths,
} from "./tool-models.js";

const LimitSchema = z.looseObject({
  context: z.optional(z.number()),
  input: z.optional(z.number()),
  output: z.optional(z.number()),
});

const ModalitiesSchema = z.looseObject({
  input: z.optional(z.array(z.string())),
  output: z.optional(z.array(z.string())),
});

// models.dev cost fields (USD per million tokens), used as is by OpenCode V1.
const CostSchema = z.looseObject({
  input: z.optional(z.number()),
  output: z.optional(z.number()),
  cache_read: z.optional(z.number()),
  cache_write: z.optional(z.number()),
});

// OpenCode V2 cost: cache pricing moves under `cache.read` / `cache.write`.
const OpencodeV2CostSchema = z.looseObject({
  input: z.optional(z.number()),
  output: z.optional(z.number()),
  cache: z.optional(
    z.looseObject({
      read: z.optional(z.number()),
      write: z.optional(z.number()),
    }),
  ),
});

// OpenCode V1 (`provider.<id>`): `npm`, `options.baseURL`, `options.apiKey`
// (`{env:VAR}`), and models.dev-style model entries.
// @see https://opencode.ai/v1/docs/providers/
const OpencodeV1ModelSchema = z.looseObject({
  id: z.optional(z.string()),
  name: z.optional(z.string()),
  family: z.optional(z.string()),
  limit: z.optional(LimitSchema),
  tool_call: z.optional(z.boolean()),
  reasoning: z.optional(z.boolean()),
  attachment: z.optional(z.boolean()),
  temperature: z.optional(z.boolean()),
  release_date: z.optional(z.string()),
  modalities: z.optional(ModalitiesSchema),
  cost: z.optional(CostSchema),
});

const OpencodeV1ProviderSchema = z.looseObject({
  api: z.optional(z.string()),
  npm: z.optional(z.string()),
  name: z.optional(z.string()),
  env: z.optional(z.array(z.string())),
  options: z.optional(
    z.looseObject({
      baseURL: z.optional(z.string()),
      apiKey: z.optional(z.string()),
    }),
  ),
  models: z.optional(z.record(z.string(), OpencodeV1ModelSchema)),
});

// OpenCode V2 (`providers.<id>`): `env`, `package`, `settings.baseURL`, and
// model entries with `modelID`, `capabilities` and `limit`.
// @see https://opencode.ai/docs/providers/
// @see https://opencode.ai/docs/models/
const OpencodeV2ModelSchema = z.looseObject({
  modelID: z.optional(z.string()),
  name: z.optional(z.string()),
  family: z.optional(z.string()),
  releaseDate: z.optional(z.string()),
  capabilities: z.optional(
    z.looseObject({
      tools: z.optional(z.boolean()),
      input: z.optional(z.array(z.string())),
      output: z.optional(z.array(z.string())),
      temperature: z.optional(z.boolean()),
      reasoning: z.optional(z.looseObject({ supported: z.optional(z.boolean()) })),
    }),
  ),
  limit: z.optional(LimitSchema),
  // A single price, or tiered prices (`tier: { type: "context", size }`).
  cost: z.optional(z.union([OpencodeV2CostSchema, z.array(OpencodeV2CostSchema)])),
});

const OpencodeV2ProviderSchema = z.looseObject({
  name: z.optional(z.string()),
  env: z.optional(z.array(z.string())),
  package: z.optional(z.string()),
  settings: z.optional(
    z.looseObject({
      baseURL: z.optional(z.string()),
      apiKey: z.optional(z.string()),
    }),
  ),
  models: z.optional(z.record(z.string(), OpencodeV2ModelSchema)),
});

// Loose so every other OpenCode key survives untouched.
const OpencodeModelsConfigSchema = z.looseObject({
  provider: z.optional(z.record(z.string(), OpencodeV1ProviderSchema)),
  providers: z.optional(z.record(z.string(), OpencodeV2ProviderSchema)),
  // A `provider/model[#variant]` string, or V2's `{ providerID, model, variant }`.
  model: z.optional(z.union([z.string(), z.looseObject({})])),
});

type OpencodeModelsConfig = z.infer<typeof OpencodeModelsConfigSchema>;
type OpencodeV1Provider = z.infer<typeof OpencodeV1ProviderSchema>;
type OpencodeV1Model = z.infer<typeof OpencodeV1ModelSchema>;
type OpencodeV2Provider = z.infer<typeof OpencodeV2ProviderSchema>;
type OpencodeV2Model = z.infer<typeof OpencodeV2ModelSchema>;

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

function pickLimit(limit: RulesyncModel["limit"]): z.infer<typeof LimitSchema> | undefined {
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
  return candidate && ModelsDefaultSchema.safeParse(candidate).success ? candidate : undefined;
}

/**
 * OpenCode (V1 and V2) requires both `input` and `output` in a cost entry, as
 * models.dev does, so a partial cost is not written rather than producing a
 * config OpenCode rejects.
 */
function pickCost(cost: RulesyncModel["cost"]): z.infer<typeof CostSchema> | undefined {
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
function pickV1Limit(limit: RulesyncModel["limit"]): z.infer<typeof LimitSchema> | undefined {
  const picked = pickLimit(limit);
  return picked?.context !== undefined && picked.output !== undefined ? picked : undefined;
}

function toOpencodeV2Cost(
  cost: RulesyncModel["cost"],
): z.infer<typeof OpencodeV2CostSchema> | undefined {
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
  value: z.infer<typeof OpencodeV2CostSchema> | z.infer<typeof OpencodeV2CostSchema>[] | undefined,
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

function fromOpencodeV1Providers(
  providers: Record<string, OpencodeV1Provider>,
): Record<string, RulesyncModelProvider> {
  const out: Record<string, RulesyncModelProvider> = {};
  for (const [id, provider] of Object.entries(providers)) {
    // Tool files are untrusted input: `out[id] = ...` on `__proto__` would
    // set the prototype instead of an entry.
    if (isPrototypePollutionKey(id)) continue;
    const models: Record<string, RulesyncModel> = {};
    for (const [modelKey, model] of Object.entries(provider.models ?? {})) {
      if (isPrototypePollutionKey(modelKey)) continue;
      models[modelKey] = fromOpencodeV1Model(modelKey, model);
    }
    // A literal `apiKey` is never imported; only an `{env:VAR}` reference is.
    const env = pickEnvNames(provider.env) ?? fromOpencodeV1ApiKey(provider.options?.apiKey);
    out[id] = {
      ...(provider.name !== undefined && { name: provider.name }),
      ...((provider.options?.baseURL ?? provider.api) !== undefined && {
        api: provider.options?.baseURL ?? provider.api,
      }),
      ...(env !== undefined && { env }),
      ...(provider.npm !== undefined && { npm: provider.npm }),
      ...(Object.keys(models).length > 0 && { models }),
    };
  }
  return out;
}

function fromOpencodeV2Providers(
  providers: Record<string, OpencodeV2Provider>,
): Record<string, RulesyncModelProvider> {
  const out: Record<string, RulesyncModelProvider> = {};
  for (const [id, provider] of Object.entries(providers)) {
    if (isPrototypePollutionKey(id)) continue;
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
      ...(provider.settings?.baseURL !== undefined && { api: provider.settings.baseURL }),
      ...(env !== undefined && { env }),
      ...(npm !== undefined && { npm }),
      ...(Object.keys(models).length > 0 && { models }),
    };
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

  constructor(params: ConstructorParameters<typeof ToolModels>[0]) {
    super(params);
    if (params.validate) {
      const result = this.validate();
      if (!result.success) throw result.error;
    }
    // Without validation (e.g. the deletion stub) a shape this feature does
    // not recognize reads as "no models content" instead of failing.
    const parsed = OpencodeModelsConfigSchema.safeParse(parseJsonc(this.fileContent || "{}"));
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

    const { providers, default: defaultValue } = forTargetModelConfig({
      config: rulesyncModels.getJson(),
      toolTarget: this.layout.toolTarget === "opencodev1" ? "opencodev1" : "opencode",
    });

    // Each generation writes one provider map and retracts the other, so a
    // map left over from the other generation (or written by hand) cannot
    // shadow or mix with the generated entries: OpenCode 2.x reads both maps,
    // and OpenCode 1.x ignores the V2 one.
    const patch =
      this.layout.configVersion === "v2"
        ? { providers: undefinedWhenEmpty(toOpencodeV2Providers(providers)), provider: undefined }
        : { provider: undefinedWhenEmpty(toOpencodeV1Providers(providers)), providers: undefined };
    const model = toOpencodeDefault(defaultValue);
    // Keyed by the base settable paths: a resolved `.jsonc` twin shares the
    // `.json` ownership declaration.
    const fileKey = sharedConfigFileKey(basePaths);
    const filePath = join(outputRoot, basePaths.relativeDirPath, relativeFilePath);

    // A key this run actually retracts from the root config (it was there and
    // is now removed) is reported as a whole when an overlay sets it again,
    // since the overlay brings back exactly what the retraction removed.
    const existingRoot = parseSharedConfigFile({
      fileKey,
      fileContent: fileContent ?? "",
      filePath,
    });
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
   * accepts either); a V2 entry wins over a V1 entry with the same id.
   */
  toRulesyncModels(): RulesyncModels {
    const defaultValue = fromOpencodeDefault(this.json.model);
    return this.toRulesyncModelsDefault({
      json: {
        providers: {
          ...fromOpencodeV1Providers(this.json.provider ?? {}),
          ...fromOpencodeV2Providers(this.json.providers ?? {}),
        },
        ...(defaultValue !== undefined && { default: defaultValue }),
      },
    });
  }

  validate(): ValidationResult {
    const result = OpencodeModelsConfigSchema.safeParse(parseJsonc(this.fileContent || "{}"));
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
