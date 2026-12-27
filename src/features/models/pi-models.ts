// Pi mapping for the `models` feature: the models.dev-shaped source is written
// into Pi's custom provider file (`~/.pi/agent/models.json`), and the default
// into Pi's global settings (`defaultProvider` / `defaultModel`). Pi reads
// custom providers from its agent directory only, so this target is
// global-only. A credential is only ever an environment variable reference
// (`${VAR}`), never a literal key.
//
// @see https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md
// @see https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models-configuration.md
// @see https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/settings.md
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  PI_AGENT_DIR_PATH,
  PI_MODELS_FILE_NAME,
  PI_SETTINGS_FILE_NAME,
} from "../../constants/pi-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import type { ValidationResult } from "../../types/ai-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { parseJsonc } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isRecord } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
import {
  defaultUnlessSkipped,
  isImportableBaseUrl,
  type ToolEnvReference,
} from "./import-url-guard.js";
import {
  forTargetModelConfig,
  type ModelsDefault,
  ModelsDefaultSchema,
  type RulesyncModel,
  type RulesyncModelProvider,
  type RulesyncModels,
} from "./rulesync-models.js";
import {
  ToolModels,
  type ToolModelsForDeletionParams,
  type ToolModelsFromFileParams,
  type ToolModelsFromRulesyncModelsParams,
  type ToolModelsSettablePaths,
} from "./tool-models.js";

const PiCostSchema = v.looseObject({
  input: v.optional(v.number()),
  output: v.optional(v.number()),
  cacheRead: v.optional(v.number()),
  cacheWrite: v.optional(v.number()),
});

const PiModelSchema = v.looseObject({
  // What the entry is for; absent means a chat model (Pi v1.11.0+).
  type: v.optional(v.string()),
  id: v.optional(v.string()),
  name: v.optional(v.string()),
  reasoning: v.optional(v.boolean()),
  input: v.optional(v.array(v.string())),
  contextWindow: v.optional(v.number()),
  maxTokens: v.optional(v.number()),
  cost: v.optional(PiCostSchema),
});

const PiProviderSchema = v.looseObject({
  name: v.optional(v.string()),
  baseUrl: v.optional(v.string()),
  apiKey: v.optional(v.string()),
  api: v.optional(v.string()),
  models: v.optional(v.array(PiModelSchema)),
});

// Loose so `$schema` and any other key survive untouched.
const PiModelsConfigSchema = v.looseObject({
  providers: v.optional(v.record(v.string(), PiProviderSchema)),
});

const PiSettingsSchema = v.looseObject({
  defaultProvider: v.optional(v.unknown()),
  defaultModel: v.optional(v.unknown()),
});

type PiModel = v.InferOutput<typeof PiModelSchema>;
type PiProvider = v.InferOutput<typeof PiProviderSchema>;
type PiModelsConfig = v.InferOutput<typeof PiModelsConfigSchema>;

/**
 * The AI SDK provider package (models.dev `npm`) for each Pi `api`. Pi needs an
 * `api` for a provider it does not ship, and these are the APIs whose models.dev
 * package speaks the same protocol with only a base URL and a key. Packages that
 * need other credentials (Bedrock, Vertex, Azure) are not mapped.
 */
const PI_API_BY_NPM: Readonly<Record<string, string>> = {
  "@ai-sdk/openai-compatible": "openai-completions",
  "@ai-sdk/openai": "openai-responses",
  "@ai-sdk/anthropic": "anthropic-messages",
  "@ai-sdk/google": "google-generative-ai",
  "@ai-sdk/mistral": "mistral-conversations",
};

const NPM_BY_PI_API: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(PI_API_BY_NPM).map(([npm, api]) => [api, npm]),
);

// Pi resolves both `$VAR` and `${VAR}` in `apiKey`; only a reference that is
// nothing but one variable is imported.
const PI_ENV_REFERENCE_PATTERNS = [
  /^\$([A-Za-z_][A-Za-z0-9_]*)$/,
  /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/,
] as const;

// Pi's bare `$VAR`, taken as a query value of an imported `baseUrl` as a
// `${VAR}` is: it names a variable, not a key.
const PI_ENV_REFERENCE: ToolEnvReference = {
  pattern: PI_ENV_REFERENCE_PATTERNS[0],
  form: "$VAR",
};

