// Factory Droid mapping for the `models` feature: each model of the
// models.dev-shaped source becomes one entry of the `customModels` array of
// Droid's `settings.json` (`.factory/settings.json` in a project,
// `~/.factory/settings.json` for the user), and the default becomes `model`.
// An entry Rulesync writes has an ID under `custom:rulesync/`, which is how it
// is told apart from the entries users add with `/model`: those are never
// changed or removed. A credential is only ever an environment variable
// reference (`${VAR}`), never a literal key.
//
// @see https://docs.factory.com/model-independence/byok
// @see https://docs.factory.com/droid-exec/overview (how Droid derives an `id`)
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  FACTORYDROID_DIR,
  FACTORYDROID_SETTINGS_FILE_NAME,
} from "../../constants/factorydroid-paths.js";
import { FACTORYDROID_RULESYNC_MODEL_ID_PREFIX } from "../../constants/factorydroid-settings-keys.js";
import type { ValidationResult } from "../../types/ai-file.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { readFactorydroidSettingsWithLocalOverlay } from "../../utils/factorydroid-settings.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { withoutKeys } from "../../utils/object.js";
import { invertRecord } from "../../utils/own-lookup.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isPlainObject } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import {
  applySharedConfigPatch,
  parseSharedConfigFile,
  sharedConfigFileKey,
} from "../shared/shared-config-gateway.js";
import { isImportableBaseUrl } from "./import-url-guard.js";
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

const LABEL = "Factory Droid models";

/** Droid reads a custom model's ID "exactly as written" and wants this prefix. */
const DROID_CUSTOM_ID_PREFIX = "custom:";

/** The Droid `provider` (API type) for each models.dev `npm` package it speaks. */
const DROID_PROVIDER_BY_NPM: Readonly<Record<string, string>> = {
  "@ai-sdk/openai-compatible": "generic-chat-completion-api",
  "@ai-sdk/openai": "openai",
  "@ai-sdk/anthropic": "anthropic",
};
const NPM_BY_DROID_PROVIDER = invertRecord(DROID_PROVIDER_BY_NPM);

/** The official base URLs, for a provider of these packages without an `api`. */
const DEFAULT_API_BY_NPM: Readonly<Record<string, string>> = {
  "@ai-sdk/openai": "https://api.openai.com/v1",
  "@ai-sdk/anthropic": "https://api.anthropic.com/v1",
};

const ENV_REFERENCE_PATTERN = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
// Droid's Anthropic client requests `v1/messages` below `baseUrl` (the official
// one is `https://api.anthropic.com`), while a models.dev `api` for an
// Anthropic-compatible provider already ends in `/v1`.
const ANTHROPIC_VERSION_SUFFIX_PATTERN = /\/v1\/?$/;

/** The entry fields Rulesync maps; every other field of its entries is kept. */
const MAPPED_FIELDS = [
  "id",
  "model",
  "displayName",
  "baseUrl",
  "apiKey",
  "provider",
  "maxOutputTokens",
  "maxContextLimit",
  "noImageSupport",
] as const;

/** Fields that may authenticate to the endpoint they were set for. */
const CREDENTIAL_FIELDS = ["apiKey", "apiKeyHelper", "extraHeaders", "extraArgs"] as const;

type DroidEntry = Record<string, unknown>;

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const isEnvReference = (value: unknown): boolean =>
  typeof value === "string" && ENV_REFERENCE_PATTERN.test(value);

const formatFields = (fields: readonly string[]): string =>
  fields.map((field) => `\`${field}\``).join(", ");

/** A `baseUrl` for comparing endpoints: nothing but its trailing slashes is ignored. */
function comparableBaseUrl(entry: DroidEntry): string | undefined {
  if (typeof entry.baseUrl !== "string") return undefined;
  const url =
    entry.provider === "anthropic"
      ? entry.baseUrl.replace(ANTHROPIC_VERSION_SUFFIX_PATTERN, "")
      : entry.baseUrl;
  return url.replace(/\/+$/, "");
}

function isSameEndpoint(a: DroidEntry, b: DroidEntry): boolean {
  const url = comparableBaseUrl(a);
  return url !== undefined && url === comparableBaseUrl(b);
}

