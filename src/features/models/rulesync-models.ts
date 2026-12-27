// Source schema for the `models` feature (`.rulesync/models.jsonc`), reusing
// models.dev field names verbatim.
import { join } from "node:path";

import {
  RULESYNC_MODELS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import {
  RulesyncFile,
  RulesyncFileFromFileParams,
  RulesyncFileParams,
} from "../../types/rulesync-file.js";
import { fileExistsStrict, readFileContent } from "../../utils/file.js";
import { droppedPollutionKeysError, parseJsoncReportingDroppedKeys } from "../../utils/jsonc.js";
import {
  getRulesyncSourceCandidates,
  RulesyncSourceNotFoundError,
  type RulesyncSourceSettablePaths,
} from "../../utils/rulesync-source-path.js";
import * as v from "../../utils/valibot.js";

// models.dev fields, reused verbatim. Unknown fields are stripped per tool.
// Value constraints follow models.dev (and OpenCode, which rejects values
// outside them): token limits are integers, modalities come from a fixed set,
// and release dates are `YYYY-MM` or `YYYY-MM-DD`.
const ModelsDevLimitSchema = v.looseObject({
  context: v.optional(v.pipe(v.number(), v.safeInteger())),
  input: v.optional(v.pipe(v.number(), v.safeInteger())),
  output: v.optional(v.pipe(v.number(), v.safeInteger())),
});

export const MODELS_DEV_MODALITIES = ["text", "audio", "image", "video", "pdf"] as const;

const ModelsDevModalitiesSchema = v.looseObject({
  input: v.optional(v.array(v.picklist(MODELS_DEV_MODALITIES))),
  output: v.optional(v.array(v.picklist(MODELS_DEV_MODALITIES))),
});

export const MODELS_DEV_RELEASE_DATE_PATTERN = /^\d{4}-\d{2}(-\d{2})?$/;

const EnvVarNameSchema = v.pipe(v.string(), v.regex(/^[A-Za-z_][A-Za-z0-9_]*$/));

const ModelsDevCostSchema = v.looseObject({
  input: v.optional(v.number()),
  output: v.optional(v.number()),
  cache_read: v.optional(v.number()),
  cache_write: v.optional(v.number()),
});

const RulesyncModelSchema = v.looseObject({
  id: v.string(),
  name: v.optional(v.string()),
  family: v.optional(v.string()),
  limit: v.optional(ModelsDevLimitSchema),
  tool_call: v.optional(v.boolean()),
  reasoning: v.optional(v.boolean()),
  attachment: v.optional(v.boolean()),
  modalities: v.optional(ModelsDevModalitiesSchema),
  temperature: v.optional(v.boolean()),
  open_weights: v.optional(v.boolean()),
  knowledge: v.optional(v.string()),
  release_date: v.optional(v.pipe(v.string(), v.regex(MODELS_DEV_RELEASE_DATE_PATTERN))),
  cost: v.optional(ModelsDevCostSchema),
});

const RulesyncModelProviderSchema = v.looseObject({
  name: v.optional(v.string()),
  // `api` is the OpenAI-compatible base URL, `env` the key's env vars.
  api: v.optional(v.string()),
  // Names of the environment variables holding the credential (never the
  // credential itself), so each must look like a variable name.
  env: v.optional(v.array(EnvVarNameSchema)),
  npm: v.optional(v.string()),
  doc: v.optional(v.string()),
  models: v.optional(v.record(v.string(), RulesyncModelSchema)),
});

// OpenCode joins these as `<provider>/<model>`, where the provider cannot
// contain `/` or `#` and `#` starts a variant.
export const ModelsDefaultSchema = v.object({
  provider: v.pipe(v.string(), v.regex(/^[^/#]+$/)),
  model: v.pipe(v.string(), v.regex(/^[^#]+$/)),
});

// Tool-scoped override block (preferred over a `targets` field):
// `{ "opencode": { default: {...}, providers: {...} } }`. A provider named in
// the block replaces the shared provider of the same id wholesale for that
// tool, and the block's `default` replaces the shared default.
function toolOverrideSchema<T extends v.GenericSchema>({ providerSchema }: { providerSchema: T }) {
  return v.looseObject({
    default: v.optional(ModelsDefaultSchema),
    providers: v.optional(v.record(v.string(), providerSchema)),
  });
}

const ModelsToolOverrideSchema = toolOverrideSchema({
  providerSchema: RulesyncModelProviderSchema,
});

// Goose's block also takes `dynamic_models` on a provider: whether Goose asks
// the endpoint for its model list instead of using the declared `models`.
// It is Goose-only, so it is read from this block and not from the shared
// providers.
const GooseModelProviderSchema = v.looseObject({
  ...RulesyncModelProviderSchema.entries,
  dynamic_models: v.optional(v.boolean()),
});

const GooseModelsToolOverrideSchema = toolOverrideSchema({
  providerSchema: GooseModelProviderSchema,
});

/** Tool targets that read a tool-scoped override block from the models file. */
export const MODELS_OVERRIDE_TOOL_TARGETS = [
  "factorydroid",
  "goose",
  "hermesagent",
  "junie",
  "opencode",
  "opencodev1",
  "pi",
  "qwencode",
] as const;
export type ModelsOverrideToolTarget = (typeof MODELS_OVERRIDE_TOOL_TARGETS)[number];

// OpenCode 2.x's block also takes `discovery` on a provider: OpenCode then
// reads the provider's models from its gateway's model list (v2.6.0+). It is
// OpenCode 2.x-only, so it is read from this block and not from the shared
// providers. `path` is a URL path on the base URL's host, as OpenCode checks
// it (no other host, no `\` and no whitespace). `null` removes a `discovery`
// already in the tool config, which generate otherwise keeps.
// @see https://opencode.ai/docs/providers/#gateway-model-discovery
const OPENCODE_DISCOVERY_FORMATS = ["openai", "openrouter", "litellm"] as const;

export const OpencodeDiscoverySchema = v.looseObject({
  format: v.picklist(OPENCODE_DISCOVERY_FORMATS),
  path: v.optional(v.pipe(v.string(), v.regex(/^\/(?![/\\])[^\\\s]*$/u))),
});

const OpencodeModelProviderSchema = v.looseObject({
  ...RulesyncModelProviderSchema.entries,
  discovery: v.optional(v.nullable(OpencodeDiscoverySchema)),
});

const OpencodeModelsToolOverrideSchema = toolOverrideSchema({
  providerSchema: OpencodeModelProviderSchema,
});

export type OpencodeDiscovery = v.InferOutput<typeof OpencodeDiscoverySchema>;
export type OpencodeModelProvider = v.InferOutput<typeof OpencodeModelProviderSchema>;

export const RulesyncModelsFileSchema = v.looseObject({
  $schema: v.optional(v.string()),
  providers: v.record(v.string(), RulesyncModelProviderSchema),
  default: v.optional(ModelsDefaultSchema),
  factorydroid: v.optional(ModelsToolOverrideSchema),
  goose: v.optional(GooseModelsToolOverrideSchema),
  hermesagent: v.optional(ModelsToolOverrideSchema),
  junie: v.optional(ModelsToolOverrideSchema),
  opencode: v.optional(OpencodeModelsToolOverrideSchema),
  opencodev1: v.optional(ModelsToolOverrideSchema),
  pi: v.optional(ModelsToolOverrideSchema),
  qwencode: v.optional(ModelsToolOverrideSchema),
});

export type RulesyncModel = v.InferOutput<typeof RulesyncModelSchema>;
export type RulesyncModelProvider = v.InferOutput<typeof RulesyncModelProviderSchema>;
export type GooseModelProvider = v.InferOutput<typeof GooseModelProviderSchema>;
export type RulesyncModelsFile = v.InferOutput<typeof RulesyncModelsFileSchema>;
export type ModelsDefault = v.InferOutput<typeof ModelsDefaultSchema>;

export type RulesyncModelsParams = RulesyncFileParams;

export type RulesyncModelsFromFileParams = Pick<
  RulesyncFileFromFileParams,
  "outputRoot" | "validate" | "relativeDirPath"
>;

export type RulesyncModelsSettablePaths = RulesyncSourceSettablePaths;

export class RulesyncModels extends RulesyncFile {
  private readonly json: RulesyncModelsFile;
  /** Pollution keys the parser removed; reported so nothing vanishes silently. */
  private readonly droppedKeys: readonly string[];

  constructor(params: RulesyncModelsParams) {
    super(params);

    const { value, droppedKeys } = parseJsoncReportingDroppedKeys({ content: this.fileContent });
    this.json = value as RulesyncModelsFile;
    this.droppedKeys = droppedKeys;

    if (params.validate) {
      const result = this.validate();
      if (!result.success) {
        throw result.error;
      }
    }
  }

  static getSettablePaths(): RulesyncModelsSettablePaths {
    return {
      recommended: {
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_MODELS_FILE_NAME,
      },
      legacy: [],
    };
  }

  validate(): ValidationResult {
    if (this.droppedKeys.length > 0) {
      return {
        success: false,
        error: droppedPollutionKeysError({
          sourcePath: this.getRelativePathFromCwd(),
          droppedKeys: this.droppedKeys,
        }),
      };
    }
    const result = v.safeParse(RulesyncModelsFileSchema, this.json);
    if (!result.success) {
      return { success: false, error: result.error };
    }
    return { success: true, error: null };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    validate = true,
  }: RulesyncModelsFromFileParams): Promise<RulesyncModels> {
    const paths = this.getSettablePaths();
    const overrideDirPath = relativeDirPath;

    for (const candidate of getRulesyncSourceCandidates({ paths })) {
      const candidateDirPath = overrideDirPath ?? candidate.relativeDirPath;
      const filePath = join(outputRoot, candidateDirPath, candidate.relativeFilePath);

      if (!(await fileExistsStrict(filePath))) {
        continue;
      }

      const fileContent = await readFileContent(filePath);
      return new RulesyncModels({
        outputRoot,
        relativeDirPath: candidateDirPath,
        relativeFilePath: candidate.relativeFilePath,
        fileContent,
        validate,
      });
    }

    const fallbackDirPath = overrideDirPath ?? paths.recommended.relativeDirPath;
    throw new RulesyncSourceNotFoundError(
      `No ${join(outputRoot, fallbackDirPath, paths.recommended.relativeFilePath)} found.`,
    );
  }

  getJson(): RulesyncModelsFile {
    return this.json;
  }
}

/** Shared providers overlaid wholesale by the tool block; tool default wins. */
export function forTargetModelConfig({
  config,
  toolTarget,
}: {
  config: RulesyncModelsFile;
  toolTarget: ModelsOverrideToolTarget;
}): { providers: Record<string, RulesyncModelProvider>; default?: ModelsDefault } {
  const override = config[toolTarget];
  const providers: Record<string, RulesyncModelProvider> = {
    ...config.providers,
    ...override?.providers,
  };
  return { providers, default: override?.default ?? config.default };
}

/**
 * The model ID a tool's default should name: a model key declared under the
 * default provider in the source resolves to that model's `id`, and anything
 * else (a built-in provider's model) is taken as written.
 */
export function resolveDefaultModelId({
  defaultValue,
  providers,
}: {
  defaultValue: ModelsDefault;
  providers: Record<string, RulesyncModelProvider>;
}): string {
  const declared = Object.hasOwn(providers, defaultValue.provider)
    ? providers[defaultValue.provider]?.models
    : undefined;
  const model =
    declared && Object.hasOwn(declared, defaultValue.model)
      ? declared[defaultValue.model]
      : undefined;
  return model?.id || defaultValue.model;
}