// Pi's model `input` takes text and images only.
const PI_INPUT_MODALITIES = ["text", "image"] as const;
type PiInputModality = (typeof PI_INPUT_MODALITIES)[number];
const isPiInputModality = (value: string): value is PiInputModality =>
  (PI_INPUT_MODALITIES as readonly string[]).includes(value);

/**
 * Provider keys for image and decision models. Rulesync has no slot for them,
 * and they never apply to the chat models it writes, so generate keeps them.
 */
const PI_NON_CHAT_OVERRIDE_KEYS = ["imageModelOverrides", "classifierModelOverrides"] as const;

/**
 * Whether a `models` entry is something other than a chat model (`image` or
 * `classifier`). Such an entry needs an `api` of its own and may share its `id`
 * with a chat model, so it is a different model that Rulesync does not map.
 *
 * @see https://github.com/earendil-works/pi/blob/v1.11.0/packages/coding-agent/docs/models.md#declare-decision-and-image-models
 */
const isNonChatPiModel = (model: Record<string, unknown>): boolean =>
  model.type !== undefined && model.type !== "chat";

const isPositiveInteger = (value: number | undefined): value is number =>
  value !== undefined && Number.isSafeInteger(value) && value > 0;

/** The first `env` name becomes Pi's `${VAR}` `apiKey`. */
function toPiApiKey(env: string[] | undefined): string | undefined {
  const name = env?.[0];
  return name ? `\${${name}}` : undefined;
}

function fromPiApiKey(apiKey: string | undefined): string[] | undefined {
  if (!apiKey) return undefined;
  const trimmed = apiKey.trim();
  for (const pattern of PI_ENV_REFERENCE_PATTERNS) {
    const name = pattern.exec(trimmed)?.[1];
    if (name) return [name];
  }
  return undefined;
}

/** Pi requires all four prices in a model's `cost`. */
function toPiCost(cost: RulesyncModel["cost"]): v.InferOutput<typeof PiCostSchema> | undefined {
  if (
    cost?.input === undefined ||
    cost.output === undefined ||
    cost.cache_read === undefined ||
    cost.cache_write === undefined
  ) {
    return undefined;
  }
  return {
    input: cost.input,
    output: cost.output,
    cacheRead: cost.cache_read,
    cacheWrite: cost.cache_write,
  };
}

function fromPiCost(cost: PiModel["cost"]): RulesyncModel["cost"] {
  if (
    cost?.input === undefined ||
    cost.output === undefined ||
    cost.cacheRead === undefined ||
    cost.cacheWrite === undefined
  ) {
    return undefined;
  }
  return {
    input: cost.input,
    output: cost.output,
    cache_read: cost.cacheRead,
    cache_write: cost.cacheWrite,
  };
}

function toPiModel(model: RulesyncModel): PiModel {
  const input = model.modalities?.input?.filter(isPiInputModality);
  const cost = toPiCost(model.cost);
  return {
    id: model.id,
    ...(model.name !== undefined && model.name !== "" && { name: model.name }),
    ...(model.reasoning !== undefined && { reasoning: model.reasoning }),
    ...(input !== undefined && input.length > 0 && { input }),
    ...(isPositiveInteger(model.limit?.context) && { contextWindow: model.limit.context }),
    ...(isPositiveInteger(model.limit?.output) && { maxTokens: model.limit.output }),
    ...(cost !== undefined && { cost }),
  };
}

function fromPiModel(model: PiModel & { id: string }): RulesyncModel {
  const input = model.input?.filter(isPiInputModality);
  const limit = {
    ...(isPositiveInteger(model.contextWindow) && { context: model.contextWindow }),
    ...(isPositiveInteger(model.maxTokens) && { output: model.maxTokens }),
  };
  const cost = fromPiCost(model.cost);
  return {
    id: model.id,
    ...(model.name !== undefined && { name: model.name }),
    ...(model.reasoning !== undefined && { reasoning: model.reasoning }),
    ...(input !== undefined && input.length > 0 && { modalities: { input } }),
    ...(Object.keys(limit).length > 0 && { limit }),
    ...(cost !== undefined && { cost }),
  };
}

