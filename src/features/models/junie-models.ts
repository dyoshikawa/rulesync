// JetBrains Junie mapping for the `models` feature: each model of the
// models.dev-shaped source becomes one Junie custom model profile
// (`.junie/models/<provider>--<model>.json`, or `~/.junie/models/` in global
// mode), and the default becomes `model: "custom:<profile-id>"` in Junie's
// `config.json`. Junie reads both at project scope (in a trusted project) and
// at user scope. A credential is only ever an environment variable reference
// (`${VAR}`), never a literal key.
//
// @see https://junie.jetbrains.com/docs/custom-llm-models.html
// @see https://junie.jetbrains.com/docs/junie-cli-configuration.html
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { z } from "zod/mini";

import {
  JUNIE_CONFIG_FILE_NAME,
  JUNIE_DIR,
  JUNIE_MODELS_DIR_PATH,
} from "../../constants/junie-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { quoteForLog, stripControlCharacters } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import {
  directoryExists,
  fileExists,
  listFileNames,
  readFileContentOrNull,
} from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { withoutKeys } from "../../utils/object.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord } from "../../utils/type-guards.js";
import { quoteUrlForLog } from "../../utils/url-for-log.js";
import {
  applySharedConfigPatch,
  parseSharedConfigFile,
  sharedConfigFileKey,
} from "../shared/shared-config-gateway.js";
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

const JunieProfileSchema = z.looseObject({
  id: z.optional(z.string()),
  baseUrl: z.optional(z.string()),
  apiType: z.optional(z.string()),
  displayName: z.optional(z.string()),
  providerName: z.optional(z.string()),
  apiKey: z.optional(z.string()),
  maxContextLength: z.optional(z.number()),
});

type JunieProfile = z.infer<typeof JunieProfileSchema>;

/**
 * The Junie `apiType` for each models.dev `npm` package whose protocol Junie
 * speaks with only an endpoint and a key.
 */
const JUNIE_API_TYPE_BY_NPM: Readonly<Record<string, string>> = {
  "@ai-sdk/openai-compatible": "OpenAICompletion",
  "@ai-sdk/openai": "OpenAIResponses",
  "@ai-sdk/anthropic": "Anthropic",
  "@ai-sdk/google": "Google",
};

const NPM_BY_JUNIE_API_TYPE: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(JUNIE_API_TYPE_BY_NPM).map(([npm, apiType]) => [apiType, npm]),
);

// A models.dev `api` is an OpenAI-compatible base URL, so a provider without a
// package is written with Junie's Chat Completions API type.
const JUNIE_DEFAULT_API_TYPE = "OpenAICompletion";

const trimTrailingSlashes = (url: string): string => url.replace(/\/+$/, "");

/**
 * Junie uses `baseUrl` as the complete endpoint URL and appends no path, while
 * a models.dev `api` is the base URL the AI SDK appends its path to. These are
 * the paths each API type's endpoint adds to that base URL.
 */
function endpointSuffix({ apiType, modelId }: { apiType: string; modelId: string }): string {
  switch (apiType) {
    case "OpenAIResponses":
      return "/responses";
    case "Anthropic":
      return "/messages";
    case "Google":
      return `/models/${modelId}:generateContent`;
    default:
      return "/chat/completions";
  }
}

/**
 * A URL split where its query string or fragment starts, so an endpoint path
 * is added to or removed from the path and never lands inside the query
 * string (`?api-version=…` of an Azure OpenAI deployment, say). The URL is
 * split as written, without parsing, so nothing in it is rewritten. A suffix
 * that itself holds a `?` or `#` (from a model `id`) is matched against the
 * whole URL instead, as it always was.
 */