function isRulesyncEntry(entry: unknown): entry is DroidEntry & { id: string } {
  return (
    isPlainObject(entry) &&
    typeof entry.id === "string" &&
    entry.id.startsWith(FACTORYDROID_RULESYNC_MODEL_ID_PREFIX)
  );
}

/**
 * The ID that selects an entry. Without an `id`, Droid takes the display name
 * (or `model`), trims it, turns each run of whitespace into a dash, and adds
 * `custom:` and the number of earlier entries whose name reads the same.
 */
function droidEntryId({
  entries,
  index,
}: {
  entries: readonly unknown[];
  index: number;
}): string | undefined {
  const nameOf = (entry: unknown): string | undefined =>
    isPlainObject(entry)
      ? (nonEmptyString(entry.displayName) ?? nonEmptyString(entry.model))
          ?.trim()
          .replace(/\s+/g, "-")
      : undefined;
  const entry = entries[index];
  if (!isPlainObject(entry)) return undefined;
  const id = nonEmptyString(entry.id);
  // Droid lists an ID without the prefix, but does not select the model by it.
  if (id !== undefined) return id.startsWith(DROID_CUSTOM_ID_PREFIX) ? id : undefined;
  const name = nameOf(entry);
  if (name === undefined) return undefined;
  const earlier = entries.slice(0, index).filter((other) => nameOf(other) === name).length;
  return `${DROID_CUSTOM_ID_PREFIX}${name}-${earlier}`;
}

/** The Droid provider and base URL of a source provider, or why it is skipped. */
function checkProvider({
  id,
  provider,
}: {
  id: string;
  provider: RulesyncModelProvider;
}): { droidProvider: string; baseUrl: string } | { skip: string } {
  const label = `${LABEL}: skipping provider ${quoteForLog(id)}:`;
  if (id === "" || id.includes("/")) {
    return {
      skip: `${label} its ID is empty or contains a "/", which separates it from the model in the entry's \`id\`.`,
    };
  }
  const npm = provider.npm ?? "@ai-sdk/openai-compatible";
  const droidProvider = Object.hasOwn(DROID_PROVIDER_BY_NPM, npm)
    ? DROID_PROVIDER_BY_NPM[npm]
    : undefined;
  if (droidProvider === undefined) {
    return {
      skip: `${label} its package ${quoteForLog(npm)} has no Droid \`provider\` (Rulesync maps ${Object.keys(DROID_PROVIDER_BY_NPM).join(", ")}).`,
    };
  }
  const api = nonEmptyString(provider.api) ?? DEFAULT_API_BY_NPM[npm];
  if (api === undefined) {
    return { skip: `${label} it has no base URL (\`api\`), which a Droid custom model requires.` };
  }
  if (api.includes("${")) {
    return {
      skip: `${label} its \`api\` holds an environment variable reference, which Droid does not expand in \`baseUrl\`.`,
    };
  }
  return {
    droidProvider,
    baseUrl:
      droidProvider === "anthropic" ? api.replace(ANTHROPIC_VERSION_SUFFIX_PATTERN, "") : api,
  };
}

/**
 * `maxContextLimit` is "the model's context window, in input tokens", and "if
 * your provider's window counts output tokens too", the window minus
 * `maxOutputTokens`. A models.dev `limit.context` counts both.
 */
function toMaxContextLimit(limit: RulesyncModel["limit"]): number | undefined {
  if (isPositiveInteger(limit?.input)) return limit.input;
  const context = limit?.context;
  if (!isPositiveInteger(context)) return undefined;
  const output = limit?.output;
  return isPositiveInteger(output) && output < context ? context - output : context;
}

function toDroidEntry({
  id,
  model,
  provider,
  droidProvider,
  baseUrl,
}: {
  id: string;
  model: RulesyncModel;
  provider: RulesyncModelProvider;
  droidProvider: string;
  baseUrl: string;
}): DroidEntry {
  const envKey = provider.env?.[0];
  const name = nonEmptyString(model.name);
  const maxContextLimit = toMaxContextLimit(model.limit);
  const input = model.modalities?.input;
  return {
    id,
    model: model.id,
    ...(name !== undefined && { displayName: name }),
    baseUrl,
    ...(envKey !== undefined && { apiKey: `\${${envKey}}` }),
    provider: droidProvider,
    ...(isPositiveInteger(model.limit?.output) && { maxOutputTokens: model.limit.output }),
    ...(maxContextLimit !== undefined && { maxContextLimit }),
    ...(input !== undefined && { noImageSupport: !input.includes("image") }),
  };
}

