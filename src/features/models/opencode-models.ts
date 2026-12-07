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
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import {
  applySharedConfigPatch,
  sharedConfigFileKey,
  undefinedWhenEmpty,
} from "../shared/shared-config-gateway.js";
import {
  forTargetModelConfig,
  type ModelsDefault,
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

const LimitSchema = z.looseObject({
  context: z.optional(z.number()),
  input: z.optional(z.number()),
  output: z.optional(z.number()),
});

const ModalitiesSchema = z.looseObject({
  input: z.optional(z.array(z.string())),
  output: z.optional(z.array(z.string())),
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
  modalities: z.optional(ModalitiesSchema),
});

const OpencodeV1ProviderSchema = z.looseObject({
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
      reasoning: z.optional(z.looseObject({ supported: z.optional(z.boolean()) })),
    }),
  ),
  limit: z.optional(LimitSchema),
});

const OpencodeV2ProviderSchema = z.looseObject({
  name: z.optional(z.string()),
  env: z.optional(z.array(z.string())),
  package: z.optional(z.string()),
  settings: z.optional(
    z.looseObject({
      baseURL: z.optional(z.string()),
    }),
  ),
  models: z.optional(z.record(z.string(), OpencodeV2ModelSchema)),
});

// Loose so every other OpenCode key survives untouched.
const OpencodeModelsConfigSchema = z.looseObject({
  provider: z.optional(z.record(z.string(), OpencodeV1ProviderSchema)),
  providers: z.optional(z.record(z.string(), OpencodeV2ProviderSchema)),
  model: z.optional(z.string()),
});

type OpencodeModelsConfig = z.infer<typeof OpencodeModelsConfigSchema>;
type OpencodeV1Provider = z.infer<typeof OpencodeV1ProviderSchema>;
type OpencodeV1Model = z.infer<typeof OpencodeV1ModelSchema>;
type OpencodeV2Provider = z.infer<typeof OpencodeV2ProviderSchema>;
type OpencodeV2Model = z.infer<typeof OpencodeV2ModelSchema>;

// AI SDK packages carry the `aisdk:` prefix in OpenCode V2's `package` field.
// @see https://opencode.ai/docs/migrate-v1/
const AISDK_PACKAGE_PREFIX = "aisdk:";
const AISDK_NPM_SCOPE = "@ai-sdk/";

// Matches OpenCode's `{env:VAR}` reference.
const OPENCODE_ENV_REFERENCE_PATTERN = /^\{env:([^}:]+)\}$/;

function pickLimit(limit: RulesyncModel["limit"]): z.infer<typeof LimitSchema> | undefined {
  if (!limit) return undefined;
  const picked = {
    ...(limit.context !== undefined && { context: limit.context }),
    ...(limit.input !== undefined && { input: limit.input }),
    ...(limit.output !== undefined && { output: limit.output }),
  };
  return Object.keys(picked).length > 0 ? picked : undefined;
}

function pickModalities(
  modalities: RulesyncModel["modalities"],
): z.infer<typeof ModalitiesSchema> | undefined {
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
  return npm.startsWith(AISDK_NPM_SCOPE) ? `${AISDK_PACKAGE_PREFIX}${npm}` : npm;
}