function splitJunieUrl({ url, suffix }: { url: string; suffix: string }): {
  path: string;
  rest: string;
} {
  const index = /[?#]/.test(suffix) ? -1 : url.search(/[?#]/);
  return index === -1
    ? { path: url, rest: "" }
    : { path: url.slice(0, index), rest: url.slice(index) };
}

/**
 * A pattern for an endpoint path at the end of a URL, written plainly or with
 * its `/` and `:` percent-encoded as `%2F` and `%3A` (as a forwarding proxy's
 * target in a query string is often written), escapes in either case.
 */
function endpointSuffixPattern(suffix: string): RegExp {
  const source = [...suffix]
    .map((character) => {
      if (character === "/") return "(?:/|%2[Ff])";
      if (character === ":") return "(?::|%3[Aa])";
      return character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`${source}$`, "u");
}

/**
 * Whether a models.dev `api` as a whole, not only its path, already ends with
 * the endpoint path of its API type (plain or percent-encoded): the complete
 * endpoint URL Junie documents `baseUrl` to be, such as a forwarding proxy's
 * `https://proxy/?url=https://api.openai.com/v1/chat/completions`.
 */
function isCompleteJunieEndpoint({ api, suffix }: { api: string; suffix: string }): boolean {
  return endpointSuffixPattern(suffix).test(trimTrailingSlashes(api));
}

/**
 * The `baseUrl` of a models.dev `api`: the endpoint path of the API type is
 * added to the path, before a query string or fragment. An `api` that already
 * ends with that path, in its path or after its query string, is taken for
 * the complete endpoint URL Junie documents `baseUrl` to be, and is written as
 * is: that is how a forwarding proxy that takes the endpoint in its query
 * string (`https://proxy/?url=https://api.openai.com/v1/chat/completions`) is
 * written.
 */
function toJunieBaseUrl({
  apiType,
  api,
  modelId,
}: {
  apiType: string;
  api: string;
  modelId: string;
}): string {
  const suffix = endpointSuffix({ apiType, modelId });
  const { path, rest } = splitJunieUrl({ url: api, suffix });
  const trimmed = trimTrailingSlashes(path);
  if (trimmed.endsWith(suffix)) return `${trimmed}${rest}`;
  if (isCompleteJunieEndpoint({ api, suffix })) return trimTrailingSlashes(api);
  return `${trimmed}${suffix}${rest}`;
}

/**
 * The `baseUrl` Rulesync 49.0.0 wrote for a models.dev `api`: the endpoint
 * path added to the path, before the query string, unless the path already
 * ended with it. It differs from {@link toJunieBaseUrl} only for an `api` that
 * is a complete endpoint URL after its query string.
 */
function toV49JunieBaseUrl({
  apiType,
  api,
  modelId,
}: {
  apiType: string;
  api: string;
  modelId: string;
}): string {
  const suffix = endpointSuffix({ apiType, modelId });
  const { path, rest } = splitJunieUrl({ url: api, suffix });
  const trimmed = trimTrailingSlashes(path);
  return `${trimmed.endsWith(suffix) ? trimmed : `${trimmed}${suffix}`}${rest}`;
}

/**
 * The `baseUrl` Rulesync wrote up to 48.0.0 for a models.dev `api`: the
 * endpoint path appended to the whole `api`, after its query string or
 * fragment, unless the whole `api` already ended with it.
 */
function toEarlierJunieBaseUrl({
  apiType,
  api,
  modelId,
}: {
  apiType: string;
  api: string;
  modelId: string;
}): string {
  const suffix = endpointSuffix({ apiType, modelId });
  const trimmed = trimTrailingSlashes(api);
  return trimmed.endsWith(suffix) ? trimmed : `${trimmed}${suffix}`;
}

/** What follows the path of a URL, named for a message. */
const describeJunieUrlRest = (rest: string): string =>
  rest.startsWith("#") ? "fragment" : "query string";

/**
 * The models.dev base URL of a Junie endpoint, or `undefined` when the path of
 * the endpoint does not end with the path its API type adds: generate would
 * append that path to it again, so such a URL cannot round-trip. A query
 * string (or fragment) after the path is kept as written.
 */
function fromJunieBaseUrl({
  apiType,
  baseUrl,
  modelId,
}: {
  apiType: string;
  baseUrl: string;
  modelId: string;
}): string | undefined {
  const suffix = endpointSuffix({ apiType, modelId });
  const { path, rest } = splitJunieUrl({ url: baseUrl, suffix });
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed.endsWith(suffix) || trimmed.length === suffix.length) return undefined;
  return `${trimmed.slice(0, -suffix.length)}${rest}`;
}

// The profile ID is also the file name, so each part keeps to characters that
// are safe in a file name on every platform and cannot name a path outside the
// directory.
const JUNIE_PROFILE_ID_PART_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

// Joins the provider ID and the model key in a profile ID. A provider ID never
// contains it, so import splits a profile ID back at its first occurrence.
const JUNIE_PROFILE_ID_SEPARATOR = "--";

const JUNIE_CUSTOM_MODEL_PREFIX = "custom:";

const ENV_REFERENCE_PATTERN = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

// Profile fields the models feature has no slot for, reported on import.
const JUNIE_UNMAPPED_PROFILE_FIELDS = [
  "auth",
  "extraHeaders",
  "extraBody",
  "temperature",
  "efforts",
  "defaultEffort",
  "primaryModel",
  "fasterModel",
] as const;

// The profile fields Rulesync writes; every other field of an existing profile
// (such as `auth`, `extraHeaders`, `efforts` or `fasterModel`) is kept.
const JUNIE_MAPPED_PROFILE_FIELDS = [
  "id",
  "baseUrl",
  "apiType",
  "displayName",
  "providerName",
  "apiKey",
  "maxContextLength",
] as const;

const isPositiveInteger = (value: number | undefined): value is number =>
  value !== undefined && Number.isSafeInteger(value) && value > 0;

function isValidProviderId(id: string): boolean {
  return (
    JUNIE_PROFILE_ID_PART_PATTERN.test(id) &&
    !id.includes(JUNIE_PROFILE_ID_SEPARATOR) &&
    !id.endsWith("-")
  );
}

/**
 * The profile ID of a model: `<provider>--<model-key>`, or the provider ID
 * alone when the model's key is the provider's own ID. That second form is
 * how a hand-written profile without the separator is imported (see
 * {@link fromJunieProfileId}), so it keeps its file name and the default that
 * points at it. It depends on the two IDs only, never on how many models the
 * provider has, so adding or removing another model does not rename the
 * profile and leave a copy under the old name behind.
 */
export function toJunieProfileId({
  providerId,
  modelKey,
}: {
  providerId: string;
  modelKey: string;
}): string {
  if (providerId === modelKey) return providerId;
  return `${providerId}${JUNIE_PROFILE_ID_SEPARATOR}${modelKey}`;
}

/** Whether a profile ID is a provider ID alone, without a model key. */
function isProviderNamedJunieProfileId(profileId: string): boolean {
  return !profileId.includes(JUNIE_PROFILE_ID_SEPARATOR);
}

/**
 * The profile ID an earlier Rulesync version gave a model whose key is the
 * provider's own ID when the provider had more than one model, or `undefined`
 * for a profile ID of the `<provider>--<model-key>` form.
 */
function toLegacyJunieProfileId(profileId: string): string | undefined {
  return isProviderNamedJunieProfileId(profileId)
    ? `${profileId}${JUNIE_PROFILE_ID_SEPARATOR}${profileId}`
    : undefined;
}

/**
 * The provider ID and model key a profile ID stands for. A profile ID without
 * the separator (a hand-written profile) stands for itself on both sides, the
 * inverse of the provider-ID-only form of {@link toJunieProfileId}.
 */
function fromJunieProfileId(profileId: string): { providerId: string; modelKey: string } {
  const index = profileId.indexOf(JUNIE_PROFILE_ID_SEPARATOR);
  if (index <= 0 || index + JUNIE_PROFILE_ID_SEPARATOR.length >= profileId.length) {
    return { providerId: profileId, modelKey: profileId };
  }
  return {
    providerId: profileId.slice(0, index),
    modelKey: profileId.slice(index + JUNIE_PROFILE_ID_SEPARATOR.length),
  };
}

/**
 * The API type and base URL of a provider Junie can load, or why it is
 * skipped.
 */
function checkJunieProvider({
  id,
  provider,
}: {
  id: string;
  provider: RulesyncModelProvider;
}): { apiType: string; api: string } | { skip: string } {
  if (!isValidProviderId(id)) {
    return {
      skip: `Junie models: skipping provider "${id}": a provider ID becomes part of a profile file name, so it uses only letters, digits, ".", "_" and "-", does not start with "." or "-", does not end with "-", and does not contain "--".`,
    };
  }
  const api = provider.api === "" ? undefined : provider.api;
  if (api === undefined) {
    return {
      skip: `Junie models: skipping provider "${id}": it has no base URL (\`api\`), which a Junie custom model profile requires.`,
    };
  }
  const apiType =
    provider.npm === undefined ? JUNIE_DEFAULT_API_TYPE : JUNIE_API_TYPE_BY_NPM[provider.npm];
  if (apiType === undefined) {
    return {
      skip: `Junie models: skipping provider "${id}": its package "${provider.npm}" has no Junie \`apiType\` (Junie speaks the OpenAI Chat Completions, OpenAI Responses, Anthropic and Google APIs).`,
    };
  }
  return { apiType, api };
}

/** One model of a provider as a Junie profile, or `undefined` when it is skipped. */
function toJunieProfile({
  providerId,
  provider,
  apiType,
  api,
  modelKey,
  model,
  logger,
}: {
  providerId: string;
  provider: RulesyncModelProvider;
  apiType: string;
  api: string;
  modelKey: string;
  model: RulesyncModel;
  logger?: Logger;
}): JunieProfile | undefined {
  if (!JUNIE_PROFILE_ID_PART_PATTERN.test(modelKey)) {
    logger?.warn(
      `Junie models: skipping model "${modelKey}" of provider "${providerId}": a model key becomes part of a profile file name, so it uses only letters, digits, ".", "_" and "-" and does not start with "." or "-". The model's \`id\` may hold any value.`,
    );
    return undefined;
  }
  if (model.id === "") {
    logger?.warn(
      `Junie models: skipping model "${modelKey}" of provider "${providerId}": its id is empty.`,
    );
    return undefined;
  }
  const apiKeyEnv = provider.env?.[0];
  return {
    id: model.id,
    baseUrl: toJunieBaseUrl({ apiType, api, modelId: model.id }),
    apiType,
    ...(model.name !== undefined && model.name !== "" && { displayName: model.name }),
    ...(provider.name !== undefined && provider.name !== "" && { providerName: provider.name }),
    ...(apiKeyEnv !== undefined && { apiKey: `\${${apiKeyEnv}}` }),
    ...(isPositiveInteger(model.limit?.context) && { maxContextLength: model.limit.context }),
  };
}

/** Every profile the source yields for Junie, keyed by profile ID. */
export function toJunieProfiles({
  providers,
  logger,
}: {
  providers: Record<string, RulesyncModelProvider>;
  logger?: Logger;
}): Record<string, JunieProfile> {
  return Object.fromEntries(
    Object.entries(toJunieProfileEntries({ providers, logger })).map(([profileId, { profile }]) => [
      profileId,
      profile,
    ]),
  );
}

/** A generated profile and the models.dev `api` its `baseUrl` comes from. */
type JunieProfileEntry = { profile: JunieProfile; api: string };

/** {@link toJunieProfiles}, with the `api` each profile comes from. */
function toJunieProfileEntries({
  providers,
  logger,
}: {
  providers: Record<string, RulesyncModelProvider>;
  logger?: Logger;
}): Record<string, JunieProfileEntry> {
  const out: Record<string, JunieProfileEntry> = {};
  for (const [providerId, provider] of Object.entries(providers)) {
    if (isPrototypePollutionKey(providerId)) continue;
    const checked = checkJunieProvider({ id: providerId, provider });
    if ("skip" in checked) {
      logger?.warn(checked.skip);
      continue;
    }
    const models = Object.entries(provider.models ?? {});
    if (models.length === 0) {
      logger?.warn(
        `Junie models: provider "${providerId}" declares no models, so no profile is written for it (a Junie profile holds one model).`,
      );
      continue;
    }
    for (const [modelKey, model] of models) {
      if (isPrototypePollutionKey(modelKey)) continue;
      const profile = toJunieProfile({
        providerId,
        provider,
        apiType: checked.apiType,
        api: checked.api,
        modelKey,
        model,
        logger,
      });
      if (profile) {
        out[toJunieProfileId({ providerId, modelKey })] = { profile, api: checked.api };
      }
    }
  }
  return out;
}

// Profile fields that authenticate to the endpoint. They belong to the
// endpoint they were set for, so a merge that moves the profile to another
// endpoint does not carry them over.
const JUNIE_CREDENTIAL_PROFILE_FIELDS = ["apiKey", "auth", "extraHeaders", "extraBody"] as const;

// The model roles a profile may configure on their own. A role can hold its
// own credential fields, and one without its own `baseUrl` sends them to the
// profile's `baseUrl`.
// @see https://junie.jetbrains.com/docs/custom-llm-models.html
const JUNIE_MODEL_ROLE_FIELDS = ["primaryModel", "fasterModel"] as const;

const formatFieldList = (fields: readonly string[]): string =>
  fields.map((field) => quoteForLog(field)).join(", ");

/**
 * An endpoint URL reduced to where its requests go: the origin (scheme, host
 * and port, which `URL` writes in lower case) and the path without trailing
 * slashes. A URL that does not parse, or whose scheme has no origin, is
 * compared as written, without trailing slashes.
 */
function normalizeJunieEndpoint(url: string): string {
  if (URL.canParse(url)) {
    const parsed = new URL(url);
    if (parsed.origin !== "null") {
      return `${parsed.origin}${trimTrailingSlashes(parsed.pathname)}`;
    }
  }
  return trimTrailingSlashes(url);
}

/** The models.dev base URL a profile's endpoint comes from, when it has one. */
function junieProfileApi({
  apiType,
  baseUrl,
  id,
}: {
  apiType?: unknown;
  baseUrl: string;
  id?: unknown;
}): string | undefined {
  if (typeof apiType !== "string" || typeof id !== "string") return undefined;
  return fromJunieBaseUrl({ apiType, baseUrl, modelId: id });
}

// Characters a URL parser drops or rewrites: whitespace and backslashes.
const URL_REWRITTEN_CHARACTER = /[\s\\]/;
// A `.` or `..` path segment, plain or percent-encoded, which the parser
// resolves away.
const URL_DOT_SEGMENT = /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i;
// The authority of a URL written with `//`.
const URL_AUTHORITY = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/;

/**
 * Whether a `baseUrl` is written so that its parsed form, which the endpoint
 * comparison reads, may not show where requests go: it holds user info or a
 * fragment, a `.` or `..` path segment, a backslash, whitespace or a control
 * character, a scheme without `//`, or a host written other than as it parses
 * (see {@link hasAmbiguousJunieHost}). Such a URL is never taken for the
 * endpoint of another URL.
 */
function isAmbiguousJunieEndpoint(url: string): boolean {
  const authority = URL_AUTHORITY.exec(url)?.[1];
  if (
    URL_REWRITTEN_CHARACTER.test(url) ||
    stripControlCharacters(url) !== url ||
    url.includes("#") ||
    authority?.includes("@") === true ||
    URL_DOT_SEGMENT.test(url.split("?", 1)[0] ?? url)
  ) {
    return true;
  }
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  return (
    parsed.username !== "" ||
    parsed.password !== "" ||
    !url.toLowerCase().startsWith(`${parsed.protocol}//`) ||
    hasAmbiguousJunieHost({ authority, hostname: parsed.hostname })
  );
}

/**
 * Whether the host a URL is written with is not, in lower case, the host it
 * parses to: a non-ASCII or percent-encoded host (which IDNA maps, as it maps
 * U+3002 to `.`) or one the parser rewrites (an IPv4 shorthand such as
 * `0x7f.1`). Junie's JVM parser may resolve such a host differently.
 */
function hasAmbiguousJunieHost({
  authority,
  hostname,
}: {
  authority: string | undefined;
  hostname: string;
}): boolean {
  if (authority === undefined) return true;
  if (/[^\u0021-\u007e]/u.test(authority) || authority.includes("%")) return true;
  const host = authority.startsWith("[")
    ? authority.slice(0, authority.indexOf("]") + 1)
    : authority.replace(/:[^:]*$/, "");
  return host.toLowerCase() !== hostname;
}

/**
 * Whether an existing profile sends its requests to the endpoint the generated
 * profile names: the same origin (scheme, host and port) and path. Both sides
 * are compared by the models.dev base URL their `baseUrl` comes from, so a
 * Google model's `id` in the path, or a trailing slash, does not make another
 * endpoint; a `baseUrl` that does not end with its API type's path is
 * compared whole. Their query strings must match too, apart from an
 * Azure-shaped `api-version` (see {@link untrustedJunieQuery}): any other
 * parameter, a `${VAR}` reference included, may say where requests go (a
 * forwarding proxy's target, in whatever spelling), so a change in it makes
 * another endpoint, while a new `api-version` does not (and Azure's `api-key`
 * header would otherwise never carry over).
 * An ambiguous `baseUrl` (see {@link isAmbiguousJunieEndpoint}) is the same
 * endpoint only as the very same string. Junie requires `baseUrl`, so a file
 * without a string one has no endpoint its credentials were used with.
 */
function isSameJunieEndpoint({
  existing,
  generated,
}: {
  existing: Record<string, unknown>;
  generated: JunieProfile;
}): boolean {
  if (typeof existing.baseUrl !== "string" || generated.baseUrl === undefined) return false;
  if (existing.baseUrl === generated.baseUrl) return true;
  if (isAmbiguousJunieEndpoint(existing.baseUrl) || isAmbiguousJunieEndpoint(generated.baseUrl)) {
    return false;
  }
  if (untrustedJunieQuery(existing.baseUrl) !== untrustedJunieQuery(generated.baseUrl)) {
    return false;
  }
  const existingApi = junieProfileApi({ ...existing, baseUrl: existing.baseUrl });
  const generatedApi = junieProfileApi({ ...generated, baseUrl: generated.baseUrl });
  if (existingApi !== undefined && generatedApi !== undefined) {
    return normalizeJunieEndpoint(existingApi) === normalizeJunieEndpoint(generatedApi);
  }
  return normalizeJunieEndpoint(existing.baseUrl) === normalizeJunieEndpoint(generated.baseUrl);
}

/**
 * Whether an existing `baseUrl` is exactly what Rulesync 49.0.0 wrote for the
 * same `api` (see {@link toV49JunieBaseUrl}) where Rulesync now writes the
 * `api` as is, because it is a complete endpoint URL. The file's credentials
 * were set for this very `api`, so they are carried over to the URL now
 * written; a profile whose `api` changed gets no such pass.
 */
function isV49JunieBaseUrl({
  existing,
  generated,
  api,
}: {
  existing: Record<string, unknown>;
  generated: JunieProfile;
  api: string | undefined;
}): boolean {
  const { baseUrl } = existing;
  if (api === undefined || generated.apiType === undefined || generated.id === undefined) {
    return false;
  }
  if (typeof baseUrl !== "string") return false;
  const v49 = toV49JunieBaseUrl({ apiType: generated.apiType, api, modelId: generated.id });
  return v49 !== generated.baseUrl && trimJuniePathSlashes({ baseUrl, generated }) === v49;
}

// A URL inside a query string, plain or percent-encoded (`://`, `%3A%2F%2F`),
// the shape of a forwarding proxy's target. Used only to decide whether
// {@link warnOnJunieProxyApi} warns; endpoint comparison compares the query
// string itself (see {@link untrustedJunieQuery}).
const URL_IN_QUERY_PATTERN = /:\/\/|%3A%2F%2F/i;

/**
 * The query string of a `baseUrl` without its `api-version` parameters of an
 * Azure-shaped value (see {@link JUNIE_API_VERSION_VALUE_PATTERN}), the one
 * setting known not to say where requests go. Every other parameter is kept
 * as written, a `${VAR}` reference included: it names a variable, not a
 * secret, and a changed or added one may point a proxy elsewhere. What is
 * left keeps its order and loses trailing slashes; `""` when nothing is.
 */
function untrustedJunieQuery(baseUrl: string): string {
  const { rest } = splitJunieUrl({ url: baseUrl, suffix: "" });
  if (rest === "") return "";
  if (!rest.startsWith("?")) return trimTrailingSlashes(rest);
  return trimTrailingSlashes(
    rest
      .slice(1)
      .split("&")
      .filter((parameter) => !isAzureApiVersionParameter(parameter))
      .join("&"),
  );
}

/** Whether one query parameter is `api-version` with an Azure-shaped value. */
function isAzureApiVersionParameter(parameter: string): boolean {
  const separator = parameter.indexOf("=");
  return (
    separator > 0 &&
    JUNIE_NON_SECRET_QUERY_PARAMETERS.has(parameter.slice(0, separator)) &&
    JUNIE_API_VERSION_VALUE_PATTERN.test(parameter.slice(separator + 1))
  );
}

/** The endpoint path a generated profile's `baseUrl` ends its path with. */
function generatedJunieSuffix(generated: JunieProfile): string | undefined {
  if (generated.apiType === undefined || generated.id === undefined) return undefined;
  return endpointSuffix({ apiType: generated.apiType, modelId: generated.id });
}

/**
 * An existing `baseUrl` without the trailing slashes of its path, which may be
 * followed by a query string, so a hand-written `…/chat/completions/?v=1` is
 * recognized as the generated URL and kept as written.
 */
function trimJuniePathSlashes({
  baseUrl,
  generated,
}: {
  baseUrl: string;
  generated: JunieProfile;
}): string {
  const suffix = generatedJunieSuffix(generated);
  if (suffix === undefined) return trimTrailingSlashes(baseUrl);
  const { path, rest } = splitJunieUrl({ url: baseUrl, suffix });
  return `${trimTrailingSlashes(path)}${rest}`;
}

/**
 * Whether an existing `baseUrl` is the one earlier Rulesync versions wrote for
 * the same `api` (see {@link toEarlierJunieBaseUrl}) where Rulesync now writes
 * another: the endpoint path after the query string of `api`. That is the
 * working URL of a forwarding proxy
 * (`https://proxy/?url=https://api.openai.com/v1/chat/completions`), which
 * those versions imported and regenerated byte for byte, and the broken URL
 * of an Azure deployment (`…?api-version=1/chat/completions`). Rulesync cannot
 * tell the two apart, and a wrong keep can be corrected while a wrong rewrite
 * breaks a working profile, so such a `baseUrl` is kept as written, with its
 * credentials. The comparison is with the earlier form of this very `api`,
 * so a URL that only looks like one (`…/chat/completions?u=/chat/completions`
 * for an `api` of `…?u=`) is not taken for it.
 */
function isEarlierJunieBaseUrl({
  existing,
  generated,
  api,
}: {
  existing: Record<string, unknown>;
  generated: JunieProfile;
  api: string | undefined;
}): boolean {
  const { baseUrl } = existing;
  if (api === undefined || generated.apiType === undefined || generated.id === undefined) {
    return false;
  }
  if (typeof baseUrl !== "string" || baseUrl === generated.baseUrl) return false;
  const earlier = toEarlierJunieBaseUrl({ apiType: generated.apiType, api, modelId: generated.id });
  return earlier !== generated.baseUrl && trimTrailingSlashes(baseUrl) === earlier;
}

/**
 * Warn when Rulesync writes the endpoint path before a query string that holds
 * a URL, as a forwarding proxy's does (`https://proxy/?url=https://…/v1`):
 * such a proxy takes the endpoint in the query string. Junie uses `baseUrl`
 * as the complete endpoint URL, so the way out is to give the complete URL as
 * `api`, which {@link toJunieBaseUrl} writes as is, and the warning stops.
 */
function warnOnJunieProxyApi({
  relativePath,
  api,
  generated,
  logger,
}: {
  relativePath: string;
  api: string | undefined;
  generated: JunieProfile;
  logger?: Logger;
}): void {
  const suffix = generatedJunieSuffix(generated);
  if (!logger || api === undefined || suffix === undefined) return;
  const { path, rest } = splitJunieUrl({ url: api, suffix });
  if (!rest.startsWith("?") || !URL_IN_QUERY_PATTERN.test(rest)) return;
  // An `api` that already ends with the endpoint path is written as is.
  if (trimTrailingSlashes(path).endsWith(suffix) || isCompleteJunieEndpoint({ api, suffix })) {
    return;
  }
  // The URL helper shows a query string as `?…`, so no parameter is printed.
  logger.warn(
    `Junie models: ${relativePath} gets the \`baseUrl\` ${quoteUrlForLog(generated.baseUrl ?? "")}, with the ${quoteForLog(suffix)} path of its \`apiType\` before the query string of the provider's \`api\`, whose query string holds a URL, as a forwarding proxy's does. Junie uses \`baseUrl\` as the complete endpoint URL, so if the proxy takes the endpoint in its query string, set the provider's \`api\` to the complete endpoint URL, ending with ${quoteForLog(suffix)} (in a \`junie\` block of .rulesync/models.jsonc, so other tools keep the base URL): Rulesync writes an \`api\` that already ends with that path as is.`,
  );
}

const describeJunieEndpoint = (baseUrl: unknown): string =>
  typeof baseUrl === "string" ? `at ${quoteUrlForLog(baseUrl)}` : "without a `baseUrl`";

/**
 * The generated profile merged over an existing profile file with the same
 * ID: the fields Rulesync maps are replaced, and every other field is kept. A
 * hand-set `apiKey` is kept as well when the source names no `env`, since
 * Rulesync has nothing to put in its place, and a `baseUrl` that differs from
 * the generated one only by trailing slashes is kept as written. When the
 * merge moves the profile to another endpoint (see
 * {@link isSameJunieEndpoint}), the credential fields (`apiKey`, `auth`,
 * `extraHeaders`, `extraBody`) are not carried over, nor those of a
 * `primaryModel` or `fasterModel` without its own `baseUrl`, with a warning,
 * so they never follow the profile to an endpoint they were not set for.
 *
 * `providerNamedProfileId` is set for a profile named by its provider ID alone
 * (a model whose key is the provider's own ID), the name a hand-written
 * profile of another model can share. Such a file holding another model `id`
 * at another endpoint is left alone, with a warning; one holding another `id`
 * at the same endpoint is merged, with a warning.
 *
 * `api` is the models.dev `api` the generated profile comes from. With it, an
 * existing `baseUrl` in the form earlier versions wrote for that `api` is kept
 * (see {@link isEarlierJunieBaseUrl}), and an `api` with a URL in its query
 * string gets a warning (see {@link warnOnJunieProxyApi}).
 *
 * An existing file that is not a JSON object is left alone as well. Every
 * file left alone is reported as `undefined`.
 */
export function mergeJunieProfile({
  relativePath,
  existingContent,
  generated,
  api,
  providerNamedProfileId,
  logger,
}: {
  relativePath: string;
  existingContent: string | null;
  generated: JunieProfile;
  api?: string;
  providerNamedProfileId?: string;
  logger?: Logger;
}): Record<string, unknown> | undefined {
  if (existingContent === null || existingContent.trim() === "") {
    warnOnJunieProxyApi({ relativePath, api, generated, logger });
    return generated;
  }
  const existing = parseExistingJunieProfile({ relativePath, existingContent, logger });
  if (existing === undefined) return undefined;
  const idChanged = existing.id !== undefined && existing.id !== generated.id;
  const keepsEarlierBaseUrl = isEarlierJunieBaseUrl({ existing, generated, api });
  const sameEndpoint =
    keepsEarlierBaseUrl ||
    isV49JunieBaseUrl({ existing, generated, api }) ||
    isSameJunieEndpoint({ existing, generated });
  if (providerNamedProfileId !== undefined && idChanged && !sameEndpoint) {
    const own = quoteForLog(providerNamedProfileId);
    logger?.warn(
      `Junie models: not writing ${relativePath}: it holds a profile of the model ${quoteValueForWarning(existing.id)} ${describeJunieEndpoint(existing.baseUrl)}, not of provider ${own}'s model ${own} (${quoteValueForWarning(generated.id)} ${describeJunieEndpoint(generated.baseUrl)}). A model whose key is the provider's own ID takes the provider ID alone as its profile ID; if the file is a hand-written profile of another model, rename the file, or give the model another key in .rulesync/models.jsonc.`,
    );
    return undefined;
  }
  const { carried, droppedCredentials } = carryJunieProfileFields({
    existing,
    generated,
    sameEndpoint,
  });
  const keepsWrittenBaseUrl =
    keepsEarlierBaseUrl ||
    (typeof existing.baseUrl === "string" &&
      trimJuniePathSlashes({ baseUrl: existing.baseUrl, generated }) === generated.baseUrl);
  const merged: Record<string, unknown> = {
    ...carried,
    ...generated,
    ...(keepsWrittenBaseUrl && { baseUrl: existing.baseUrl }),
  };
  if (keepsEarlierBaseUrl && typeof existing.baseUrl === "string") {
    warnOnEarlierJunieBaseUrl({
      relativePath,
      baseUrl: existing.baseUrl,
      api,
      generated,
      logger,
    });
  } else {
    warnOnJunieProxyApi({ relativePath, api, generated, logger });
  }
  warnOnJunieProfileMerge({
    relativePath,
    existing,
    generated,
    merged,
    sharedNameProviderId: idChanged ? providerNamedProfileId : undefined,
    droppedCredentials,
    logger,
  });
  return merged;
}

/**
 * Report an existing `baseUrl` kept in the form earlier versions wrote (see
 * {@link isEarlierJunieBaseUrl}), naming the part of `api` the endpoint path
 * follows (a query string or a fragment) and the way out for each reading of
 * it: an Azure deployment moves the path, a forwarding proxy gives its
 * complete URL as `api`, which is then written as is and stops the warning.
 */
function warnOnEarlierJunieBaseUrl({
  relativePath,
  baseUrl,
  api,
  generated,
  logger,
}: {
  relativePath: string;
  baseUrl: string;
  api: string | undefined;
  generated: JunieProfile;
  logger?: Logger;
}): void {
  const suffix = generatedJunieSuffix(generated);
  if (!logger || api === undefined || suffix === undefined) return;
  const part = describeJunieUrlRest(splitJunieUrl({ url: api, suffix }).rest);
  const azureNote = part === "query string" ? " (as an Azure OpenAI deployment does)" : "";
  const proxyHint =
    part === "query string"
      ? ` If it is a forwarding proxy that takes the endpoint in its query string, set the provider's \`api\` to the file's \`baseUrl\` (in a \`junie\` block of .rulesync/models.jsonc, so other tools keep the base URL): Rulesync writes an \`api\` that already ends with the endpoint path as is, and stops warning.`
      : "";
  // The URL helper shows a query string as `?…` and drops a fragment, so no
  // parameter is printed.
  logger.warn(
    `Junie models: ${relativePath} keeps its \`baseUrl\` ${quoteUrlForLog(baseUrl)}, which has the endpoint path of its \`apiType\` after the ${part} of the provider's \`api\`, as earlier Rulesync versions wrote it; Rulesync now writes that path before the ${part}. If the endpoint takes the path before the ${part}${azureNote}, move it there by hand, to ${quoteUrlForLog(generated.baseUrl ?? "")}, or delete the \`baseUrl\` line and generate again. Deleting the line also drops the file's credential fields, as for any profile without a \`baseUrl\`.${proxyHint}`,
  );
}

/**
 * An existing profile file as a JSON object, or `undefined`, with a warning,
 * when it is not one (it is then left alone).
 */
function parseExistingJunieProfile({
  relativePath,
  existingContent,
  logger,
}: {
  relativePath: string;
  existingContent: string;
  logger?: Logger;
}): Record<string, unknown> | undefined {
  let existing: unknown;
  try {
    existing = JSON.parse(existingContent);
  } catch {
    // The parser's message quotes part of the input, which may hold a key.
    logger?.warn(
      `Junie models: not writing ${relativePath}: the existing file is not valid JSON. Fix or remove it, then generate again.`,
    );
    return undefined;
  }
  if (!isRecord(existing)) {
    logger?.warn(
      `Junie models: not writing ${relativePath}: the existing file is not a JSON object. Fix or remove it, then generate again.`,
    );
    return undefined;
  }
  return existing;
}

/**
 * The fields of an existing profile that the merge carries over: every field
 * Rulesync does not map, and a hand-set `apiKey` when the source names no
 * `env`. When the endpoint changes, the credential fields among them are left
 * out, and so are those of each model role that sends them to the profile's
 * `baseUrl`; they are reported as dropped (`primaryModel.auth` for a role's).
 */
function carryJunieProfileFields({
  existing,
  generated,
  sameEndpoint,
}: {
  existing: Record<string, unknown>;
  generated: JunieProfile;
  sameEndpoint: boolean;
}): { carried: Record<string, unknown>; droppedCredentials: string[] } {
  const keepsHandSetApiKey = generated.apiKey === undefined && typeof existing.apiKey === "string";
  const carried: Record<string, unknown> = {
    ...withoutKeys(existing, JUNIE_MAPPED_PROFILE_FIELDS),
    ...(keepsHandSetApiKey && { apiKey: existing.apiKey }),
  };
  if (sameEndpoint) return { carried, droppedCredentials: [] };
  const droppedCredentials: string[] = JUNIE_CREDENTIAL_PROFILE_FIELDS.filter((field) =>
    Object.hasOwn(carried, field),
  );
  const stripped = withoutKeys(carried, JUNIE_CREDENTIAL_PROFILE_FIELDS);
  for (const role of JUNIE_MODEL_ROLE_FIELDS) {
    const value = stripped[role];
    // A role with an endpoint of its own keeps the credentials set for it; a
    // `baseUrl` that is not an absolute URL gives it none.
    if (!isRecord(value)) continue;
    if (typeof value.baseUrl === "string" && URL.canParse(value.baseUrl)) continue;
    const roleCredentials = JUNIE_CREDENTIAL_PROFILE_FIELDS.filter((field) =>
      Object.hasOwn(value, field),
    );
    if (roleCredentials.length === 0) continue;
    stripped[role] = withoutKeys(value, JUNIE_CREDENTIAL_PROFILE_FIELDS);
    droppedCredentials.push(...roleCredentials.map((field) => `${role}.${field}`));
  }
  return { carried: stripped, droppedCredentials };
}

/**
 * What the file keeps of its own, as a clause for a warning, or `undefined`
 * when it keeps nothing. `kept` comes from the merge result.
 */
function formatJunieKeptClause(kept: readonly string[]): string | undefined {
  const unmapped = kept.filter((field) => field !== "apiKey");
  const clauses = [
    ...(unmapped.length > 0
      ? [`keeps ${formatFieldList(unmapped)}, which Rulesync has no slot for`]
      : []),
    ...(kept.includes("apiKey")
      ? ["keeps its hand-set `apiKey`, since the provider names no `env` to write in its place"]
      : []),
  ];
  return clauses.length > 0 ? `the file ${clauses.join(", and ")}` : undefined;
}

/** The warning about credential fields a merge did not carry over. */
function formatDroppedJunieCredentials({
  relativePath,
  existingBaseUrl,
  generatedBaseUrl,
  droppedCredentials,
}: {
  relativePath: string;
  existingBaseUrl: unknown;
  generatedBaseUrl: string | undefined;
  droppedCredentials: readonly string[];
}): string {
  const [subject, object, verb] =
    droppedCredentials.length === 1 ? ["it", "it", "was"] : ["they", "them", "were"];
  const fields = formatFieldList(droppedCredentials);
  const target = quoteUrlForLog(generatedBaseUrl ?? "");
  const reason =
    typeof existingBaseUrl === "string"
      ? `moves from the endpoint ${quoteUrlForLog(existingBaseUrl)} to ${target}, so Rulesync does not carry over ${fields}, which ${verb} set for the old one`
      : `has no \`baseUrl\`, so Rulesync does not carry ${fields} over to ${target}: it is not known which endpoint ${subject} ${verb} set for`;
  return `Junie models: ${relativePath} ${reason}. Set ${object} again if the new endpoint needs ${object}.`;
}

/**
 * Report what a merge into an existing profile did. The kept fields come from
 * the merge result, so the warnings name exactly what stays in the file.
 * `sharedNameProviderId` is set when a profile named by its provider ID alone
 * held another model `id`.
 */
function warnOnJunieProfileMerge({
  relativePath,
  existing,
  generated,
  merged,
  sharedNameProviderId,
  droppedCredentials,
  logger,
}: {
  relativePath: string;
  existing: Record<string, unknown>;
  generated: JunieProfile;
  merged: Record<string, unknown>;
  sharedNameProviderId: string | undefined;
  droppedCredentials: readonly string[];
  logger?: Logger;
}): void {
  if (!logger) return;
  const keptClause = formatJunieKeptClause(
    Object.keys(merged).filter((field) => !Object.hasOwn(generated, field)),
  );
  const keptSuffix = keptClause === undefined ? "" : `; ${keptClause}`;
  if (sharedNameProviderId !== undefined) {
    const own = quoteForLog(sharedNameProviderId);
    logger.warn(
      `Junie models: ${relativePath} holds a profile of the model ${quoteValueForWarning(existing.id)}, and Rulesync writes provider ${own}'s model ${own} (${quoteValueForWarning(generated.id)}) to it, because a model whose key is the provider's own ID takes the provider ID alone as its profile ID${keptSuffix}. If it is a hand-written profile of another model, rename it, or give the model another key in .rulesync/models.jsonc.`,
    );
  }
  if (droppedCredentials.length > 0) {
    logger.warn(
      formatDroppedJunieCredentials({
        relativePath,
        existingBaseUrl: existing.baseUrl,
        generatedBaseUrl: generated.baseUrl,
        droppedCredentials,
      }),
    );
  }
  if (!isDeepStrictEqual(existing, merged)) {
    logger.warn(`Junie models: updating ${relativePath} with the generated profile${keptSuffix}.`);
  }
}

/**
 * The profile file Rulesync writes for `profileId`: the generated profile
 * merged over the existing file, or `undefined` when the existing file is
 * left alone (see {@link mergeJunieProfile}).
 */
async function readMergedJunieProfile({
  outputRoot,
  profileId,
  entry,
  logger,
}: {
  outputRoot: string;
  profileId: string;
  entry: JunieProfileEntry;
  logger?: Logger;
}): Promise<Record<string, unknown> | undefined> {
  const relativePath = join(JUNIE_MODELS_DIR_PATH, `${profileId}.json`);
  return mergeJunieProfile({
    relativePath,
    existingContent: await readFileContentOrNull(join(outputRoot, relativePath)),
    generated: entry.profile,
    api: entry.api,
    ...(isProviderNamedJunieProfileId(profileId) && { providerNamedProfileId: profileId }),
    logger,
  });
}

/**
 * Warn about the same model left under the `<provider>--<provider>` name an
 * earlier Rulesync version gave a model whose key is the provider's own ID
 * while the provider had more than one model; Junie would offer both. Nothing
 * is deleted, since the file may be the user's.
 */
async function warnOnLegacyJunieProfileName({
  outputRoot,
  profileId,
  relativePath,
  logger,
}: {
  outputRoot: string;
  profileId: string;
  relativePath: string;
  logger?: Logger;
}): Promise<void> {
  const legacyProfileId = toLegacyJunieProfileId(profileId);
  if (!logger || legacyProfileId === undefined) return;
  const legacyRelativePath = join(JUNIE_MODELS_DIR_PATH, `${legacyProfileId}.json`);
  if (!(await fileExists(join(outputRoot, legacyRelativePath)))) return;
  logger.warn(
    `Junie models: ${legacyRelativePath} holds provider "${profileId}"'s model "${profileId}" under the name an earlier Rulesync version gave it while the provider had more than one model. Rulesync now always writes that model as ${relativePath}, so Junie lists it twice: remove ${legacyRelativePath} (Rulesync never deletes a profile) and point any \`custom:${legacyProfileId}\` reference at \`custom:${profileId}\`.`,
  );
}

/**
 * The profile ID the source's default names, or `undefined` (with a warning)
 * when it names no profile Rulesync writes. The default's model may be a model
 * key or a model `id` of the default provider.
 */
function toJunieDefaultProfileId({
  defaultValue,
  providers,
  profileIds,
  logger,
}: {
  defaultValue: ModelsDefault;
  providers: Record<string, RulesyncModelProvider>;
  profileIds: readonly string[];
  logger?: Logger;
}): string | undefined {
  const providerId = defaultValue.provider;
  const models = Object.hasOwn(providers, providerId)
    ? (providers[providerId]?.models ?? {})
    : undefined;
  const modelKey =
    models === undefined
      ? undefined
      : Object.hasOwn(models, defaultValue.model)
        ? defaultValue.model
        : Object.entries(models).find(([, model]) => model.id === defaultValue.model)?.[0];
  const profileId =
    modelKey === undefined || models === undefined
      ? undefined
      : toJunieProfileId({ providerId, modelKey });
  if (profileId === undefined || !profileIds.includes(profileId)) {
    logger?.warn(
      `Junie models: not writing the default model: "${providerId}/${defaultValue.model}" is not a model Rulesync writes a Junie profile for.`,
    );
    return undefined;
  }
  return profileId;
}

function fromJunieDefault(config: Record<string, unknown>): ModelsDefault | undefined {
  const { model } = config;
  if (typeof model !== "string" || !model.startsWith(JUNIE_CUSTOM_MODEL_PREFIX)) {
    return undefined;
  }
  const profileId = model.slice(JUNIE_CUSTOM_MODEL_PREFIX.length);
  if (profileId === "") return undefined;
  const { providerId, modelKey } = fromJunieProfileId(profileId);
  const candidate = { provider: providerId, model: modelKey };
  return ModelsDefaultSchema.safeParse(candidate).success ? candidate : undefined;
}

type ImportedProfile = { profileId: string; profile: JunieProfile };

function fromJunieApiKey({
  profileId,
  apiKey,
  logger,
}: {
  profileId: string;
  apiKey: string | undefined;
  logger?: Logger;
}): string[] | undefined {
  if (apiKey === undefined) return undefined;
  const name = ENV_REFERENCE_PATTERN.exec(apiKey.trim())?.[1];
  if (name === undefined) {
    logger?.warn(
      `Junie models: the \`apiKey\` of profile ${quoteForLog(profileId)} is not a \`\${VAR}\` reference, so it is not imported. Set it as an \`env\` name in .rulesync/models.jsonc.`,
    );
    return undefined;
  }
  return [name];
}

// Query parameters a provider documents as plain settings, never as a key.
// Azure OpenAI versions its REST API with `api-version` and takes the key in
// the `api-key` header.
// @see https://learn.microsoft.com/en-us/azure/ai-foundry/openai/reference#rest-api-versioning
const JUNIE_NON_SECRET_QUERY_PARAMETERS: ReadonlySet<string> = new Set(["api-version"]);

// The values Azure OpenAI documents for `api-version`: a date (`2024-10-21`),
// a dated preview (`2025-04-01-preview`), and the v1 API's `v1` and `preview`.
// Some other Azure services capitalize the dated preview
// (`2023-07-01-Preview`, as Azure AI Search did), which is accepted too. A
// value of any other shape (`sk-…`, say) may be a key put in the wrong
// parameter, so it is not imported.
// @see https://learn.microsoft.com/en-us/azure/ai-foundry/openai/reference#rest-api-versioning
// @see https://learn.microsoft.com/en-us/azure/ai-foundry/openai/api-version-lifecycle
// @see https://github.com/Azure/azure-rest-api-specs/blob/main/specification/ai/data-plane/OpenAI.v1/azure-v1-v1-generated.json (`AzureAIFoundryModelsApiVersion`)
const JUNIE_API_VERSION_VALUE_PATTERN = /^(?:\d{4}-\d{2}-\d{2}(?:-[Pp]review)?|v1|preview)$/;

// `@`, and the fullwidth and small forms a URL can hold (see `url-for-log.ts`).
const AT_SIGN_PATTERN = /[@\uFF20\uFE6B]/u;

// A percent-encoded `?` or `#`, which a server or proxy may decode into the
// start of a query string or fragment.
const ENCODED_QUERY_OR_FRAGMENT_PATTERN = /%3F|%23/i;

/**
 * Whether a URL holds user information: an `@` (or its fullwidth or small
 * form) in the authority as written, or a user name or password as parsed
 * (which also catches `https:\\user:pass@host` and `https:user:pass@host`).
 */
function hasJunieUserInfo(url: string): boolean {
  const authority = URL_AUTHORITY.exec(url)?.[1];
  if (authority !== undefined && AT_SIGN_PATTERN.test(authority)) return true;
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  return parsed.username !== "" || parsed.password !== "";
}

/**
 * Whether what follows the path of an imported `api` may go into
 * `.rulesync/models.jsonc`, which holds no literal keys. A query string can
 * carry a key under any name (`api-key`, `code`, `sig`, a bare token), so it
 * is imported only when every parameter is `name=value` with either a value
 * that is exactly a `${VAR}` reference or `api-version` with a value of a
 * documented shape (see {@link JUNIE_API_VERSION_VALUE_PATTERN}). A fragment,
 * a `;` (a separator some servers split on) or an `@` in the path beside a
 * query string is never imported. The query string is what follows the first
 * `?` before any `#`.
 */
function isImportableJunieUrlRest({ path, rest }: { path: string; rest: string }): boolean {
  if (rest === "") return true;
  if (!rest.startsWith("?") || rest.includes("#") || rest.includes(";")) return false;
  if (AT_SIGN_PATTERN.test(path)) return false;
  return rest
    .slice(1)
    .split("&")
    .every((parameter) => isTrustedJunieQueryParameter(parameter));
}

/**
 * Whether one `name=value` query parameter is a setting the import allow list
 * trusts: a value that is exactly a `${VAR}` reference, or a name from
 * {@link JUNIE_NON_SECRET_QUERY_PARAMETERS} with a documented value shape.
 */
function isTrustedJunieQueryParameter(parameter: string): boolean {
  const separator = parameter.indexOf("=");
  if (separator <= 0) return false;
  const name = parameter.slice(0, separator);
  const value = parameter.slice(separator + 1);
  return (
    ENV_REFERENCE_PATTERN.test(value) ||
    (JUNIE_NON_SECRET_QUERY_PARAMETERS.has(name) && JUNIE_API_VERSION_VALUE_PATTERN.test(value))
  );
}

// The way out every refused `baseUrl` shares, and the form a refused query
// string gets, which adds that generate accepts any query string.
const JUNIE_HAND_WRITTEN_API_HINT =
  "To manage this profile with Rulesync, write the provider's `api` by hand in .rulesync/models.jsonc and keep keys in `apiKey` or `extraHeaders`.";
const JUNIE_HAND_WRITTEN_QUERY_HINT =
  "To manage this profile with Rulesync, write the provider's `api` by hand in .rulesync/models.jsonc (generate accepts any query string there) and keep keys in `apiKey` or `extraHeaders`.";

/**
 * Why an imported `baseUrl`, whose models.dev base URL is `api`, may hold a
 * key and is not imported, as a message clause, or `undefined` when it is
 * imported. `api` is checked rather than `baseUrl`, so the endpoint path a
 * model `id` with a `?` or `#` adds is not taken for a query string, and a
 * query string such an `id` hides (`…/v1?key=…/models/a?b:generateContent`)
 * is still checked.
 */
function junieImportRefusal({
  baseUrl,
  api,
}: {
  baseUrl: string;
  api: string;
}): { reason: string; hint: string } | undefined {
  if (hasJunieUserInfo(baseUrl)) {
    return {
      reason: "with user information, which may hold a key",
      hint: JUNIE_HAND_WRITTEN_API_HINT,
    };
  }
  const split = splitJunieUrl({ url: api, suffix: "" });
  if (ENCODED_QUERY_OR_FRAGMENT_PATTERN.test(split.path)) {
    return {
      reason:
        'with a percent-encoded "?" or "#" ("%3F", "%23") in its path, which may stand for a query string or fragment that holds a key',
      hint: JUNIE_HAND_WRITTEN_API_HINT,
    };
  }
  if (!isImportableJunieUrlRest(split)) {
    const reason = `with a ${describeJunieUrlRest(split.rest)} that Rulesync does not import, since it may hold a key: only \`api-version\` parameters with a value of the shape Azure OpenAI documents (a \`YYYY-MM-DD\` date, optionally followed by \`-preview\` or \`-Preview\`, or \`v1\` or \`preview\`) and parameters whose value is a \`\${VAR}\` reference are imported, and never beside a fragment, a ";" or an "@"`;
    return { reason, hint: JUNIE_HAND_WRITTEN_QUERY_HINT };
  }
  return undefined;
}

/**
 * The models.dev base URL an imported profile's `baseUrl` stands for, or
 * `undefined`, with a warning, when the profile is not imported for it.
 */
function importJunieApi({
  profileId,
  apiType,
  baseUrl,
  modelId,
  logger,
}: {
  profileId: string;
  apiType: string;
  baseUrl: string;
  modelId: string;
  logger?: Logger;
}): string | undefined {
  // No warning below shows the URL, a parameter or a value: a key can sit in
  // any of them.
  const suffix = endpointSuffix({ apiType, modelId });
  const split = splitJunieUrl({ url: baseUrl, suffix });
  const api = fromJunieBaseUrl({ apiType, baseUrl, modelId });
  if (api === undefined && split.rest !== "" && isCompleteJunieEndpoint({ api: baseUrl, suffix })) {
    const part = describeJunieUrlRest(split.rest);
    const azureHint =
      part === "query string"
        ? " If the endpoint takes that path before the query string instead (as an Azure OpenAI deployment does; Rulesync up to 48.0.0 wrote such a URL with the path after it), move the path there by hand and import again."
        : "";
    logger?.warn(
      `Junie models: profile ${quoteForLog(profileId)} has a \`baseUrl\` whose ${part}, not its path, ends with the ${quoteForLog(suffix)} path of its \`apiType\` ${quoteForLog(apiType)}, so it is not imported: its ${part} may hold a key. If it is a forwarding proxy that takes the endpoint in its ${part}, set the provider's \`api\` by hand to this complete URL (in a \`junie\` block of .rulesync/models.jsonc, so other tools keep the base URL), and keep keys in \`apiKey\` or \`extraHeaders\`: Rulesync writes an \`api\` that already ends with that path as is.${azureHint} Generate keeps an existing \`baseUrl\` of this form as written.`,
    );
    return undefined;
  }
  if (api === undefined) {
    logger?.warn(
      `Junie models: profile ${quoteForLog(profileId)} has a \`baseUrl\` that does not end with the ${quoteForLog(suffix)} path of its \`apiType\` ${quoteForLog(apiType)}, so it is not imported (generate would append that path to it again; a query string may follow the path).`,
    );
    return undefined;
  }
  const refusal = junieImportRefusal({ baseUrl, api });
  if (refusal !== undefined) {
    logger?.warn(
      `Junie models: profile ${quoteForLog(profileId)} has a \`baseUrl\` ${refusal.reason}, so it is not imported. ${refusal.hint}`,
    );
    return undefined;
  }
  return api;
}

/** The provider fields a profile implies, or `undefined` when it is skipped. */
function fromJunieProfile({
  profileId,
  profile,
  logger,
}: ImportedProfile & { logger?: Logger }):
  | { provider: Omit<RulesyncModelProvider, "models">; modelId: string; model: RulesyncModel }
  | undefined {
  const { id, baseUrl, apiType } = profile;
  if (!id || !baseUrl || !apiType) {
    logger?.warn(
      `Junie models: profile ${quoteForLog(profileId)} lacks one of \`id\`, \`baseUrl\` and \`apiType\`, so it is not imported.`,
    );
    return undefined;
  }
  const npm = NPM_BY_JUNIE_API_TYPE[apiType];
  if (npm === undefined) {
    logger?.warn(
      `Junie models: profile ${quoteForLog(profileId)} uses the \`apiType\` ${quoteForLog(apiType)}, which has no models.dev package, so it is not imported.`,
    );
    return undefined;
  }
  const api = importJunieApi({ profileId, apiType, baseUrl, modelId: id, logger });
  if (api === undefined) return undefined;
  const unmapped = JUNIE_UNMAPPED_PROFILE_FIELDS.filter((field) => Object.hasOwn(profile, field));
  if (unmapped.length > 0) {
    logger?.warn(
      `Junie models: profile ${quoteForLog(profileId)} sets ${unmapped.map((field) => `\`${field}\``).join(", ")}, which .rulesync/models.jsonc has no slot for, so ${unmapped.length === 1 ? "it is" : "they are"} not imported.`,
    );
  }
  const env = fromJunieApiKey({ profileId, apiKey: profile.apiKey, logger });
  return {
    provider: {
      ...(profile.providerName !== undefined && { name: profile.providerName }),
      api,
      ...(env !== undefined && { env }),
      npm,
    },
    modelId: id,
    model: {
      id,
      ...(profile.displayName !== undefined && { name: profile.displayName }),
      ...(isPositiveInteger(profile.maxContextLength) && {
        limit: { context: profile.maxContextLength },
      }),
    },
  };
}

/**
 * Profiles grouped back into providers by the provider ID their profile ID
 * names. Profiles of one provider that disagree on a provider field keep the
 * first profile's value.
 */
function fromJunieProfiles({
  profiles,
  logger,
}: {
  profiles: ImportedProfile[];
  logger?: Logger;
}): Record<string, RulesyncModelProvider> {
  const out: Record<string, RulesyncModelProvider> = {};
  const converted = new Map<string, NonNullable<ReturnType<typeof fromJunieProfile>>>();
  const convert = (imported: ImportedProfile): void => {
    const entry = fromJunieProfile({ ...imported, logger });
    if (entry) converted.set(imported.profileId, entry);
  };
  // `<p>--<p>` stands for the same model as `<p>`, the name Rulesync writes.
  // When `<p>` is importable, the older name is ignored before it is read, so
  // it contributes nothing (neither the model nor the provider's endpoint, key
  // or name) and gets no warning of its own.
  const isLegacyName = (profileId: string): boolean => {
    const { providerId, modelKey } = fromJunieProfileId(profileId);
    return profileId !== providerId && providerId === modelKey;
  };
  for (const imported of profiles) {
    if (!isLegacyName(imported.profileId)) convert(imported);
  }
  for (const imported of profiles) {
    if (!isLegacyName(imported.profileId)) continue;
    const { providerId } = fromJunieProfileId(imported.profileId);
    if (!converted.has(providerId)) {
      convert(imported);
      continue;
    }
    logger?.warn(
      `Junie models: ignoring profile ${quoteForLog(imported.profileId)}: it stands for the same model as profile ${quoteForLog(providerId)} (provider ${quoteForLog(providerId)}'s model ${quoteForLog(providerId)}), the name Rulesync writes, which is imported instead. Remove the one Junie should not list.`,
    );
  }
  // Grouped in the profiles' order, so a provider keeps its first profile's values.
  for (const { profileId } of profiles) {
    const entry = converted.get(profileId);
    if (entry === undefined) continue;
    const { providerId, modelKey } = fromJunieProfileId(profileId);
    if (isPrototypePollutionKey(providerId) || isPrototypePollutionKey(modelKey)) continue;
    const existing = Object.hasOwn(out, providerId) ? out[providerId] : undefined;
    if (existing === undefined) {
      out[providerId] = { ...entry.provider, models: { [modelKey]: entry.model } };
      continue;
    }
    const { models, ...existingProvider } = existing;
    if (!isDeepStrictEqual(existingProvider, entry.provider)) {
      logger?.warn(
        `Junie models: profile ${quoteForLog(profileId)} disagrees with another profile of provider ${quoteForLog(providerId)} on its endpoint, API type, key or provider name; the provider keeps the first profile's values.`,
      );
    }
    out[providerId] = { ...existing, models: { ...models, [modelKey]: entry.model } };
  }
  return out;
}

