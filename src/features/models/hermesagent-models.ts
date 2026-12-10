// Hermes Agent mapping for the `models` feature: each provider of the
// models.dev-shaped source becomes a named custom provider in the `providers:`
// dict of Hermes' global `config.yaml`, and the default becomes
// `model.provider` (`custom:<id>` for a provider the file declares) plus
// `model.default`. Hermes reads both from its profile directory only, so this
// target is global-only. A credential is only ever named (`key_env`), never
// written.
//
// @see https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/integrations/providers.md
// @see https://github.com/NousResearch/hermes-agent/blob/main/hermes_cli/runtime_provider_custom.py
// @see https://github.com/NousResearch/hermes-agent/blob/main/hermes_cli/providers.py
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  HERMESAGENT_CONFIG_FILE_NAME,
  HERMESAGENT_GLOBAL_DIR,
} from "../../constants/hermesagent-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import type { ValidationResult } from "../../types/ai-file.js";
import { readFileContentOrNull } from "../../utils/file.js";
import {
  getHermesagentConfigSharedFileKey,
  getHermesagentRelativeDirPath,
  getHermesagentRulesyncOutputRoot,
  getHermesagentSharedConfigWritePaths,
} from "../../utils/hermesagent.js";
import type { Logger } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isRecord } from "../../utils/type-guards.js";
import { applySharedConfigPatch, parseSharedConfigFile } from "../shared/shared-config-gateway.js";
import {
  forTargetModelConfig,
  type ModelsDefault,
  ModelsDefaultSchema,
  resolveDefaultModelId,
  type RulesyncModel,
  type RulesyncModelProvider,
} from "./rulesync-models.js";
import type { RulesyncModels } from "./rulesync-models.js";
import {
  ToolModels,
  type ToolModelsForDeletionParams,
  type ToolModelsFromFileParams,
  type ToolModelsFromRulesyncModelsParams,
  type ToolModelsSettablePaths,
} from "./tool-models.js";

type HermesProvider = Record<string, unknown>;

/**
 * The Hermes `transport` for each models.dev `npm` package whose protocol a
 * Hermes transport speaks. Without one, Hermes detects the transport from the
 * URL (Chat Completions unless the path looks like Anthropic's).
 */
const HERMES_TRANSPORT_BY_NPM: Readonly<Record<string, string>> = {
  "@ai-sdk/openai-compatible": "chat_completions",
  "@ai-sdk/anthropic": "anthropic_messages",
  "@ai-sdk/openai": "codex_responses",
};

const NPM_BY_HERMES_TRANSPORT: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(HERMES_TRANSPORT_BY_NPM).map(([npm, transport]) => [transport, npm]),
);

const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Hermes names a configured provider `custom:<key>` (lowercased, spaces as
// `-`), the identity its runtime and pickers resolve back to the entry.
const HERMES_CUSTOM_PREFIX = "custom:";

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Hermes' `custom_provider_slug` for a `providers:` key. */
export function toHermesCustomProviderSlug(id: string): string {
  const normalized = id.trim().toLowerCase().replace(/ /g, "-");
  return normalized.startsWith(HERMES_CUSTOM_PREFIX)
    ? normalized
    : `${HERMES_CUSTOM_PREFIX}${normalized}`;
}

function toHermesModels({
  providerId,
  models,
  logger,
}: {
  providerId: string;
  models: RulesyncModelProvider["models"];
  logger?: Logger;
}): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [modelKey, model] of Object.entries(models ?? {})) {
    if (isPrototypePollutionKey(modelKey) || isPrototypePollutionKey(model.id)) continue;
    if (model.id === "") {
      logger?.warn(
        `Hermes Agent models: skipping model "${modelKey}" of provider "${providerId}": its id is empty.`,
      );
      continue;
    }
    out[model.id] = {
      ...(isPositiveInteger(model.limit?.context) && { context_length: model.limit.context }),
    };
  }
  return out;
}

/** A provider as a Hermes `providers:` entry, or `undefined` when Hermes could not route to it. */
export function toHermesProvider({
  id,
  provider,
  logger,
}: {
  id: string;
  provider: RulesyncModelProvider;
  logger?: Logger;
}): HermesProvider | undefined {
  // An entry without an endpoint only tunes a built-in provider of the same
  // name; it is not a custom provider.
  if (provider.api === undefined || provider.api === "") {
    logger?.warn(
      `Hermes Agent models: skipping provider "${id}": it has no base URL (\`api\`), which a Hermes custom provider requires.`,
    );
    return undefined;
  }
  const transport = provider.npm === undefined ? undefined : HERMES_TRANSPORT_BY_NPM[provider.npm];
  if (provider.npm !== undefined && transport === undefined) {
    logger?.warn(
      `Hermes Agent models: provider "${id}" uses the package "${provider.npm}", which has no Hermes \`transport\`, so none is written and Hermes detects it from the URL.`,
    );
  }
  const models = toHermesModels({ providerId: id, models: provider.models, logger });
  const keyEnv = provider.env?.[0];
  return {
    ...(provider.name !== undefined && provider.name !== "" && { name: provider.name }),
    api: provider.api,
    ...(keyEnv !== undefined && { key_env: keyEnv }),
    ...(transport !== undefined && { transport }),
    ...(Object.keys(models).length > 0 && { models }),
  };
}