type GeneratedEntry = { providerId: string; modelKey: string; entry: DroidEntry & { id: string } };

/** Every entry the source yields for Droid, in source order. */
function toDroidEntries({
  providers,
  logger,
}: {
  providers: Record<string, RulesyncModelProvider>;
  logger?: Logger;
}): GeneratedEntry[] {
  const out: GeneratedEntry[] = [];
  for (const [providerId, provider] of Object.entries(providers)) {
    if (isPrototypePollutionKey(providerId)) continue;
    const checked = checkProvider({ id: providerId, provider });
    if ("skip" in checked) {
      logger?.warn(checked.skip);
      continue;
    }
    const models = Object.entries(provider.models ?? {}).filter(
      ([modelKey]) => !isPrototypePollutionKey(modelKey),
    );
    if (models.length === 0) {
      logger?.warn(
        `${LABEL}: provider ${quoteForLog(providerId)} declares no models, so nothing is written for it (a Droid entry holds one model).`,
      );
      continue;
    }
    for (const [modelKey, model] of models) {
      if (model.id === "" || modelKey === "") {
        logger?.warn(
          `${LABEL}: skipping model ${quoteForLog(modelKey)} of provider ${quoteForLog(providerId)}: its key or id is empty.`,
        );
        continue;
      }
      const id = `${FACTORYDROID_RULESYNC_MODEL_ID_PREFIX}${providerId}/${modelKey}`;
      out.push({
        providerId,
        modelKey,
        entry: { ...toDroidEntry({ id, model, provider, ...checked }), id },
      });
    }
  }
  return out;
}

/**
 * A generated entry over the one Rulesync wrote before: the mapped fields
 * follow the source and every other field is kept. A hand-set literal `apiKey`
 * is kept when the source names no `env`. When the endpoint changes, no field
 * that may authenticate is carried over, so none is sent to another host.
 */
function mergeRulesyncEntry({
  existing,
  generated,
  logger,
}: {
  existing: DroidEntry;
  generated: DroidEntry & { id: string };
  logger?: Logger;
}): DroidEntry {
  const kept: DroidEntry = withoutKeys(existing, MAPPED_FIELDS);
  const hasLiteralKey = existing.apiKey !== undefined && !isEnvReference(existing.apiKey);
  if (generated.apiKey === undefined && hasLiteralKey) kept.apiKey = existing.apiKey;
  // "Bearer mode requires `provider: "anthropic"`."
  if (generated.provider !== "anthropic") delete kept.authMode;
  const dropped: string[] = generated.apiKey !== undefined && hasLiteralKey ? ["apiKey"] : [];
  if (!isSameEndpoint(existing, generated)) {
    for (const field of CREDENTIAL_FIELDS) {
      if (!Object.hasOwn(kept, field)) continue;
      delete kept[field];
      dropped.push(field);
    }
  }
  if (dropped.length > 0) {
    logger?.warn(
      `${LABEL}: the entry ${quoteForLog(generated.id)} loses the ${formatFields(dropped)} set by hand, because the source names another endpoint or an \`env\` for the key. Set ${dropped.length === 1 ? "it" : "them"} again if the endpoint needs ${dropped.length === 1 ? "it" : "them"}.`,
    );
  }
  return { ...kept, ...generated };
}

/**
 * The index of a user's own entry for the same model at the same endpoint, or
 * -1. Writing a second one would list the model twice, which is what an import
 * followed by a generate would do. An entry with another key variable is
 * another account, not the same model. An entry with the very same `apiKey`
 * comes before one whose key Rulesync cannot compare (a literal, a helper or
 * none), so a default never moves to another account.
 */