function toPiModels({
  providerId,
  models,
  logger,
}: {
  providerId: string;
  models: RulesyncModelProvider["models"];
  logger?: Logger;
}): PiModel[] {
  const out: PiModel[] = [];
  for (const [modelKey, model] of Object.entries(models ?? {})) {
    if (isPrototypePollutionKey(modelKey)) continue;
    // Pi rejects the whole models.json over one empty string (`minLength: 1`).
    if (model.id === "") {
      logger?.warn(
        `Pi models: skipping model "${modelKey}" of provider "${providerId}": its id is empty.`,
      );
      continue;
    }
    // `type` is not a models.dev field, but it passes the loose source schema.
    if (isNonChatPiModel(model)) {
      logger?.warn(
        `Pi models: skipping model "${modelKey}" of provider "${providerId}": Rulesync writes chat models only, and its type is ${JSON.stringify(model.type)}. Declare it in ~/.pi/agent/models.json, where generate keeps it.`,
      );
      continue;
    }
    out.push(toPiModel(model));
  }
  return out;
}

function toPiApi({
  providerId,
  npm,
  logger,
}: {
  providerId: string;
  npm: string | undefined;
  logger?: Logger;
}): string | undefined {
  if (npm === undefined) return undefined;
  const api = PI_API_BY_NPM[npm];
  if (api === undefined) {
    logger?.warn(
      `Pi models: provider "${providerId}" uses the package "${npm}", which has no Pi \`api\` equivalent, so no \`api\` is written for it. Pi needs one for a provider it does not ship.`,
    );
  }
  return api;
}

function toPiProvider({
  id,
  provider,
  logger,
}: {
  id: string;
  provider: RulesyncModelProvider;
  logger?: Logger;
}): PiProvider | undefined {
  const models = toPiModels({ providerId: id, models: provider.models, logger });
  const api = toPiApi({ providerId: id, npm: provider.npm, logger });
  const baseUrl = provider.api === "" ? undefined : provider.api;
  const apiKey = toPiApiKey(provider.env);
  // Pi rejects a provider entry that sets none of these.
  if (baseUrl === undefined && apiKey === undefined && models.length === 0) {
    logger?.warn(
      `Pi models: skipping provider "${id}": it has no base URL (\`api\`), no \`env\` and no models, so Pi would reject it.`,
    );
    return undefined;
  }
  if (models.length > 0 && (baseUrl === undefined || api === undefined)) {
    logger?.warn(
      `Pi models: provider "${id}" declares models without ${baseUrl === undefined ? "a base URL (`api`)" : "an `npm` package Pi maps to an `api`"}; Pi accepts that only for a provider it ships.`,
    );
  }
  return {
    ...(provider.name !== undefined && provider.name !== "" && { name: provider.name }),
    ...(baseUrl !== undefined && { baseUrl }),
    ...(api !== undefined && { api }),
    ...(apiKey !== undefined && { apiKey }),
    ...(models.length > 0 && { models }),
  };
}

export function toPiProviders({
  providers,
  logger,
}: {
  providers: Record<string, RulesyncModelProvider>;
  logger?: Logger;
}): Record<string, PiProvider> {
  const out: Record<string, PiProvider> = {};
  for (const [id, provider] of Object.entries(providers)) {
    if (isPrototypePollutionKey(id)) continue;
    const entry = toPiProvider({ id, provider, logger });
    if (entry) out[id] = entry;
  }
  return out;
}

function fromPiModels({
  providerId,
  models,
  logger,
}: {
  providerId: string;
  models: PiModel[] | undefined;
  logger?: Logger;
}): Record<string, RulesyncModel> {
  const skipped = (models ?? []).filter(isNonChatPiModel);
  if (skipped.length > 0) {
    logger?.warn(
      `Pi models: not importing the non-chat model(s) of provider "${providerId}", which Rulesync cannot represent: ${skipped.map((model) => `${JSON.stringify(model.id ?? "")} (${JSON.stringify(model.type)})`).join(", ")}. Generate keeps them in ~/.pi/agent/models.json.`,
    );
  }
  const out: Record<string, RulesyncModel> = {};
  for (const model of models ?? []) {
    if (isNonChatPiModel(model)) continue;
    if (model.id === undefined || model.id === "" || isPrototypePollutionKey(model.id)) continue;
    out[model.id] = fromPiModel({ ...model, id: model.id });
  }
  return out;
}