/**
 * Warns about `provider` and `effort` keys beside the `model` a default
 * rewrites: Rulesync does not own them, but `provider` names a bring-your-own-key provider
 * for a built-in model and `effort` must be one the new profile supports, so
 * either may no longer fit a `custom:` model.
 */
function warnStaleJunieModelKeys({
  existingContent,
  filePath,
  logger,
}: {
  existingContent: string;
  filePath: string;
  logger?: Logger;
}): void {
  if (!logger || existingContent.trim() === "") return;
  let config: Record<string, unknown>;
  try {
    config = parseSharedConfigFile({
      fileKey: sharedConfigFileKey(junieConfigPaths()),
      fileContent: existingContent,
      filePath,
    });
  } catch {
    // The gateway reports an unparseable file itself.
    return;
  }
  const stale = (["provider", "effort"] as const).filter((key) => config[key] !== undefined);
  if (stale.length > 0) {
    logger.warn(
      `Junie models: ${filePath} also sets ${stale.map((key) => `\`${key}\``).join(" and ")} beside the default \`model\` Rulesync writes; Rulesync leaves ${stale.length === 1 ? "it" : "them"} as is, so check that ${stale.length === 1 ? "it fits" : "they fit"} the custom model profile.`,
    );
  }
}

const junieConfigPaths = (): ToolModelsSettablePaths => ({
  relativeDirPath: JUNIE_DIR,
  relativeFilePath: JUNIE_CONFIG_FILE_NAME,
});

