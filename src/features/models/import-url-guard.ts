// The screen every models importer runs on a base URL before writing it as a
// provider's `api` in `.rulesync/models.jsonc`, a file meant to be committed
// and shared, which holds no literal keys: a URL can carry a key in its user
// information, in path parameters or in its query string, under any name
// (`api_key`, `code`, `sig`, a bare token). `rulesync convert` runs the same
// importers. Generate still writes whatever `api` the source file declares,
// so a URL refused here can be written there by hand.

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

/**
 * Another form of a whole-value environment variable reference that the tool
 * an importer reads resolves (OpenCode's `{env:VAR}`, Pi's `$VAR`), accepted
 * as a query value beside `${VAR}`. `form` names it in messages.
 */
export type ToolEnvReference = { pattern: RegExp; form: string };

// A percent-encoded `?`, `#` or `;`, encoded once or more (`%3F`, `%253F`),
// which a server or proxy may decode into the start of a query string, a
// fragment or path parameters.
const ENCODED_DELIMITER_PATTERN = /%(?:25)*(?:3F|23|3B)/i;

// How a URL's authority starts: a scheme followed by `//`, or by `\\` (which
// URL parsers read as `//` for http and https), or `//` alone (a
// scheme-relative URL). The authority runs to the path, query or fragment.
const AUTHORITY_PATTERN = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?[/\\]{2}([^/\\?#]*)/;

// What a URL written without `//` starts with, up to its path, query or
// fragment: a tool that adds a scheme reads `svc:key@host/v1` as user
// information and a host.
const LEADING_SEGMENT_PATTERN = /^[^/\\?#]*/;

// A percent-encoded `@`, encoded once or more (`%40`, `%2540`), which a client
// that decodes the authority reads as the end of user information.
const ENCODED_AT_SIGN_PATTERN = /%(?:25)*40/i;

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
 * form, or a percent-encoded one) in what may be read as its authority (see
 * `AUTHORITY_PATTERN` and `LEADING_SEGMENT_PATTERN`), or a user name or
 * password as parsed.
 */
function hasUserInfo(url: string): boolean {
  const authority =
    AUTHORITY_PATTERN.exec(url)?.[1] ?? LEADING_SEGMENT_PATTERN.exec(url)?.[0] ?? "";
  if (AT_SIGN_PATTERN.test(authority) || ENCODED_AT_SIGN_PATTERN.test(authority)) return true;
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
 * trusts: a value that is exactly a `${VAR}` reference (or the tool's own
 * reference form), or `api-version` with a documented value shape (see
 * {@link isAzureApiVersionParameter}).
 */
function isTrustedQueryParameter({
  parameter,
  toolEnvReference,
}: {
  parameter: string;
  toolEnvReference?: ToolEnvReference;
}): boolean {
  const separator = parameter.indexOf("=");
  if (separator <= 0) return false;
  const value = parameter.slice(separator + 1);
  return (
    ENV_REFERENCE_VALUE_PATTERN.test(value) ||
    toolEnvReference?.pattern.test(value) === true ||
    isAzureApiVersionParameter(parameter)
  );
}

/**
 * Whether what follows the path of an imported URL may go into
 * `.rulesync/models.jsonc`. A query string is imported only when every
 * parameter is `name=value` with either a value that is exactly an environment
 * variable reference or `api-version` with a value of a documented shape. A
 * fragment, a `;` (a separator some servers split on) or an `@` in the path
 * beside a query string is never imported. The query string is what follows
 * the first `?` before any `#`.
 */
function isImportableUrlRest({
  path,
  rest,
  toolEnvReference,
}: {
  path: string;
  rest: string;
  toolEnvReference?: ToolEnvReference;
}): boolean {
  if (rest === "") return true;
  if (!rest.startsWith("?") || rest.includes("#") || rest.includes(";")) return false;
  if (AT_SIGN_PATTERN.test(path)) return false;
  return rest
    .slice(1)
    .split("&")
    .every((parameter) => isTrustedQueryParameter({ parameter, toolEnvReference }));
}

type UrlImportRefusal = {
  /** Why the URL may hold a key, as a message clause that names no part of it. */
  reason: string;
  /** Whether it is refused for what follows its path rather than for the URL itself. */
  queryString: boolean;
};

/**
 * Why a URL, or a URL path, read from a tool config may hold a key in its path
 * or in what follows it, and is not imported, or `undefined` when it may be
 * imported. User information is not checked here (see
 * {@link baseUrlImportRefusal}). No reason shows the URL, a parameter or a
 * value.
 */
export function urlRestImportRefusal({
  url,
  toolEnvReference,
}: {
  url: string;
  toolEnvReference?: ToolEnvReference;
}): UrlImportRefusal | undefined {
  const split = splitAtQuery(url);
  if (split.path.includes(";") || ENCODED_DELIMITER_PATTERN.test(split.path)) {
    return {
      reason:
        'with a ";", or a percent-encoded "?", "#" or ";" (such as "%3F" or "%253F"), in its path, where what follows may be read as parameters, a query string or a fragment, which may hold a key',
      queryString: false,
    };
  }
  if (!isImportableUrlRest({ ...split, toolEnvReference })) {
    const references = toolEnvReference
      ? `a \`\${VAR}\` or \`${toolEnvReference.form}\` reference`
      : "a `${VAR}` reference";
    return {
      reason: `with a ${describeUrlRest(split.rest)} that Rulesync does not import, since it may hold a key: only \`api-version\` parameters with a value of the shape Azure OpenAI documents (a \`YYYY-MM-DD\` date, optionally followed by \`-preview\` or \`-Preview\`, or \`v1\` or \`preview\`) and parameters whose value is ${references} are imported, and never beside a fragment, a ";" or an "@"`,
      queryString: true,
    };
  }
  return undefined;
}

/**
 * Why a base URL read from a tool config may hold a key and is not imported,
 * or `undefined` when it may be imported. `baseUrl` is the URL as the tool
 * config has it, checked for user information; `api` is the models.dev base
 * URL imported for it (Junie removes an endpoint path from `baseUrl`), whose
 * path and query string are checked (see {@link urlRestImportRefusal}). No
 * reason shows the URL, a parameter or a value.
 */
export function baseUrlImportRefusal({
  baseUrl,
  api = baseUrl,
  toolEnvReference,
}: {
  baseUrl: string;
  api?: string;
  toolEnvReference?: ToolEnvReference;
}): UrlImportRefusal | undefined {
  if (hasUserInfo(baseUrl)) {
    return { reason: "with user information, which may hold a key", queryString: false };
  }
  return urlRestImportRefusal({ url: api, toolEnvReference });
}

/**
 * Whether a provider's base URL may be imported as its `api`, by
 * `rulesync import` and by `rulesync convert` alike. When it may not, warns
 * that the provider is skipped: without its endpoint the provider would send
 * its requests, and the key named in `env`, to the package's default host
 * instead. The warning names the field but shows neither the URL nor a
 * parameter nor its value, since a key can sit in any of them.
 */
export function isImportableBaseUrl({
  label,
  providerId,
  field,
  baseUrl,
  toolEnvReference,
  logger,
}: {
  /** The importer, as its other warnings start (`OpenCode models`). */
  label: string;
  providerId: string;
  /** The tool config field the URL was read from (`settings.baseURL`). */
  field: string;
  baseUrl: string;
  toolEnvReference?: ToolEnvReference;
  logger?: Logger;
}): boolean {
  const refusal = baseUrlImportRefusal({ baseUrl, toolEnvReference });
  if (refusal === undefined) return true;
  logger?.warn(
    `${label}: provider ${quoteForLog(providerId)} has a base URL (\`${field}\`) ${refusal.reason}, so the provider is skipped: it is not imported or converted, and writing a tool config whose provider list Rulesync owns (such as OpenCode's or Pi's) then removes it, even when the default model names it. To keep it, declare it by hand in .rulesync/models.jsonc with its \`api\`${refusal.queryString ? " (generate accepts any query string there)" : ""} and keep keys in the environment variables its \`env\` names.`,
  );
  return false;
}
