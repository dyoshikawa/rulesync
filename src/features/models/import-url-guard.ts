// The screen every models importer runs on a base URL before writing it as a
// provider's `api` in `.rulesync/models.jsonc`, a file meant to be committed
// and shared, which holds no literal keys: a URL can carry a key in its user
// information or in its query string, under any name (`api_key`, `code`,
// `sig`, a bare token). Generate still writes whatever `api` the source file
// declares, so a URL refused here can be written there by hand.

import { quoteForLog } from "../../utils/control-characters.js";
import type { Logger } from "../../utils/logger.js";
import { AT_SIGN_PATTERN } from "../../utils/url-for-log.js";

/** The authority of a URL written with `//`. */
export const URL_AUTHORITY_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/;

// Query parameters a provider documents as plain settings, never as a key.
// Azure OpenAI versions its REST API with `api-version` and takes the key in
// the `api-key` header.
// @see https://learn.microsoft.com/en-us/azure/ai-foundry/openai/reference#rest-api-versioning
const NON_SECRET_QUERY_PARAMETERS: ReadonlySet<string> = new Set(["api-version"]);

// The values Azure OpenAI documents for `api-version`: a date (`2024-10-21`),
// a dated preview (`2025-04-01-preview`), and the v1 API's `v1` and `preview`.
// Some other Azure services capitalize the dated preview
// (`2023-07-01-Preview`, as Azure AI Search did), which is accepted too. A
// value of any other shape (`sk-…`, say) may be a key put in the wrong
// parameter, so it is not imported.
// @see https://learn.microsoft.com/en-us/azure/ai-foundry/openai/reference#rest-api-versioning
// @see https://learn.microsoft.com/en-us/azure/ai-foundry/openai/api-version-lifecycle
// @see https://github.com/Azure/azure-rest-api-specs/blob/main/specification/ai/data-plane/OpenAI.v1/azure-v1-v1-generated.json (`AzureAIFoundryModelsApiVersion`)
const API_VERSION_VALUE_PATTERN = /^(?:\d{4}-\d{2}-\d{2}(?:-[Pp]review)?|v1|preview)$/;

// A query value that is exactly a `${VAR}` reference: it names a variable,
// not a secret.
const ENV_REFERENCE_VALUE_PATTERN = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

// A percent-encoded `?` or `#`, which a server or proxy may decode into the
// start of a query string or fragment.
const ENCODED_QUERY_OR_FRAGMENT_PATTERN = /%3F|%23/i;