/**
 * One Junie custom model profile. Rulesync writes it, and never deletes it:
 * the directory also holds profiles users write by hand, so a profile that is
 * no longer generated may be the user's.
 */
export class JunieModelProfile extends ToolFile {
  override isDeletable(): boolean {
    return false;
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }
}

/**
 * Models generator for **JetBrains Junie**. Its main file is Junie's
 * `config.json`, which carries the default (`model`); each model is an
 * auxiliary custom model profile.
 */
export class JunieModels extends ToolModels {
  private readonly profiles: ImportedProfile[];
  private readonly defaultValue: ModelsDefault | undefined;
  private readonly logger: Logger | undefined;

  constructor(
    params: ConstructorParameters<typeof ToolModels>[0] & {
      profiles?: ImportedProfile[];
      logger?: Logger;
    },
  ) {
    super(params);
    this.profiles = params.profiles ?? [];
    this.logger = params.logger;
    let config: Record<string, unknown> = {};
    try {
      config = parseSharedConfigFile({
        fileKey: sharedConfigFileKey(junieConfigPaths()),
        fileContent: this.fileContent ?? "",
      });
    } catch {
      // Import of an unreadable config reads no default; a write refuses it in
      // the gateway instead.
    }
    this.defaultValue = fromJunieDefault(config);
  }