function fromPiProvider({
  id,
  provider,
  skippedProviderIds,
  logger,
}: {
  id: string;
  provider: PiProvider;
  skippedProviderIds?: Set<string>;
  logger?: Logger;
}): RulesyncModelProvider | undefined {
  if (
    provider.baseUrl !== undefined &&
    !isImportableBaseUrl({
      label: "Pi models",
      providerId: id,
      field: "baseUrl",
      baseUrl: provider.baseUrl,
      toolEnvReference: PI_ENV_REFERENCE,
      skippedProviderIds,
      logger,
    })
  ) {
    return undefined;
  }
  const models = fromPiModels({ providerId: id, models: provider.models, logger });
  // A literal `apiKey` or a `!command` is never imported; only a `$VAR` or
  // `${VAR}` reference is.
  const env = fromPiApiKey(provider.apiKey);
  if (provider.apiKey !== undefined && env === undefined) {
    logger?.warn(
      `Pi models: the \`apiKey\` of provider "${id}" is not a \`$VAR\` or \`\${VAR}\` reference, so it is not imported. Set it as an \`env\` name in .rulesync/models.jsonc.`,
    );
  }
  const npm = provider.api === undefined ? undefined : NPM_BY_PI_API[provider.api];
  if (provider.api !== undefined && npm === undefined) {
    logger?.warn(
      `Pi models: the \`api\` "${provider.api}" of provider "${id}" has no models.dev \`npm\` equivalent, so it is not imported.`,
    );
  }
  const hasModels = Object.keys(models).length > 0;
  // An entry left with nothing Pi accepts would be rejected when generated
  // back, so it is not imported.
  if (provider.baseUrl === undefined && env === undefined && !hasModels) {
    logger?.warn(
      `Pi models: provider "${id}" has nothing Rulesync can import (no base URL, env reference or models), so it is skipped.`,
    );
    return undefined;
  }
  return {
    ...(provider.name !== undefined && { name: provider.name }),
    ...(provider.baseUrl !== undefined && { api: provider.baseUrl }),
    ...(env !== undefined && { env }),
    ...(npm !== undefined && { npm }),
    ...(hasModels && { models }),
  };
}

function fromPiProviders({
  providers,
  skippedProviderIds,
  logger,
}: {
  providers: Record<string, PiProvider>;
  skippedProviderIds?: Set<string>;
  logger?: Logger;
}): Record<string, RulesyncModelProvider> {
  const out: Record<string, RulesyncModelProvider> = {};
  for (const [id, provider] of Object.entries(providers)) {
    // Tool files are untrusted input: `out[id] = ...` on `__proto__` would
    // set the prototype instead of an entry.
    if (isPrototypePollutionKey(id)) continue;
    const entry = fromPiProvider({ id, provider, skippedProviderIds, logger });
    if (entry) out[id] = entry;
  }
  return out;
}

/**
 * The `providers` map of an existing models.json. Loose on purpose: an entry
 * that fails the mapping schema is replaced too, so it must still be reported.
 */
function readExistingPiProviders(existingContent: string): Record<string, unknown> {
  if (existingContent.trim() === "") return {};
  try {
    const parsed: unknown = parseJsonc(existingContent);
    return isRecord(parsed) && isRecord(parsed.providers) ? parsed.providers : {};
  } catch {
    // The gateway reports an unparseable file itself.
    return {};
  }
}

const nonChatModelsOf = (provider: Record<string, unknown>): Record<string, unknown>[] =>
  Array.isArray(provider.models)
    ? provider.models.filter((model) => isRecord(model) && isNonChatPiModel(model))
    : [];

/**
 * Carries the image and decision models of an existing models.json, and the
 * overrides for them, over to the generated providers: Rulesync cannot express
 * them, so they are always hand-written. A provider the source does not
 * declare is normally removed; one that holds such entries stays and loses
 * only its chat `models`, because those entries need its URL and credentials.
 */
function withNonChatEntries({
  existing,
  generated,
}: {
  existing: Record<string, unknown>;
  generated: Record<string, PiProvider>;
}): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = { ...generated };
  for (const [id, provider] of Object.entries(existing)) {
    if (isPrototypePollutionKey(id) || !isRecord(provider)) continue;
    const nonChatModels = nonChatModelsOf(provider);
    const overrides = Object.fromEntries(
      PI_NON_CHAT_OVERRIDE_KEYS.filter((key) => provider[key] !== undefined).map((key) => [
        key,
        provider[key],
      ]),
    );
    if (nonChatModels.length === 0 && Object.keys(overrides).length === 0) continue;
    const generatedProvider = Object.hasOwn(generated, id) ? generated[id] : undefined;
    const { models: _models, ...existingFields } = provider;
    const models = [...(generatedProvider?.models ?? []), ...nonChatModels];
    out[id] = {
      ...(generatedProvider ?? existingFields),
      ...(models.length > 0 && { models }),
      ...overrides,
    };
  }
  return out;
}