function findUserEntry({
  existing,
  generated,
}: {
  existing: readonly unknown[];
  generated: DroidEntry;
}): number {
  const isSameModel = (entry: unknown): entry is DroidEntry =>
    isPlainObject(entry) &&
    !isRulesyncEntry(entry) &&
    entry.model === generated.model &&
    entry.provider === generated.provider &&
    isSameEndpoint(entry, generated);
  const exact = existing.findIndex(
    (entry) => isSameModel(entry) && entry.apiKey === generated.apiKey,
  );
  return exact !== -1
    ? exact
    : existing.findIndex((entry) => isSameModel(entry) && !isEnvReference(entry.apiKey));
}

type MergedDroidModels = {
  customModels: unknown[];
  /** The generated models Droid can select, with the ID that selects each. */
  selectable: { providerId: string; modelKey: string; droidId: string | undefined }[];
};

/**
 * The `customModels` array after the source's models are written into it.
 * Entries without Rulesync's ID prefix keep their content and order (Droid
 * derives the ID of an entry without `id` from the entries before it, so new
 * ones go last). Rulesync's own entries that the source no longer declares are
 * removed.
 */
export function mergeDroidCustomModels({
  providers,
  existing,
  logger,
}: {
  providers: Record<string, RulesyncModelProvider>;
  existing: readonly unknown[];
  logger?: Logger;
}): MergedDroidModels {
  const pending = new Map<string, GeneratedEntry>();
  const userEntries = new Map<GeneratedEntry, number>();
  const ownedIds = new Set(existing.filter(isRulesyncEntry).map(({ id }) => id));
  const generated = toDroidEntries({ providers, logger });
  for (const item of generated) {
    const userIndex = ownedIds.has(item.entry.id)
      ? -1
      : findUserEntry({ existing, generated: item.entry });
    if (userIndex === -1) {
      pending.set(item.entry.id, item);
      continue;
    }
    userEntries.set(item, userIndex);
    warnOnUserEntry({ item, userEntry: existing[userIndex], logger });
  }

  const removed: string[] = [];
  const customModels = existing.flatMap((entry): unknown[] => {
    if (!isRulesyncEntry(entry)) return [entry];
    const item = pending.get(entry.id);
    if (item === undefined) {
      removed.push(entry.id);
      return [];
    }
    pending.delete(entry.id);
    return [mergeRulesyncEntry({ existing: entry, generated: item.entry, logger })];
  });
  customModels.push(...[...pending.values()].map(({ entry }) => entry));
  if (removed.length > 0) {
    logger?.warn(
      `${LABEL}: removing the entries of \`customModels\` that Rulesync wrote before and the source no longer yields: ${removed.map((id) => quoteForLog(id)).join(", ")}.`,
    );
  }

  return {
    customModels,
    selectable: generated.map((item) => {
      const userIndex = userEntries.get(item);
      const { providerId, modelKey, entry } = item;
      const droidId =
        userIndex === undefined
          ? entry.id
          : droidEntryId({
              entries: customModels,
              index: customModels.indexOf(existing[userIndex]),
            });
      return { providerId, modelKey, droidId };
    }),
  };
}

/** Warn when a user's own entry is used instead of one that would differ from it. */
function warnOnUserEntry({
  item,
  userEntry,
  logger,
}: {
  item: GeneratedEntry;
  userEntry: unknown;
  logger?: Logger;
}): void {
  if (!isPlainObject(userEntry)) return;
  const differing = MAPPED_FIELDS.filter(
    (field) =>
      field !== "id" &&
      field !== "baseUrl" &&
      item.entry[field] !== undefined &&
      !isDeepStrictEqual(item.entry[field], userEntry[field]),
  );
  if (differing.length === 0) return;
  logger?.warn(
    `${LABEL}: not writing model ${quoteForLog(item.modelKey)} of provider ${quoteForLog(item.providerId)}: \`customModels\` already has an entry for it that Rulesync did not write, and Rulesync leaves that entry as it is. It differs from the source in ${formatFields(differing)}. Remove that entry from the file to have Rulesync write its own.`,
  );
}

/**
 * The `model` setting for the source's default, or `undefined`, with a
 * warning, when the default is not a model of `customModels`: the IDs of
 * Droid's built-in models are not those of models.dev.
 */