/** A URL split, as written, where its query string or fragment starts. */
function splitAtQuery(url: string): { path: string; rest: string } {
  const index = url.search(/[?#]/);
  return index === -1
    ? { path: url, rest: "" }
    : { path: url.slice(0, index), rest: url.slice(index) };
}

/** What follows the path of a URL, named for a message. */
export const describeUrlRest = (rest: string): string =>
  rest.startsWith("#") ? "fragment" : "query string";

/**
 * Whether a URL holds user information: an `@` (or its fullwidth or small
 * form) in the authority as written, or a user name or password as parsed
 * (which also catches `https:\\user:pass@host` and `https:user:pass@host`).
 */
function hasUserInfo(url: string): boolean {
  const authority = URL_AUTHORITY_PATTERN.exec(url)?.[1];
  if (authority !== undefined && AT_SIGN_PATTERN.test(authority)) return true;
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  return parsed.username !== "" || parsed.password !== "";
}

/** Whether one query parameter is `api-version` with an Azure-shaped value. */
export function isAzureApiVersionParameter(parameter: string): boolean {
  const separator = parameter.indexOf("=");
  return (
    separator > 0 &&
    NON_SECRET_QUERY_PARAMETERS.has(parameter.slice(0, separator)) &&
    API_VERSION_VALUE_PATTERN.test(parameter.slice(separator + 1))
  );
}

/**
 * Whether one `name=value` query parameter is a setting the import allow list
 * trusts: a value that is exactly a `${VAR}` reference, or `api-version` with
 * a documented value shape (see {@link isAzureApiVersionParameter}).
 */
function isTrustedQueryParameter(parameter: string): boolean {
  const separator = parameter.indexOf("=");
  if (separator <= 0) return false;
  return (
    ENV_REFERENCE_VALUE_PATTERN.test(parameter.slice(separator + 1)) ||
    isAzureApiVersionParameter(parameter)
  );
}

/**
 * Whether what follows the path of an imported `api` may go into
 * `.rulesync/models.jsonc`. A query string is imported only when every
 * parameter is `name=value` with either a value that is exactly a `${VAR}`
 * reference or `api-version` with a value of a documented shape. A fragment,
 * a `;` (a separator some servers split on) or an `@` in the path beside a
 * query string is never imported. The query string is what follows the first
 * `?` before any `#`.
 */
function isImportableUrlRest({ path, rest }: { path: string; rest: string }): boolean {
  if (rest === "") return true;
  if (!rest.startsWith("?") || rest.includes("#") || rest.includes(";")) return false;
  if (AT_SIGN_PATTERN.test(path)) return false;
  return rest
    .slice(1)
    .split("&")
    .every((parameter) => isTrustedQueryParameter(parameter));
}

type BaseUrlImportRefusal = {
  /** Why the URL may hold a key, as a message clause that names no part of it. */
  reason: string;
  /** Whether it is refused for what follows its path rather than for the URL itself. */
  queryString: boolean;
};

/**
 * Why a base URL read from a tool config may hold a key and is not imported,
 * or `undefined` when it may be imported. `baseUrl` is the URL as the tool
 * config has it, checked for user information; `api` is the models.dev base
 * URL imported for it (Junie removes an endpoint path from `baseUrl`), whose
 * path and query string are checked. No reason shows the URL, a parameter or
 * a value.
 */
export function baseUrlImportRefusal({
  baseUrl,
  api = baseUrl,
}: {
  baseUrl: string;
  api?: string;
}): BaseUrlImportRefusal | undefined {
  if (hasUserInfo(baseUrl)) {
    return { reason: "with user information, which may hold a key", queryString: false };
  }
  const split = splitAtQuery(api);
  if (ENCODED_QUERY_OR_FRAGMENT_PATTERN.test(split.path)) {
    return {
      reason:
        'with a percent-encoded "?" or "#" ("%3F", "%23") in its path, which may stand for a query string or fragment that holds a key',
      queryString: false,
    };
  }
  if (!isImportableUrlRest(split)) {
    return {
      reason: `with a ${describeUrlRest(split.rest)} that Rulesync does not import, since it may hold a key: only \`api-version\` parameters with a value of the shape Azure OpenAI documents (a \`YYYY-MM-DD\` date, optionally followed by \`-preview\` or \`-Preview\`, or \`v1\` or \`preview\`) and parameters whose value is a \`\${VAR}\` reference are imported, and never beside a fragment, a ";" or an "@"`,
      queryString: true,
    };
  }
  return undefined;
}

/**
 * Whether a provider's base URL may be imported as its `api`. When it may
 * not, warns that the provider is not imported: without its endpoint the
 * provider would send its requests, and the key named in `env`, to the
 * package's default host instead. The warning names the field but shows
 * neither the URL nor a parameter nor its value, since a key can sit in any
 * of them.
 */
export function isImportableBaseUrl({
  label,
  providerId,
  field,
  baseUrl,
  logger,
}: {
  /** The importer, as its other warnings start (`OpenCode models`). */
  label: string;
  providerId: string;
  /** The tool config field the URL was read from (`settings.baseURL`). */
  field: string;
  baseUrl: string;
  logger?: Logger;
}): boolean {
  const refusal = baseUrlImportRefusal({ baseUrl });
  if (refusal === undefined) return true;
  logger?.warn(
    `${label}: provider ${quoteForLog(providerId)} has a base URL (\`${field}\`) ${refusal.reason}, so it is not imported. To manage this provider with Rulesync, write its \`api\` by hand in .rulesync/models.jsonc${refusal.queryString ? " (generate accepts any query string there)" : ""} and keep keys in the environment variables its \`env\` names.`,
  );
  return false;
}
