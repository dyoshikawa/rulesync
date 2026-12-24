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
import type { ModelsDefault } from "./rulesync-models.js";

/** The authority of a URL written with `//`. */
export const URL_AUTHORITY_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/;

// Query parameters a provider documents as plain settings, never as a key.
// Azure OpenAI versions its REST API with `api-version` and takes the key in
// the `api-key` header. The name is compared in lower case: some profiles spell
// it `API-VERSION`, and the value alone decides whether it may hold a key.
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

// The characters that end a path and start a query string, a fragment or
// path parameters (`;api_key=…`, which some servers split off), and a
// parameter added with `&` to a URL that has no `?` (`…/v1&api_key=…`).
const PATH_DELIMITER_PATTERN = /[?#;]|&[^/&=]*=/;

// How a URL's authority starts: a scheme followed by `//`, or by `\\` (which
// URL parsers read as `//` for http and https), or `//` alone (a
// scheme-relative URL). The authority runs, as RFC 3986 reads it, to the first
// `/`, `?` or `#`. A `\` does not end it: WHATWG parsers end an http(s) host
// there, but the URL parser of Python's standard library (behind the HTTP
// client Hermes Agent uses) reads `https://DOMAIN\user:pass@host` as user
// information and a host.
const AUTHORITY_PATTERN = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?[/\\]{2}([^/?#]*)/;

// What a URL written without `//` starts with, up to its path, query or
// fragment: a tool that adds a scheme reads `svc:key@host/v1` as user
// information and a host.
const LEADING_SEGMENT_PATTERN = /^[^/?#]*/;

// What follows the first `//` or `\\`, and the first `:/` or `:\`, before the
// query string or fragment, up to the next `/`, `?` or `#`: the authority of a
// URL whose scheme is written as a variable (`${SCHEME}://`, `{env:SCHEME}://`,
// `http${S}://`) or has something in front of it (a no-break space, which some
// tools trim), which `AUTHORITY_PATTERN` does not take for a scheme. URL parsers
// read one slash after an http scheme, or three, as two. Each is looked for on
// its own, since the variable can hold the other (`{file:/run/scheme}://…`).
const UNANCHORED_AUTHORITY_PATTERNS = [
  /^[^?#]*?[/\\]{2}[/\\]*([^/?#]*)/,
  /^[^?#]*?:[/\\]+([^/?#]*)/,
];

const URL_TAB_OR_NEWLINE_PATTERN = /[\t\n\r]/g;

/**
 * `url` without what WHATWG URL parsers strip before they read it: C0 controls
 * and spaces at either end, and every tab, line feed and carriage return.
 * Scanned rather than matched, so a long run of spaces costs linear time.
 */
function stripUrlParserIgnoredCharacters(url: string): string {
  let start = 0;
  let end = url.length;
  while (start < end && url.charCodeAt(start) <= 0x20) start += 1;
  while (end > start && url.charCodeAt(end - 1) <= 0x20) end -= 1;
  return url.slice(start, end).replace(URL_TAB_OR_NEWLINE_PATTERN, "");
}

// A percent-encoded ASCII character. Only these are decoded: every character
// the screen looks for is ASCII.
const ASCII_ESCAPE_PATTERN = /%([0-7][0-9A-Fa-f])/g;

// How many times a part of a URL is percent-decoded before the screen gives up
// on it: each of a client, a proxy and a server may decode it once.
const MAX_DECODING_ROUNDS = 8;

/**
 * `text` percent-decoded again and again until it no longer changes, so that a
 * delimiter encoded once or more, in any mix (`%3F`, `%253F`, `%25%33F`), shows
 * as itself; `undefined` when it still changes after `MAX_DECODING_ROUNDS`.
 */
function decodeRepeatedly(text: string): string | undefined {
  let current = text;
  for (let round = 0; round < MAX_DECODING_ROUNDS; round += 1) {
    const next = current.replace(ASCII_ESCAPE_PATTERN, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (next === current) return current;
    current = next;
  }
  return undefined;
}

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
 * form), as written or percent-encoded once or more, in what may be read as
 * its authority (see `AUTHORITY_PATTERN`, `LEADING_SEGMENT_PATTERN` and
 * `UNANCHORED_AUTHORITY_PATTERNS`), or a user name or password as parsed. The
 * URL is screened as a URL parser reads it, without the characters it strips
 * (`https:/<TAB>/DOMAIN\user:pass@host` is `https://DOMAIN\user:pass@host`).
 */
function hasUserInfo(url: string): boolean {
  const stripped = stripUrlParserIgnoredCharacters(url);
  const authorities = [
    AUTHORITY_PATTERN.exec(stripped)?.[1] ?? LEADING_SEGMENT_PATTERN.exec(stripped)?.[0] ?? "",
    ...UNANCHORED_AUTHORITY_PATTERNS.map((pattern) => pattern.exec(stripped)?.[1] ?? ""),
  ];
  for (const authority of authorities) {
    const decoded = decodeRepeatedly(authority);
    if (decoded === undefined || AT_SIGN_PATTERN.test(decoded)) return true;
  }
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  return parsed.username !== "" || parsed.password !== "";
}

/** Whether one query parameter is `api-version` with an Azure-shaped value. */
export function isAzureApiVersionParameter(parameter: string): boolean {
  const separator = parameter.indexOf("=");
  return (
    separator > 0 &&
    NON_SECRET_QUERY_PARAMETERS.has(parameter.slice(0, separator).toLowerCase()) &&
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
  // A `?` with nothing after it is no query string.
  if (rest === "" || rest === "?") return true;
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
  // The path as a URL parser reads it: `%3<TAB>F` is `%3F`.
  const path = decodeRepeatedly(stripUrlParserIgnoredCharacters(split.path));
  if (path === undefined || PATH_DELIMITER_PATTERN.test(path)) {
    return {
      reason:
        'with a ";", an "&name=value", or a "?", "#" or ";" percent-encoded once or more (such as "%3F", "%253F" or "%25%33F"), in its path, where what follows may be read as parameters, a query string or a fragment, which may hold a key',
      queryString: false,
    };
  }
  if (!isImportableUrlRest({ path, rest: split.rest, toolEnvReference })) {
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
  skippedProviderIds,
  logger,
}: {
  /** The importer, as its other warnings start (`OpenCode models`). */
  label: string;
  providerId: string;
  /** The tool config field the URL was read from (`settings.baseURL`). */
  field: string;
  baseUrl: string;
  toolEnvReference?: ToolEnvReference;
  /** Collects the id of a skipped provider, for {@link defaultUnlessSkipped}. */
  skippedProviderIds?: Set<string>;
  logger?: Logger;
}): boolean {
  const refusal = baseUrlImportRefusal({ baseUrl, toolEnvReference });
  if (refusal === undefined) return true;
  skippedProviderIds?.add(providerId);
  logger?.warn(
    `${label}: provider ${quoteForLog(providerId)} has a base URL (\`${field}\`) ${refusal.reason}, so the provider is skipped: it is not imported or converted, and writing a tool config whose provider list Rulesync owns (such as OpenCode's or Pi's) then removes it. To keep it, declare it by hand in .rulesync/models.jsonc with its \`api\`${refusal.queryString ? " (generate accepts any query string there)" : ""} and keep keys in the environment variables its \`env\` names.`,
  );
  return false;
}

/**
 * The imported default model, or `undefined`, with a warning, when it names a
 * provider skipped for its base URL (see {@link isImportableBaseUrl}): kept,
 * it would name a provider `.rulesync/models.jsonc` does not declare, and a
 * tool config written from it would point its default at a provider the same
 * write removes.
 */
export function defaultUnlessSkipped({
  label,
  defaultValue,
  skippedProviderIds,
  logger,
}: {
  /** The importer, as its other warnings start (`OpenCode models`). */
  label: string;
  defaultValue: ModelsDefault | undefined;
  skippedProviderIds: ReadonlySet<string>;
  logger?: Logger;
}): ModelsDefault | undefined {
  if (defaultValue === undefined || !skippedProviderIds.has(defaultValue.provider)) {
    return defaultValue;
  }
  logger?.warn(
    `${label}: the default model names provider ${quoteForLog(defaultValue.provider)}, which is skipped for its base URL, so the default is not imported or converted either.`,
  );
  return undefined;
}