  /** config.json carries every other Junie setting, hooks included. */
  override isDeletable(): boolean {
    return false;
  }

  /** Without a default, nothing is written to config.json; never create it empty. */
  override shouldSkipCreationWhenPayloadEmpty(): boolean {
    return true;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolModelsSettablePaths {
    return junieConfigPaths();
  }

  private static async readProfiles({
    outputRoot,
    logger,
  }: {
    outputRoot: string;
    logger?: Logger;
  }): Promise<ImportedProfile[]> {
    const dirPath = join(outputRoot, JUNIE_MODELS_DIR_PATH);
    const out: ImportedProfile[] = [];
    if (!(await directoryExists(dirPath))) return out;
    const fileNames = await listFileNames(dirPath, { nameFilter: (n) => n.endsWith(".json") });
    for (const fileName of fileNames.toSorted()) {
      const profileId = fileName.slice(0, -".json".length);
      if (profileId === "" || isPrototypePollutionKey(profileId)) continue;
      const content = await readFileContentOrNull(join(dirPath, fileName));
      if (content === null) continue;
      const relativePath = join(JUNIE_MODELS_DIR_PATH, fileName);
      let raw: unknown;
      try {
        raw = JSON.parse(content);
      } catch {
        // The parser's message quotes part of the input, which may hold a key.
        logger?.warn(`Junie models: skipping ${relativePath}: it is not valid JSON.`);
        continue;
      }
      const result = JunieProfileSchema.safeParse(raw);
      if (!result.success) {
        logger?.warn(`Junie models: skipping ${relativePath}: ${formatError(result.error)}`);
        continue;
      }
      out.push({ profileId, profile: result.data });
    }
    return out;
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolModelsFromFileParams): Promise<JunieModels> {
    const paths = this.getSettablePaths({ global });
    const fileContent = await readFileContentOrNull(
      join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
    );
    return new JunieModels({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: fileContent ?? "",
      validate,
      global,
      profiles: await this.readProfiles({ outputRoot, logger }),
      logger,
    });
  }

  /**
   * config.json with the default applied when the source declares one: Junie
   * users set `model` there by hand too, so a file without a `default` leaves
   * it alone.
   */
  static async fromRulesyncModels({
    outputRoot = process.cwd(),
    rulesyncModels,
    validate = true,
    global = false,
    logger,
  }: ToolModelsFromRulesyncModelsParams): Promise<JunieModels> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const { providers, default: defaultValue } = forTargetModelConfig({
      config: rulesyncModels.getJson(),
      toolTarget: "junie",
    });
    let fileContent = existingContent;
    if (defaultValue) {
      // Profiles are recomputed silently here; their warnings come from
      // `getAuxiliaryFiles`, which writes them.
      const entries = toJunieProfileEntries({ providers });
      let profileId = toJunieDefaultProfileId({
        defaultValue,
        providers,
        profileIds: Object.keys(entries),
        logger,
      });
      const entry = profileId === undefined ? undefined : entries[profileId];
      if (
        profileId !== undefined &&
        entry !== undefined &&
        (await readMergedJunieProfile({ outputRoot, profileId, entry })) === undefined
      ) {
        // `custom:<id>` would name a profile Rulesync did not write: a
        // hand-written profile of another model under the same name, or a file
        // Junie cannot load.
        const customModel = `${JUNIE_CUSTOM_MODEL_PREFIX}${profileId}`;
        logger?.warn(
          `Junie models: not writing the default model: Rulesync leaves ${join(JUNIE_MODELS_DIR_PATH, `${profileId}.json`)} alone (see the warning about that file), so \`${customModel}\` would name a profile Rulesync did not write. If ${join(paths.relativeDirPath, paths.relativeFilePath)} still sets \`model\` to \`${customModel}\` from an earlier generate, Junie uses that file as it is.`,
        );
        profileId = undefined;
      }
      if (profileId !== undefined) {
        warnStaleJunieModelKeys({ existingContent, filePath, logger });
        fileContent = applySharedConfigPatch({
          fileKey: sharedConfigFileKey(paths),
          feature: "models",
          existingContent,
          patch: { model: `${JUNIE_CUSTOM_MODEL_PREFIX}${profileId}` },
          filePath,
          logger,
        });
      }
    }
    return new JunieModels({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
      logger,
    });
  }