function toDroidDefault({
  defaultValue,
  providers,
  selectable,
  logger,
}: {
  defaultValue: ModelsDefault;
  providers: Record<string, RulesyncModelProvider>;
  selectable: MergedDroidModels["selectable"];
  logger?: Logger;
}): string | undefined {
  const { provider, model } = defaultValue;
  const candidates = selectable.filter(({ providerId }) => providerId === provider);
  const models = Object.hasOwn(providers, provider) ? providers[provider]?.models : undefined;
  const found =
    candidates.find(({ modelKey }) => modelKey === model) ??
    candidates.find(({ modelKey }) => models?.[modelKey]?.id === model);
  if (found?.droidId === undefined) {
    logger?.warn(
      `${LABEL}: not writing the default model: ${quoteForLog(`${provider}/${model}`)} is not a custom model Droid can select by an ID Rulesync knows. Pick a built-in model in Droid itself, with \`/model\`.`,
    );
  }
  return found?.droidId;
}

type ImportedModel = { providerId: string; modelKey: string };

/** A provider ID for an entry Rulesync did not write, from the host it is served at. */
function providerIdFromBaseUrl({
  baseUrl,
  taken,
}: {
  baseUrl: string;
  taken: (id: string) => boolean;
}): string {
  const url = URL.canParse(baseUrl) ? new URL(baseUrl) : undefined;
  const slug =
    [url?.hostname, url?.port]
      .filter((part) => part !== undefined && part !== "")
      .join("-")
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "custom";
  let id = slug;
  for (let suffix = 2; taken(id); suffix += 1) id = `${slug}-${suffix}`;
  return id;
}

/** The provider ID and model key in the ID of an entry Rulesync wrote. */
function fromRulesyncId(id: string): ImportedModel | undefined {
  const rest = id.slice(FACTORYDROID_RULESYNC_MODEL_ID_PREFIX.length);
  const index = rest.indexOf("/");
  if (index <= 0 || index === rest.length - 1) return undefined;
  const [providerId, modelKey] = [rest.slice(0, index), rest.slice(index + 1)];
  return isPrototypePollutionKey(providerId) || isPrototypePollutionKey(modelKey)
    ? undefined
    : { providerId, modelKey };
}

/** The name an entry goes by in a warning. */
const describeEntry = (entry: DroidEntry, index: number): string => {
  const name = nonEmptyString(entry.displayName) ?? nonEmptyString(entry.model);
  return name === undefined ? `number ${index + 1} of \`customModels\`` : quoteForLog(name);
};

function fromDroidModel(entry: DroidEntry & { model: string }): RulesyncModel {
  const { maxContextLimit, maxOutputTokens, noImageSupport } = entry;
  const name = nonEmptyString(entry.displayName);
  const limit = {
    // The input limit is what generate reads back; `context` is what other
    // tools read, and the input limit is never more than it.
    ...(isPositiveInteger(maxContextLimit) && { context: maxContextLimit, input: maxContextLimit }),
    ...(isPositiveInteger(maxOutputTokens) && { output: maxOutputTokens }),
  };
  return {
    id: entry.model,
    ...(name !== undefined && { name }),
    ...(Object.keys(limit).length > 0 && { limit }),
    ...(typeof noImageSupport === "boolean" && {
      modalities: { input: noImageSupport ? ["text"] : ["text", "image"] },
    }),
  };
}

