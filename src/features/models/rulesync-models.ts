// Source schema for the `models` feature (`.rulesync/models.jsonc`), reusing
// models.dev field names verbatim.
import { join } from "node:path";

import { z } from "zod/mini";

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

// models.dev fields, reused verbatim. Unknown fields are stripped per tool.
// Value constraints follow models.dev (and OpenCode, which rejects values
// outside them): token limits are integers, modalities come from a fixed set,
// and release dates are `YYYY-MM` or `YYYY-MM-DD`.
const ModelsDevLimitSchema = z.looseObject({
  context: z.optional(z.int()),
  input: z.optional(z.int()),
  output: z.optional(z.int()),
});

export const MODELS_DEV_MODALITIES = ["text", "audio", "image", "video", "pdf"] as const;

const ModelsDevModalitiesSchema = z.looseObject({
  input: z.optional(z.array(z.enum(MODELS_DEV_MODALITIES))),
  output: z.optional(z.array(z.enum(MODELS_DEV_MODALITIES))),
});

export const MODELS_DEV_RELEASE_DATE_PATTERN = /^\d{4}-\d{2}(-\d{2})?$/;

const EnvVarNameSchema = z.string().check(z.regex(/^[A-Za-z_][A-Za-z0-9_]*$/));

const ModelsDevCostSchema = z.looseObject({
  input: z.optional(z.number()),
  output: z.optional(z.number()),
  cache_read: z.optional(z.number()),
  cache_write: z.optional(z.number()),
});

const RulesyncModelSchema = z.looseObject({
  id: z.string(),
  name: z.optional(z.string()),
  family: z.optional(z.string()),
  limit: z.optional(ModelsDevLimitSchema),
  tool_call: z.optional(z.boolean()),
  reasoning: z.optional(z.boolean()),
  attachment: z.optional(z.boolean()),
  modalities: z.optional(ModelsDevModalitiesSchema),
  temperature: z.optional(z.boolean()),
  open_weights: z.optional(z.boolean()),
  knowledge: z.optional(z.string()),
  release_date: z.optional(z.string().check(z.regex(MODELS_DEV_RELEASE_DATE_PATTERN))),
  cost: z.optional(ModelsDevCostSchema),
});

const RulesyncModelProviderSchema = z.looseObject({
  name: z.optional(z.string()),
  // `api` is the OpenAI-compatible base URL, `env` the key's env vars.
  api: z.optional(z.string()),
  // Names of the environment variables holding the credential (never the
  // credential itself), so each must look like a variable name.
  env: z.optional(z.array(EnvVarNameSchema)),
  npm: z.optional(z.string()),
  doc: z.optional(z.string()),
  models: z.optional(z.record(z.string(), RulesyncModelSchema)),
});

// OpenCode joins these as `<provider>/<model>`, where the provider cannot
// contain `/` or `#` and `#` starts a variant.
export const ModelsDefaultSchema = z.object({
  provider: z.string().check(z.regex(/^[^/#]+$/)),
  model: z.string().check(z.regex(/^[^#]+$/)),
});

// Tool-scoped override block (preferred over a `targets` field):
// `{ "opencode": { default: {...}, providers: {...} } }`. A provider named in
// the block replaces the shared provider of the same id wholesale for that
// tool, and the block's `default` replaces the shared default.
const ModelsToolOverrideSchema = z.looseObject({
  default: z.optional(ModelsDefaultSchema),
  providers: z.optional(z.record(z.string(), RulesyncModelProviderSchema)),
});

// Goose's block also takes `dynamic_models` on a provider: whether Goose asks
// the endpoint for its model list instead of using the declared `models`.
// It is Goose-only, so it is read from this block and not from the shared
// providers.
const GooseModelProviderSchema = z.extend(RulesyncModelProviderSchema, {
  dynamic_models: z.optional(z.boolean()),
});

const GooseModelsToolOverrideSchema = z.looseObject({
  default: z.optional(ModelsDefaultSchema),
  providers: z.optional(z.record(z.string(), GooseModelProviderSchema)),
});

/** Tool targets that read a tool-scoped override block from the models file. */
export const MODELS_OVERRIDE_TOOL_TARGETS = [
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

export const OpencodeDiscoverySchema = z.looseObject({
  format: z.enum(OPENCODE_DISCOVERY_FORMATS),
  path: z.optional(z.string().check(z.regex(/^\/(?![/\\])[^\\\s]*$/u))),
});

const OpencodeModelProviderSchema = z.extend(RulesyncModelProviderSchema, {
  discovery: z.optional(z.nullable(OpencodeDiscoverySchema)),
});

const OpencodeModelsToolOverrideSchema = z.looseObject({
  default: z.optional(ModelsDefaultSchema),
  providers: z.optional(z.record(z.string(), OpencodeModelProviderSchema)),
});

export type OpencodeDiscovery = z.infer<typeof OpencodeDiscoverySchema>;
export type OpencodeModelProvider = z.infer<typeof OpencodeModelProviderSchema>;

export const RulesyncModelsFileSchema = z.looseObject({
  $schema: z.optional(z.string()),
  providers: z.record(z.string(), RulesyncModelProviderSchema),
  default: z.optional(ModelsDefaultSchema),
  goose: z.optional(GooseModelsToolOverrideSchema),
  hermesagent: z.optional(ModelsToolOverrideSchema),
  junie: z.optional(ModelsToolOverrideSchema),
  opencode: z.optional(OpencodeModelsToolOverrideSchema),
  opencodev1: z.optional(ModelsToolOverrideSchema),
  pi: z.optional(ModelsToolOverrideSchema),
  qwencode: z.optional(ModelsToolOverrideSchema),
});

export type RulesyncModel = z.infer<typeof RulesyncModelSchema>;
export type RulesyncModelProvider = z.infer<typeof RulesyncModelProviderSchema>;
export type GooseModelProvider = z.infer<typeof GooseModelProviderSchema>;
export type RulesyncModelsFile = z.infer<typeof RulesyncModelsFileSchema>;
export type ModelsDefault = z.infer<typeof ModelsDefaultSchema>;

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
    const result = RulesyncModelsFileSchema.safeParse(this.json);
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
