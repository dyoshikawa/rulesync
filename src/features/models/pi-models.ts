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

import { z } from "zod/mini";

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
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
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

const PiCostSchema = z.looseObject({
  input: z.optional(z.number()),
  output: z.optional(z.number()),
  cacheRead: z.optional(z.number()),
  cacheWrite: z.optional(z.number()),
});

const PiModelSchema = z.looseObject({
  id: z.optional(z.string()),
  name: z.optional(z.string()),
  reasoning: z.optional(z.boolean()),
  input: z.optional(z.array(z.string())),
  contextWindow: z.optional(z.number()),
  maxTokens: z.optional(z.number()),
  cost: z.optional(PiCostSchema),
});

const PiProviderSchema = z.looseObject({
  name: z.optional(z.string()),
  baseUrl: z.optional(z.string()),
  apiKey: z.optional(z.string()),
  api: z.optional(z.string()),
  models: z.optional(z.array(PiModelSchema)),
});

// Loose so `$schema` and any other key survive untouched.
const PiModelsConfigSchema = z.looseObject({
  providers: z.optional(z.record(z.string(), PiProviderSchema)),
});

const PiSettingsSchema = z.looseObject({
  defaultProvider: z.optional(z.unknown()),
  defaultModel: z.optional(z.unknown()),
});

type PiModel = z.infer<typeof PiModelSchema>;
type PiProvider = z.infer<typeof PiProviderSchema>;
type PiModelsConfig = z.infer<typeof PiModelsConfigSchema>;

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

// Pi's model `input` takes text and images only.
const PI_INPUT_MODALITIES = ["text", "image"] as const;
type PiInputModality = (typeof PI_INPUT_MODALITIES)[number];
const isPiInputModality = (value: string): value is PiInputModality =>
  (PI_INPUT_MODALITIES as readonly string[]).includes(value);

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
function toPiCost(cost: RulesyncModel["cost"]): z.infer<typeof PiCostSchema> | undefined {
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
    ...(model.name !== undefined && { name: model.name }),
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
    const models: PiModel[] = [];
    for (const [modelKey, model] of Object.entries(provider.models ?? {})) {
      if (isPrototypePollutionKey(modelKey)) continue;
      models.push(toPiModel(model));
    }
    const api = provider.npm === undefined ? undefined : PI_API_BY_NPM[provider.npm];
    if (provider.npm !== undefined && api === undefined) {
      logger?.warn(
        `Pi models: provider "${id}" uses the package "${provider.npm}", which has no Pi \`api\` equivalent, so no \`api\` is written for it. Pi needs one for a provider it does not ship.`,
      );
    }
    const apiKey = toPiApiKey(provider.env);
    out[id] = {
      ...(provider.name !== undefined && { name: provider.name }),
      ...(provider.api !== undefined && { baseUrl: provider.api }),
      ...(api !== undefined && { api }),
      ...(apiKey !== undefined && { apiKey }),
      ...(models.length > 0 && { models }),
    };
  }
  return out;
}

function fromPiProviders(
  providers: Record<string, PiProvider>,
): Record<string, RulesyncModelProvider> {
  const out: Record<string, RulesyncModelProvider> = {};
  for (const [id, provider] of Object.entries(providers)) {
    // Tool files are untrusted input: `out[id] = ...` on `__proto__` would
    // set the prototype instead of an entry.
    if (isPrototypePollutionKey(id)) continue;
    const models: Record<string, RulesyncModel> = {};
    for (const model of provider.models ?? []) {
      if (model.id === undefined || model.id === "" || isPrototypePollutionKey(model.id)) continue;
      models[model.id] = fromPiModel({ ...model, id: model.id });
    }
    // A literal `apiKey` or a `!command` is never imported; only a `$VAR` or
    // `${VAR}` reference is.
    const env = fromPiApiKey(provider.apiKey);
    const npm = provider.api === undefined ? undefined : NPM_BY_PI_API[provider.api];
    out[id] = {
      ...(provider.name !== undefined && { name: provider.name }),
      ...(provider.baseUrl !== undefined && { api: provider.baseUrl }),
      ...(env !== undefined && { env }),
      ...(npm !== undefined && { npm }),
      ...(Object.keys(models).length > 0 && { models }),
    };
  }
  return out;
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
  return { defaultProvider: defaultValue.provider, defaultModel: model?.id ?? defaultValue.model };
}

function fromPiDefault(settings: z.infer<typeof PiSettingsSchema>): ModelsDefault | undefined {
  const { defaultProvider, defaultModel } = settings;
  if (typeof defaultProvider !== "string" || typeof defaultModel !== "string") return undefined;
  const candidate = { provider: defaultProvider, model: defaultModel };
  return ModelsDefaultSchema.safeParse(candidate).success ? candidate : undefined;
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

  constructor(
    params: ConstructorParameters<typeof ToolModels>[0] & { defaultValue?: ModelsDefault },
  ) {
    super(params);
    if (params.validate) {
      const result = this.validate();
      if (!result.success) throw result.error;
    }
    // Without validation (e.g. the deletion stub) a shape this feature does
    // not recognize reads as "no models content" instead of failing.
    const parsed = PiModelsConfigSchema.safeParse(parseJsonc(this.fileContent || "{}"));
    this.json = parsed.success ? parsed.data : {};
    this.defaultValue = params.defaultValue;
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
      const parsed = PiSettingsSchema.safeParse(parseJsonc(content));
      return parsed.success ? fromPiDefault(parsed.data) : undefined;
    } catch {
      return undefined;
    }
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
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
        patch: { providers: toPiProviders({ providers, logger }) },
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
  static async getAuxiliaryFiles({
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
    return this.toRulesyncModelsDefault({
      json: {
        providers: fromPiProviders(this.json.providers ?? {}),
        ...(this.defaultValue !== undefined && { default: this.defaultValue }),
      },
    });
  }

  validate(): ValidationResult {
    const result = PiModelsConfigSchema.safeParse(parseJsonc(this.fileContent || "{}"));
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