/** The provider fields and model of an entry, or `undefined` when it is skipped. */
function fromDroidEntry({
  entry,
  index,
  logger,
}: {
  entry: DroidEntry;
  index: number;
  logger?: Logger;
}): { provider: Omit<RulesyncModelProvider, "models">; model: RulesyncModel } | undefined {
  const label = `${LABEL}: entry ${describeEntry(entry, index)}`;
  const model = nonEmptyString(entry.model);
  const baseUrl = nonEmptyString(entry.baseUrl);
  const npm =
    typeof entry.provider === "string" && Object.hasOwn(NPM_BY_DROID_PROVIDER, entry.provider)
      ? NPM_BY_DROID_PROVIDER[entry.provider]
      : undefined;
  if (entry.bedrock !== undefined || model === undefined || baseUrl === undefined || !npm) {
    logger?.warn(
      `${label} is not imported: Rulesync reads an entry with a \`model\`, a \`baseUrl\` and one of the providers ${Object.keys(NPM_BY_DROID_PROVIDER).join(", ")}, and no \`bedrock\` block. Generate leaves it in the file.`,
    );
    return undefined;
  }
  if (isPrototypePollutionKey(model)) return undefined;
  if (
    !isImportableBaseUrl({
      label: LABEL,
      providerId: nonEmptyString(entry.displayName) ?? model,
      field: "baseUrl",
      baseUrl,
      logger,
    })
  ) {
    return undefined;
  }
  const envKey =
    typeof entry.apiKey === "string" ? ENV_REFERENCE_PATTERN.exec(entry.apiKey)?.[1] : undefined;
  const unmapped = Object.keys(entry).filter(
    (field) => !(MAPPED_FIELDS as readonly string[]).includes(field),
  );
  if (entry.apiKey !== undefined && envKey === undefined) unmapped.unshift("apiKey");
  if (unmapped.length > 0) {
    logger?.warn(
      `${label}: not importing ${unmapped.map((field) => quoteForLog(field)).join(", ")}, which .rulesync/models.jsonc has no slot for (an \`apiKey\` is imported only as a \`\${VAR}\` reference). Generate leaves them in the file.`,
    );
  }
  const isAnthropic = npm === "@ai-sdk/anthropic";
  return {
    provider: {
      api:
        isAnthropic && !ANTHROPIC_VERSION_SUFFIX_PATTERN.test(baseUrl)
          ? `${baseUrl.replace(/\/+$/, "")}/v1`
          : baseUrl,
      ...(envKey !== undefined && { env: [envKey] }),
      npm,
    },
    model: fromDroidModel({ ...entry, model }),
  };
}

/**
 * The entries grouped into providers. An entry Rulesync wrote goes back to the
 * provider its ID names; any other joins a provider with the same endpoint,
 * package and key variable, or starts one named after its host.
 */
function fromDroidCustomModels({
  entries,
  logger,
}: {
  entries: readonly unknown[];
  logger?: Logger;
}): { providers: Record<string, RulesyncModelProvider>; imported: Map<number, ImportedModel> } {
  const providers: Record<string, RulesyncModelProvider> = {};
  const imported = new Map<number, ImportedModel>();
  const converted = entries.flatMap((entry, index) => {
    if (!isPlainObject(entry)) return [];
    const result = fromDroidEntry({ entry, index, logger });
    if (result === undefined) return [];
    const own = isRulesyncEntry(entry) ? fromRulesyncId(entry.id) : undefined;
    return [{ ...result, index, own, label: describeEntry(entry, index) }];
  });
  // Rulesync's own entries first, so that they fix the provider IDs.
  for (const item of converted.toSorted((a, b) => Number(!a.own) - Number(!b.own))) {
    const { provider, model, index, own, label } = item;
    const providerId =
      own?.providerId ??
      Object.keys(providers).find((id) =>
        isDeepStrictEqual(withoutKeys(providers[id] ?? {}, ["models"]), provider),
      ) ??
      providerIdFromBaseUrl({
        baseUrl: nonEmptyString(provider.api) ?? "",
        taken: (id) => Object.hasOwn(providers, id) || isPrototypePollutionKey(id),
      });
    const modelKey = own?.modelKey ?? model.id;
    const existing = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
    const models = existing?.models ?? {};
    if (
      (existing !== undefined && !isDeepStrictEqual(withoutKeys(existing, ["models"]), provider)) ||
      Object.hasOwn(models, modelKey)
    ) {
      logger?.warn(
        `${LABEL}: entry ${label} is not imported: provider ${quoteForLog(providerId)} already has that model, or another endpoint, API type or key variable. Generate leaves it in the file.`,
      );
      continue;
    }
    providers[providerId] = { ...provider, models: { ...models, [modelKey]: model } };
    imported.set(index, { providerId, modelKey });
  }
  return { providers, imported };
}

function readCustomModels(settings: Record<string, unknown>): unknown[] {
  return Array.isArray(settings.customModels) ? settings.customModels : [];
}

/**
 * Models generator for **Factory Droid**. It writes the `customModels` entries
 * of `.factory/settings.json` or `~/.factory/settings.json` and, when the
 * source declares a default, `model`. The file carries every other Droid
 * setting, so it is never deleted.
 */