/**
 * Warns about the providers a write removes or changes in an existing
 * models.json: apart from image and decision models (see
 * {@link withNonChatEntries}) Rulesync owns `providers` outright, so
 * hand-written entries (or fields it has no slot for, such as `headers` or
 * `modelOverrides`) do not survive.
 */
function warnReplacedPiProviders({
  existing,
  declaredIds,
  written,
  logger,
}: {
  existing: Record<string, unknown>;
  /** Providers the source declares, as opposed to ones only carried over. */
  declaredIds: ReadonlySet<string>;
  written: Record<string, Record<string, unknown>>;
  logger?: Logger;
}): void {
  const removed = Object.keys(existing).filter((id) => !Object.hasOwn(written, id));
  const changed = Object.keys(existing).filter(
    (id) => Object.hasOwn(written, id) && !isDeepStrictEqual(existing[id], written[id]),
  );
  const replaced = changed.filter((id) => declaredIds.has(id));
  const reduced = changed.filter((id) => !declaredIds.has(id));
  if (removed.length > 0) {
    logger?.warn(
      `Pi models: removing provider(s) not in .rulesync/models.jsonc from ~/.pi/agent/models.json: ${removed.join(", ")}.`,
    );
  }
  if (reduced.length > 0) {
    logger?.warn(
      `Pi models: removing the chat models of provider(s) not in .rulesync/models.jsonc from ~/.pi/agent/models.json (the rest is kept for their image and decision models): ${reduced.join(", ")}.`,
    );
  }
  if (replaced.length > 0) {
    logger?.warn(
      `Pi models: replacing provider(s) in ~/.pi/agent/models.json with the generated entries (fields Rulesync has no slot for are dropped, except image and decision models): ${replaced.join(", ")}.`,
    );
  }
}

/**
 * The default `provider` + `model` pair as Pi's `defaultProvider` /
 * `defaultModel`. Pi's `defaultModel` is a model ID, so a model key declared
 * under the provider in the source is resolved to that model's `id`.
 */
export function toPiDefault({
  defaultValue,
  providers,
}: {
  defaultValue: ModelsDefault;
  providers: Record<string, RulesyncModelProvider>;
}): { defaultProvider: string; defaultModel: string } {
  const declared = Object.hasOwn(providers, defaultValue.provider)
    ? providers[defaultValue.provider]?.models
    : undefined;
  const model =
    declared && Object.hasOwn(declared, defaultValue.model)
      ? declared[defaultValue.model]
      : undefined;
  return { defaultProvider: defaultValue.provider, defaultModel: model?.id || defaultValue.model };
}

function fromPiDefault(
  settings: v.InferOutput<typeof PiSettingsSchema>,
): ModelsDefault | undefined {
  const { defaultProvider, defaultModel } = settings;
  if (typeof defaultProvider !== "string" || typeof defaultModel !== "string") return undefined;
  const candidate = { provider: defaultProvider, model: defaultModel };
  return v.safeParse(ModelsDefaultSchema, candidate).success ? candidate : undefined;
}

const piSettingsPaths = (): SharedWritePath => ({
  relativeDirPath: PI_AGENT_DIR_PATH,
  relativeFilePath: PI_SETTINGS_FILE_NAME,
});

/**
 * Pi's global `settings.json`, written by the models feature only to set the
 * startup default (`defaultProvider` / `defaultModel`). It carries every other
 * Pi setting, so it is never deleted.
 */
export class PiModelsSettings extends ToolFile {
  override isDeletable(): boolean {
    return false;
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }
}

/**
 * Models generator for **Pi**. It writes the `providers` map of
 * `~/.pi/agent/models.json` and, when the source declares a default, Pi's
 * startup default in `~/.pi/agent/settings.json`.
 */
export class PiModels extends ToolModels {
  private readonly json: PiModelsConfig;
  private readonly defaultValue: ModelsDefault | undefined;
  private readonly logger: Logger | undefined;

  constructor(
    params: ConstructorParameters<typeof ToolModels>[0] & {
      defaultValue?: ModelsDefault;
      logger?: Logger;
    },
  ) {
    super(params);
    if (params.validate) {
      const result = this.validate();
      if (!result.success) throw result.error;
    }
    // Without validation (e.g. the deletion stub) a shape this feature does
    // not recognize reads as "no models content" instead of failing.
    const parsed = v.safeParse(PiModelsConfigSchema, parseJsonc(this.fileContent || "{}"));
    this.json = parsed.success ? parsed.data : {};
    this.defaultValue = params.defaultValue;
    this.logger = params.logger;
  }