function fromOpencodeV2Package(pkg: string | undefined): string | undefined {
  if (pkg === undefined) return undefined;
  return pkg.startsWith(AISDK_PACKAGE_PREFIX) ? pkg.slice(AISDK_PACKAGE_PREFIX.length) : pkg;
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

/** Split on the first `/` only, so model ids containing `/` stay intact. */
function fromOpencodeDefault(model: string | undefined): ModelsDefault | undefined {
  if (!model) return undefined;
  // A variant suffix (`provider/model#variant`) has no models.dev equivalent.
  const withoutVariant = model.split("#")[0] ?? model;
  const slash = withoutVariant.indexOf("/");
  if (slash <= 0 || slash === withoutVariant.length - 1) return undefined;
  return { provider: withoutVariant.slice(0, slash), model: withoutVariant.slice(slash + 1) };
}

function toOpencodeV1Model(modelKey: string, model: RulesyncModel): OpencodeV1Model {
  const limit = pickLimit(model.limit);
  const modalities = pickModalities(model.modalities);
  return {
    // The map key is the id OpenCode shows; `id` is only needed when the id
    // sent to the provider differs from it.
    ...(model.id !== modelKey && { id: model.id }),
    ...(model.name !== undefined && { name: model.name }),
    ...(model.family !== undefined && { family: model.family }),
    ...(limit !== undefined && { limit }),
    ...(model.tool_call !== undefined && { tool_call: model.tool_call }),
    ...(model.reasoning !== undefined && { reasoning: model.reasoning }),
    ...(modalities !== undefined && { modalities }),
  };
}

function toOpencodeV2Model(modelKey: string, model: RulesyncModel): OpencodeV2Model {
  const limit = pickLimit(model.limit);
  const capabilities = {
    ...(model.tool_call !== undefined && { tools: model.tool_call }),
    ...(model.modalities?.input !== undefined && { input: model.modalities.input }),
    ...(model.modalities?.output !== undefined && { output: model.modalities.output }),
    ...(model.reasoning !== undefined && { reasoning: { supported: model.reasoning } }),
  };
  return {
    ...(model.id !== modelKey && { modelID: model.id }),
    ...(model.name !== undefined && { name: model.name }),
    ...(model.family !== undefined && { family: model.family }),
    ...(model.release_date !== undefined && { releaseDate: model.release_date }),
    ...(Object.keys(capabilities).length > 0 && { capabilities }),
    ...(limit !== undefined && { limit }),
  };
}

export function toOpencodeV1Providers(
  providers: Record<string, RulesyncModelProvider>,
): Record<string, OpencodeV1Provider> {
  const out: Record<string, OpencodeV1Provider> = {};
  for (const [id, provider] of Object.entries(providers)) {
    const models: Record<string, OpencodeV1Model> = {};
    for (const [modelKey, model] of Object.entries(provider.models ?? {})) {
      models[modelKey] = toOpencodeV1Model(modelKey, model);
    }
    const apiKey = toOpencodeV1ApiKey(provider.env);
    out[id] = {
      ...(provider.npm !== undefined && { npm: provider.npm }),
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
    const models: Record<string, OpencodeV2Model> = {};
    for (const [modelKey, model] of Object.entries(provider.models ?? {})) {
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
  const modalities = pickModalities(model.modalities);
  return {
    id: model.id ?? modelKey,
    ...(model.name !== undefined && { name: model.name }),
    ...(model.family !== undefined && { family: model.family }),
    ...(limit !== undefined && { limit }),
    ...(model.tool_call !== undefined && { tool_call: model.tool_call }),
    ...(model.reasoning !== undefined && { reasoning: model.reasoning }),
    ...(modalities !== undefined && { modalities }),
  };
}

function fromOpencodeV2Model(modelKey: string, model: OpencodeV2Model): RulesyncModel {
  const limit = pickLimit(model.limit);
  const capabilities = model.capabilities;
  const modalities = pickModalities({
    input: capabilities?.input,
    output: capabilities?.output,
  });
  return {
    id: model.modelID ?? modelKey,
    ...(model.name !== undefined && { name: model.name }),
    ...(model.family !== undefined && { family: model.family }),
    ...(model.releaseDate !== undefined && { release_date: model.releaseDate }),
    ...(limit !== undefined && { limit }),
    ...(capabilities?.tools !== undefined && { tool_call: capabilities.tools }),
    ...(capabilities?.reasoning?.supported !== undefined && {
      reasoning: capabilities.reasoning.supported,
    }),
    ...(modalities !== undefined && { modalities }),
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
    const env = provider.env ?? fromOpencodeV1ApiKey(provider.options?.apiKey);
    out[id] = {
      ...(provider.name !== undefined && { name: provider.name }),
      ...(provider.options?.baseURL !== undefined && { api: provider.options.baseURL }),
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
    out[id] = {
      ...(provider.name !== undefined && { name: provider.name }),
      ...(provider.settings?.baseURL !== undefined && { api: provider.settings.baseURL }),
      ...(provider.env !== undefined && { env: provider.env }),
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
    this.json = OpencodeModelsConfigSchema.parse(parseJsonc(this.fileContent || "{}"));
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

    const patch =
      this.layout.configVersion === "v2"
        ? { providers: undefinedWhenEmpty(toOpencodeV2Providers(providers)) }
        : { provider: undefinedWhenEmpty(toOpencodeV1Providers(providers)) };

    return new this({
      outputRoot,
      relativeDirPath: basePaths.relativeDirPath,
      relativeFilePath,
      // Keyed by the base settable paths: a resolved `.jsonc` twin shares the
      // `.json` ownership declaration. `model` is retracted when no default
      // is declared.
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(basePaths),
        feature: "models",
        existingContent: fileContent ?? "",
        patch: { ...patch, model: toOpencodeDefault(defaultValue) },
        filePath: join(outputRoot, basePaths.relativeDirPath, relativeFilePath),
        logger,
      }),
      validate,
      global,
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