export class FactorydroidModels extends ToolModels {
  private readonly logger: Logger | undefined;

  constructor(params: ConstructorParameters<typeof ToolModels>[0] & { logger?: Logger }) {
    super(params);
    this.logger = params.logger;
    if (params.validate) {
      const result = this.validate();
      if (!result.success) throw result.error;
    }
  }

  override isDeletable(): boolean {
    return false;
  }

  /** Without a model to write, never create an empty settings file. */
  override shouldSkipCreationWhenPayloadEmpty(): boolean {
    return true;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolModelsSettablePaths {
    return {
      relativeDirPath: FACTORYDROID_DIR,
      relativeFilePath: FACTORYDROID_SETTINGS_FILE_NAME,
    };
  }

  private parseSettings(): Record<string, unknown> {
    return parseSharedConfigFile({
      fileKey: sharedConfigFileKey(FactorydroidModels.getSettablePaths()),
      fileContent: this.fileContent || "{}",
      filePath: this.getRelativePathFromCwd(),
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolModelsFromFileParams): Promise<FactorydroidModels> {
    const paths = this.getSettablePaths({ global });
    // Droid layers `settings.local.json` over `settings.json`.
    const fileContent = await readFactorydroidSettingsWithLocalOverlay({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      baseFileName: paths.relativeFilePath,
      logger,
    });
    return new FactorydroidModels({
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
  }: ToolModelsFromRulesyncModelsParams): Promise<FactorydroidModels> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileKey = sharedConfigFileKey(paths);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const existing = parseSharedConfigFile({
      fileKey,
      fileContent: existingContent || "{}",
      filePath,
    });
    if (existing.customModels !== undefined && !Array.isArray(existing.customModels)) {
      throw new Error(
        `Factory Droid settings at ${filePath}: \`customModels\` is not an array. Fix it, then generate again.`,
      );
    }
    const { providers, default: defaultValue } = forTargetModelConfig({
      config: rulesyncModels.getJson(),
      toolTarget: "factorydroid",
    });
    const { customModels, selectable } = mergeDroidCustomModels({
      providers,
      existing: readCustomModels(existing),
      logger,
    });
    const model =
      defaultValue === undefined
        ? undefined
        : toDroidDefault({ defaultValue, providers, selectable, logger });
    const patch: Record<string, unknown> = {
      ...((customModels.length > 0 || existing.customModels !== undefined) && { customModels }),
      ...(model !== undefined && { model }),
    };
    // A `model` Rulesync wrote for an entry that is now gone: "An unknown
    // `custom:` ID can run on another model".
    if (
      model === undefined &&
      typeof existing.model === "string" &&
      existing.model.startsWith(FACTORYDROID_RULESYNC_MODEL_ID_PREFIX) &&
      !customModels.some((entry) => isRulesyncEntry(entry) && entry.id === existing.model)
    ) {
      logger?.warn(
        `${LABEL}: removing the default \`model\` ${quoteForLog(existing.model)}, whose entry is gone, so Droid uses its own default.`,
      );
      patch.model = undefined;
    }
    return new FactorydroidModels({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey,
        feature: "models",
        existingContent,
        patch,
        filePath,
        logger,
      }),
      validate,
      global,
      logger,
    });
  }

  hasModelsContent(): boolean {
    return readCustomModels(this.parseSettings()).length > 0;
  }

  toRulesyncModels(): RulesyncModels {
    const settings = this.parseSettings();
    const entries = readCustomModels(settings);
    const { providers, imported } = fromDroidCustomModels({ entries, logger: this.logger });
    const defaultIndex =
      typeof settings.model === "string"
        ? entries.findIndex((_entry, index) => droidEntryId({ entries, index }) === settings.model)
        : -1;
    const found = imported.get(defaultIndex);
    const defaultValue = found && { provider: found.providerId, model: found.modelKey };
    return this.toRulesyncModelsDefault({
      json: {
        providers,
        ...(v.safeParse(ModelsDefaultSchema, defaultValue).success && { default: defaultValue }),
      },
    });
  }

  validate(): ValidationResult {
    try {
      this.parseSettings();
      return { success: true, error: null };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolModelsForDeletionParams): FactorydroidModels {
    return new FactorydroidModels({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