  /** models.json may carry providers and overrides Pi users add by hand. */
  override isDeletable(): boolean {
    return false;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolModelsSettablePaths {
    return { relativeDirPath: PI_AGENT_DIR_PATH, relativeFilePath: PI_MODELS_FILE_NAME };
  }

  /** The default model lives in Pi's global settings file. */
  static getExtraSharedWritePaths(): SharedWritePath[] {
    return [piSettingsPaths()];
  }

  private static async readDefault(outputRoot: string): Promise<ModelsDefault | undefined> {
    const paths = piSettingsPaths();
    const content = await readFileContentOrNull(
      join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
    );
    if (!content) return undefined;
    try {
      const parsed = v.safeParse(PiSettingsSchema, parseJsonc(content));
      return parsed.success ? fromPiDefault(parsed.data) : undefined;
    } catch {
      return undefined;
    }
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolModelsFromFileParams): Promise<PiModels> {
    const paths = this.getSettablePaths();
    const fileContent = await readFileContentOrNull(
      join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
    );
    return new PiModels({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: fileContent ?? "{}",
      validate,
      global,
      defaultValue: await this.readDefault(outputRoot),
      logger,
    });
  }

  static async fromRulesyncModels({
    outputRoot = process.cwd(),
    rulesyncModels,
    validate = true,
    global = false,
    logger,
  }: ToolModelsFromRulesyncModelsParams): Promise<PiModels> {
    const paths = this.getSettablePaths();
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const { providers } = forTargetModelConfig({
      config: rulesyncModels.getJson(),
      toolTarget: "pi",
    });
    const generated = toPiProviders({ providers, logger });
    const existing = readExistingPiProviders(existingContent);
    const written = withNonChatEntries({ existing, generated });
    warnReplacedPiProviders({
      existing,
      declaredIds: new Set(Object.keys(generated)),
      written,
      logger,
    });
    return new PiModels({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      // Pi requires `providers`, so an empty map is written rather than
      // removing the key.
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "models",
        existingContent,
        patch: { providers: written },
        filePath,
        logger,
      }),
      validate,
      global,
    });
  }

  /**
   * The startup default, written into Pi's global settings only when the
   * source declares one: Pi itself saves a default there (`Ctrl+S` in
   * `/model`), so a file without a `default` leaves it alone.
   */
  static override async getAuxiliaryFiles({
    outputRoot = process.cwd(),
    rulesyncModels,
    logger,
  }: {
    outputRoot?: string;
    global?: boolean;
    rulesyncModels: RulesyncModels;
    logger?: Logger;
  }): Promise<ToolFile[]> {
    const { providers, default: defaultValue } = forTargetModelConfig({
      config: rulesyncModels.getJson(),
      toolTarget: "pi",
    });
    if (!defaultValue) return [];
    const paths = piSettingsPaths();
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    return [
      new PiModelsSettings({
        outputRoot,
        relativeDirPath: paths.relativeDirPath,
        relativeFilePath: paths.relativeFilePath,
        fileContent: applySharedConfigPatch({
          fileKey: sharedConfigFileKey(paths),
          feature: "models",
          existingContent: (await readFileContentOrNull(filePath)) ?? "",
          patch: toPiDefault({ defaultValue, providers }),
          filePath,
          logger,
        }),
      }),
    ];
  }

  hasModelsContent(): boolean {
    return Object.keys(this.json.providers ?? {}).length > 0 || this.defaultValue !== undefined;
  }

  toRulesyncModels(): RulesyncModels {
    const skippedProviderIds = new Set<string>();
    const providers = fromPiProviders({
      providers: this.json.providers ?? {},
      skippedProviderIds,
      logger: this.logger,
    });
    const defaultValue = defaultUnlessSkipped({
      label: "Pi models",
      defaultValue: this.defaultValue,
      skippedProviderIds,
      logger: this.logger,
    });
    return this.toRulesyncModelsDefault({
      json: { providers, ...(defaultValue !== undefined && { default: defaultValue }) },
    });
  }

  validate(): ValidationResult {
    const result = v.safeParse(PiModelsConfigSchema, parseJsonc(this.fileContent || "{}"));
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
  }: ToolModelsForDeletionParams): PiModels {
    return new PiModels({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