/** Hermes' `_entry_url`: `api`, then its `url` / `base_url` aliases. */
function hermesEntryUrl(entry: HermesProvider): string | undefined {
  return [entry.api, entry.url, entry.base_url].find(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
}

function fromHermesKeyEnv({
  id,
  entry,
  logger,
}: {
  id: string;
  entry: HermesProvider;
  logger?: Logger;
}): string[] | undefined {
  const keyEnvValue = entry.key_env ?? entry.api_key_env;
  const keyEnv = typeof keyEnvValue === "string" ? keyEnvValue.trim() : undefined;
  const env = keyEnv && ENV_VAR_NAME_PATTERN.test(keyEnv) ? [keyEnv] : undefined;
  if (env === undefined && (entry.api_key !== undefined || entry.key_cmd !== undefined)) {
    logger?.warn(
      `Hermes Agent models: provider "${id}" holds its credential as \`api_key\` or \`key_cmd\`, which is not imported. Set its environment variable as an \`env\` name in .rulesync/models.jsonc.`,
    );
  }
  return env;
}

function fromHermesModels(models: unknown): Record<string, RulesyncModel> {
  const out: Record<string, RulesyncModel> = {};
  if (!isRecord(models)) return out;
  for (const [modelId, modelEntry] of Object.entries(models)) {
    if (modelId === "" || isPrototypePollutionKey(modelId)) continue;
    const contextLength = isRecord(modelEntry) ? modelEntry.context_length : undefined;
    out[modelId] = {
      id: modelId,
      ...(isPositiveInteger(contextLength) && { limit: { context: contextLength } }),
    };
  }
  return out;
}

function fromHermesProvider({
  id,
  entry,
  logger,
}: {
  id: string;
  entry: HermesProvider;
  logger?: Logger;
}): RulesyncModelProvider | undefined {
  const api = hermesEntryUrl(entry);
  // A block without an endpoint tunes a built-in provider, and a disabled
  // entry is hidden from Hermes; neither is a provider to import.
  if (api === undefined || entry.enabled === false) return undefined;
  const env = fromHermesKeyEnv({ id, entry, logger });
  const transportValue = entry.transport ?? entry.api_mode;
  const npm =
    typeof transportValue === "string" ? NPM_BY_HERMES_TRANSPORT[transportValue] : undefined;
  const models = fromHermesModels(entry.models);
  return {
    ...(typeof entry.name === "string" && entry.name !== "" && { name: entry.name }),
    api,
    ...(env !== undefined && { env }),
    ...(npm !== undefined && { npm }),
    ...(Object.keys(models).length > 0 && { models }),
  };
}

function readHermesDefault(config: Record<string, unknown>): ModelsDefault | undefined {
  const model = config.model;
  if (!isRecord(model)) return undefined;
  const { provider, default: modelId } = model;
  if (typeof provider !== "string" || typeof modelId !== "string") return undefined;
  const providerId = provider.toLowerCase().startsWith(HERMES_CUSTOM_PREFIX)
    ? provider.slice(HERMES_CUSTOM_PREFIX.length)
    : provider;
  // Bare `custom` names no provider entry, so there is nothing to point at.
  if (providerId === "" || providerId === "custom" || providerId === "auto") return undefined;
  const candidate = { provider: providerId, model: modelId };
  return ModelsDefaultSchema.safeParse(candidate).success ? candidate : undefined;
}

/**
 * Warns about `providers:` entries a write replaces: Rulesync writes each
 * entry it generates as a whole, so fields it has no slot for (such as
 * `extra_headers`, `api_key` or `key_cmd`) do not survive.
 */
function warnReplacedHermesProviders({
  existing,
  generated,
  logger,
}: {
  existing: Record<string, unknown>;
  generated: Record<string, HermesProvider>;
  logger?: Logger;
}): void {
  const changed = Object.keys(generated).filter(
    (id) => Object.hasOwn(existing, id) && !isDeepStrictEqual(existing[id], generated[id]),
  );
  if (changed.length > 0) {
    logger?.warn(
      `Hermes Agent models: replacing provider(s) in config.yaml with the generated entries (fields Rulesync has no slot for are dropped): ${changed.join(", ")}.`,
    );
  }
}

/**
 * Models generator for **Hermes Agent**. It writes named custom providers into
 * the `providers:` dict of the global `config.yaml` and, when the source
 * declares a default, `model.provider` / `model.default`.
 */
export class HermesagentModels extends ToolModels {
  private readonly config: Record<string, unknown>;
  private readonly logger: Logger | undefined;

  constructor(params: ConstructorParameters<typeof ToolModels>[0] & { logger?: Logger }) {
    super(params);
    this.logger = params.logger;
    let config: Record<string, unknown> = {};
    try {
      config = parseSharedConfigFile({
        fileKey: getHermesagentConfigSharedFileKey({ global: true }),
        fileContent: this.fileContent ?? "",
      });
    } catch {
      // An unreadable config imports nothing; a write refuses it in the gateway.
    }
    this.config = config;
  }

  /** config.yaml carries every other Hermes setting. */
  override isDeletable(): boolean {
    return false;
  }

  override shouldSkipCreationWhenPayloadEmpty(): boolean {
    return true;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolModelsSettablePaths {
    return {
      relativeDirPath: getHermesagentRelativeDirPath({
        global: true,
        relativeDirPath: HERMESAGENT_GLOBAL_DIR,
      }),
      relativeFilePath: HERMESAGENT_CONFIG_FILE_NAME,
    };
  }

  /**
   * `config.yaml` under every spelling the global profile root can take.
   * @see getHermesagentSharedConfigWritePaths
   */
  static getExtraSharedWritePaths(): SharedWritePath[] {
    return getHermesagentSharedConfigWritePaths();
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolModelsFromFileParams): Promise<HermesagentModels> {
    const paths = this.getSettablePaths();
    const fileContent = await readFileContentOrNull(
      join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
    );
    return new HermesagentModels({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: fileContent ?? "",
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
  }: ToolModelsFromRulesyncModelsParams): Promise<HermesagentModels> {
    const paths = this.getSettablePaths();
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const { providers, default: defaultValue } = forTargetModelConfig({
      config: rulesyncModels.getJson(),
      toolTarget: "hermesagent",
    });

    const generated: Record<string, HermesProvider> = {};
    for (const [id, provider] of Object.entries(providers)) {
      if (isPrototypePollutionKey(id)) continue;
      const entry = toHermesProvider({ id, provider, logger });
      if (entry) generated[id] = entry;
    }

    let fileContent = existingContent;
    if (Object.keys(generated).length > 0 || defaultValue) {
      const fileKey = getHermesagentConfigSharedFileKey({ global: true });
      const config = parseSharedConfigFile({ fileKey, fileContent: existingContent, filePath });
      const existingProviders = isRecord(config.providers) ? config.providers : {};
      warnReplacedHermesProviders({ existing: existingProviders, generated, logger });
      const existingModel = isRecord(config.model) ? config.model : {};
      fileContent = applySharedConfigPatch({
        fileKey,
        feature: "models",
        existingContent,
        patch: {
          // Entries the file does not declare (other custom providers, and
          // blocks that tune a built-in provider) are kept.
          ...(Object.keys(generated).length > 0 && {
            providers: { ...existingProviders, ...generated },
          }),
          // The rest of the `model` block (base_url, context_length, ...) is
          // kept; Hermes uses its `base_url` only for the provider it was set
          // with, and a named provider routes to its own `api`.
          ...(defaultValue && {
            model: {
              ...existingModel,
              provider: Object.hasOwn(generated, defaultValue.provider)
                ? toHermesCustomProviderSlug(defaultValue.provider)
                : defaultValue.provider,
              default: resolveDefaultModelId({ defaultValue, providers }),
            },
          }),
        },
        filePath,
        logger,
      });
    }

    return new HermesagentModels({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
      logger,
    });
  }

  hasModelsContent(): boolean {
    return (
      Object.keys(this.readProviders()).length > 0 || readHermesDefault(this.config) !== undefined
    );
  }

  private readProviders(): Record<string, RulesyncModelProvider> {
    const out: Record<string, RulesyncModelProvider> = {};
    const providers = isRecord(this.config.providers) ? this.config.providers : {};
    for (const [id, entry] of Object.entries(providers)) {
      if (isPrototypePollutionKey(id) || !isRecord(entry)) continue;
      const provider = fromHermesProvider({ id, entry, logger: this.logger });
      if (provider) out[id] = provider;
    }
    return out;
  }

  toRulesyncModels(): RulesyncModels {
    const defaultValue = readHermesDefault(this.config);
    return this.toRulesyncModelsDefault({
      json: {
        providers: this.readProviders(),
        ...(defaultValue !== undefined && { default: defaultValue }),
      },
      // With `HERMES_HOME` the tool root is the profile, not the home directory.
      outputRoot: getHermesagentRulesyncOutputRoot({
        nativeOutputRoot: this.outputRoot,
        global: this.global,
      }),
    });
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolModelsForDeletionParams): HermesagentModels {
    return new HermesagentModels({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      global,
    });
  }
}
