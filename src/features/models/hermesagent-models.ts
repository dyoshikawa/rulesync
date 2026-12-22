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
import { withoutKeys } from "../../utils/object.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isRecord } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import { applySharedConfigPatch, parseSharedConfigFile } from "../shared/shared-config-gateway.js";
import { defaultUnlessSkipped, isImportableBaseUrl } from "./import-url-guard.js";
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
      `Hermes Agent models: provider "${id}" has no base URL (\`api\`), so it is not written as a custom provider; Hermes reads the ID as a built-in provider of that name.`,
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

// The fields Hermes' `_entry_url` reads an endpoint from, in its order.
const HERMES_URL_FIELDS = ["api", "url", "base_url"] as const;

/**
 * Hermes' `_entry_url`: `api`, then its `url` / `base_url` aliases, with the
 * field it was read from.
 */
function hermesEntryUrl(entry: HermesProvider): { field: string; url: string } | undefined {
  for (const field of HERMES_URL_FIELDS) {
    const value = entry[field];
    if (typeof value === "string" && value.trim() !== "") return { field, url: value };
  }
  return undefined;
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
  skippedProviderIds,
  logger,
}: {
  id: string;
  entry: HermesProvider;
  skippedProviderIds?: Set<string>;
  logger?: Logger;
}): RulesyncModelProvider | undefined {
  const endpoint = hermesEntryUrl(entry);
  // A block without an endpoint tunes a built-in provider, and a disabled
  // entry is hidden from Hermes; neither is a provider to import.
  if (endpoint === undefined || entry.enabled === false) return undefined;
  if (
    !isImportableBaseUrl({
      label: "Hermes Agent models",
      providerId: id,
      field: endpoint.field,
      baseUrl: endpoint.url,
      skippedProviderIds,
      logger,
    })
  ) {
    return undefined;
  }
  const env = fromHermesKeyEnv({ id, entry, logger });
  const transportValue = entry.transport ?? entry.api_mode;
  const npm =
    typeof transportValue === "string" ? NPM_BY_HERMES_TRANSPORT[transportValue] : undefined;
  const models = fromHermesModels(entry.models);
  return {
    ...(typeof entry.name === "string" && entry.name !== "" && { name: entry.name }),
    api: endpoint.url,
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
  let providerId = provider;
  if (provider.toLowerCase().startsWith(HERMES_CUSTOM_PREFIX)) {
    // `custom:<slug>` names the `providers:` entry whose key has that slug.
    const slug = toHermesCustomProviderSlug(provider);
    const providers = isRecord(config.providers) ? config.providers : {};
    providerId =
      Object.keys(providers).find((key) => toHermesCustomProviderSlug(key) === slug) ??
      provider.slice(HERMES_CUSTOM_PREFIX.length);
  }
  // Bare `custom` names no provider entry, so there is nothing to point at.
  if (providerId === "" || providerId === "custom" || providerId === "auto") return undefined;
  const candidate = { provider: providerId, model: modelId };
  return v.safeParse(ModelsDefaultSchema, candidate).success ? candidate : undefined;
}

// The entry fields Rulesync writes (and the aliases Hermes reads for them);
// every other field of an existing entry, such as `api_key`, `key_cmd`,
// `extra_headers` or `ssl_verify`, is kept.
const HERMES_MAPPED_PROVIDER_FIELDS = [
  "name",
  "api",
  "url",
  "base_url",
  "key_env",
  "api_key_env",
  "transport",
  "api_mode",
  "models",
] as const;

/**
 * Warns about kept fields that change what the generated entry does: a kept
 * credential next to a generated `key_env` (Hermes runs `key_cmd` before it,
 * and uses `api_key` when the variable is unset), and a kept `enabled: false`,
 * which keeps the provider hidden.
 */
function warnKeptHermesFields({
  id,
  existing,
  generated,
  logger,
}: {
  id: string;
  existing: Record<string, unknown>;
  generated: HermesProvider;
  logger?: Logger;
}): void {
  if (generated.key_env !== undefined) {
    const kept = (["key_cmd", "api_key"] as const).filter((key) => existing[key] !== undefined);
    if (kept.length > 0) {
      logger?.warn(
        `Hermes Agent models: provider "${id}" keeps its \`${kept.join("` and `")}\` next to the generated \`key_env\`; Hermes runs \`key_cmd\` before \`key_env\`, and uses \`api_key\` when the variable is unset.`,
      );
    }
  }
  if (existing.enabled === false) {
    logger?.warn(
      `Hermes Agent models: provider "${id}" keeps \`enabled: false\` from config.yaml, so Hermes keeps it hidden. Remove that line to use it.`,
    );
  }
}

/**
 * The generated entry merged over an existing entry with the same key: the
 * fields Rulesync maps are replaced, and every other field (credentials
 * included) is kept, as is every other field of a model listed in both.
 */
export function mergeHermesProvider({
  id,
  existing,
  generated,
  logger,
}: {
  id: string;
  existing: unknown;
  generated: HermesProvider;
  logger?: Logger;
}): HermesProvider {
  if (!isRecord(existing)) return generated;
  warnKeptHermesFields({ id, existing, generated, logger });
  const existingModels = isRecord(existing.models) ? existing.models : {};
  const generatedModels = isRecord(generated.models) ? generated.models : undefined;
  const models =
    generatedModels &&
    Object.fromEntries(
      Object.entries(generatedModels).map(([modelId, model]) => {
        const previous = Object.hasOwn(existingModels, modelId)
          ? existingModels[modelId]
          : undefined;
        return [
          modelId,
          isRecord(previous) && isRecord(model)
            ? { ...withoutKeys(previous, ["context_length"]), ...model }
            : model,
        ];
      }),
    );
  return {
    ...withoutKeys(existing, HERMES_MAPPED_PROVIDER_FIELDS),
    ...generated,
    ...(models && { models }),
  };
}

/**
 * Warns about `providers:` entries a write changes, so an update of a
 * hand-written entry is never silent.
 */
function warnChangedHermesProviders({
  existing,
  merged,
  logger,
}: {
  existing: Record<string, unknown>;
  merged: Record<string, HermesProvider>;
  logger?: Logger;
}): void {
  const changed = Object.keys(merged).filter(
    (id) => Object.hasOwn(existing, id) && !isDeepStrictEqual(existing[id], merged[id]),
  );
  if (changed.length > 0) {
    logger?.warn(
      `Hermes Agent models: updating provider(s) in config.yaml with the generated entries (fields Rulesync has no slot for, such as credentials and headers, are kept): ${changed.join(", ")}.`,
    );
  }
}

function toHermesProviders({
  providers,
  logger,
}: {
  providers: Record<string, RulesyncModelProvider>;
  logger?: Logger;
}): Record<string, HermesProvider> {
  const generated: Record<string, HermesProvider> = {};
  for (const [id, provider] of Object.entries(providers)) {
    if (isPrototypePollutionKey(id)) continue;
    const entry = toHermesProvider({ id, provider, logger });
    if (entry) generated[id] = entry;
  }
  return generated;
}

/**
 * Models generator for **Hermes Agent**. It writes named custom providers into
 * the `providers:` dict of the global `config.yaml` and, when the source
 * declares a default, `model.provider` / `model.default`.
 */
export class HermesagentModels extends ToolModels {
  private readonly config: Record<string, unknown>;
  private readonly logger: Logger | undefined;
  private importedProviders: Record<string, RulesyncModelProvider> | undefined;
  private readonly skippedProviderIds = new Set<string>();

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

    const generated = toHermesProviders({ providers, logger });
    // A provider skipped for lacking an `api` names a built-in provider (an
    // entry without an endpoint only tunes one), so a default that names it
    // is written as the bare built-in ID.
    const defaultToWrite = defaultValue;
    if (
      defaultToWrite &&
      Object.hasOwn(providers, defaultToWrite.provider) &&
      !Object.hasOwn(generated, defaultToWrite.provider)
    ) {
      logger?.warn(
        `Hermes Agent models: the default model names provider "${defaultToWrite.provider}", which has no \`api\`, so Hermes resolves it as a built-in provider ID.`,
      );
    }

    let fileContent = existingContent;
    if (Object.keys(generated).length > 0 || defaultToWrite) {
      const fileKey = getHermesagentConfigSharedFileKey({ global: true });
      const config = parseSharedConfigFile({ fileKey, fileContent: existingContent, filePath });
      const existingProviders = isRecord(config.providers) ? config.providers : {};
      const merged: Record<string, HermesProvider> = {};
      for (const [id, entry] of Object.entries(generated)) {
        merged[id] = mergeHermesProvider({
          id,
          existing: Object.hasOwn(existingProviders, id) ? existingProviders[id] : undefined,
          generated: entry,
          logger,
        });
      }
      warnChangedHermesProviders({ existing: existingProviders, merged, logger });
      const existingModel = isRecord(config.model) ? config.model : {};
      fileContent = applySharedConfigPatch({
        fileKey,
        feature: "models",
        existingContent,
        patch: {
          // Entries the file does not declare (other custom providers, and
          // blocks that tune a built-in provider) are kept.
          ...(Object.keys(generated).length > 0 && {
            providers: { ...existingProviders, ...merged },
          }),
          // The rest of the `model` block (base_url, context_length, ...) is
          // kept; Hermes uses its `base_url` only for the provider it was set
          // with, and a named provider routes to its own `api`.
          ...(defaultToWrite && {
            model: {
              ...existingModel,
              provider: Object.hasOwn(generated, defaultToWrite.provider)
                ? toHermesCustomProviderSlug(defaultToWrite.provider)
                : defaultToWrite.provider,
              default: resolveDefaultModelId({ defaultValue: defaultToWrite, providers }),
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

  /**
   * The imported providers, read once: import asks `hasModelsContent` before
   * `toRulesyncModels`, and each provider's warnings are reported once.
   */
  private readProviders(): Record<string, RulesyncModelProvider> {
    if (this.importedProviders !== undefined) return this.importedProviders;
    const out: Record<string, RulesyncModelProvider> = {};
    const providers = isRecord(this.config.providers) ? this.config.providers : {};
    for (const [id, entry] of Object.entries(providers)) {
      if (isPrototypePollutionKey(id) || !isRecord(entry)) continue;
      const provider = fromHermesProvider({
        id,
        entry,
        skippedProviderIds: this.skippedProviderIds,
        logger: this.logger,
      });
      if (provider) out[id] = provider;
    }
    this.importedProviders = out;
    return out;
  }

  toRulesyncModels(): RulesyncModels {
    const providers = this.readProviders();
    const defaultValue = defaultUnlessSkipped({
      label: "Hermes Agent models",
      defaultValue: readHermesDefault(this.config),
      skippedProviderIds: this.skippedProviderIds,
      logger: this.logger,
    });
    return this.toRulesyncModelsDefault({
      json: {
        providers,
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