  /** One custom model profile per model Junie can load. */
  static override async getAuxiliaryFiles({
    outputRoot = process.cwd(),
    global = false,
    rulesyncModels,
    logger,
  }: {
    outputRoot?: string;
    global?: boolean;
    rulesyncModels: RulesyncModels;
    logger?: Logger;
  }): Promise<ToolFile[]> {
    const { providers } = forTargetModelConfig({
      config: rulesyncModels.getJson(),
      toolTarget: "junie",
    });
    const files: ToolFile[] = [];
    for (const [profileId, entry] of Object.entries(toJunieProfileEntries({ providers, logger }))) {
      const relativeFilePath = `${profileId}.json`;
      const relativePath = join(JUNIE_MODELS_DIR_PATH, relativeFilePath);
      await warnOnLegacyJunieProfileName({ outputRoot, profileId, relativePath, logger });
      const merged = await readMergedJunieProfile({ outputRoot, profileId, entry, logger });
      if (merged === undefined) continue;
      files.push(
        new JunieModelProfile({
          outputRoot,
          relativeDirPath: JUNIE_MODELS_DIR_PATH,
          relativeFilePath,
          fileContent: JSON.stringify(merged, null, 2),
          global,
        }),
      );
    }
    return files;
  }

  hasModelsContent(): boolean {
    return this.profiles.length > 0 || this.defaultValue !== undefined;
  }

  toRulesyncModels(): RulesyncModels {
    return this.toRulesyncModelsDefault({
      json: {
        providers: fromJunieProfiles({ profiles: this.profiles, logger: this.logger }),
        ...(this.defaultValue !== undefined && { default: this.defaultValue }),
      },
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
  }: ToolModelsForDeletionParams): JunieModels {
    return new JunieModels({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      global,
    });
  }
}
