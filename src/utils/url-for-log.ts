import { quoteForLog, stripControlCharacters } from "./control-characters.js";
import { truncateText } from "./truncate.js";

/**
 * How an absolute URL with an authority starts: a scheme followed by `//`, or
 * `//` alone for a scheme-relative URL.
 */
const AUTHORITY_START_PATTERN = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\//;

/**
 * The characters taken as the end of user information: `@`, and the
 * fullwidth (U+FF20) and small (U+FE6B) commercial at, which a URL can hold
 * when it was typed with an input method or pasted from a document. The parser
 * refuses a URL with either of the latter in its authority, and the unparsed
 * form would print whole.
 */
const AT_SIGNS = ["@", "＠", "﹫"] as const;

/** Any of `AT_SIGNS`. */
export const AT_SIGN_PATTERN = new RegExp(`[${AT_SIGNS.join("")}]`);

/** The index of the last of `AT_SIGNS` in `text`, or -1 when it has none. */
export function lastIndexOfAtSign(text: string): number {
  return Math.max(...AT_SIGNS.map((sign) => text.lastIndexOf(sign)));
}

/** A percent-encoded `@`: the end of user information where `findEncodedUserInfoEnd` says. */
const ENCODED_AT_SIGN = "%40";

/**
 * Whether `text` is a `file:` URL with an empty authority (`file:///path`).
 * Such a URL has no room for user information by its own spelling, so an
 * `@` or a `%40` in it belongs to the path (`file:///home/me@work/repo`).
 */
export function isLocalFileUrl(text: string): boolean {
  return /^file:\/\/(?:[/?#]|$)/i.test(text);
}

/** What a non-empty query string is shown as. */
export const QUERY_PLACEHOLDER = "?…";

/** What stands in for everything after the scheme when none of it can be shown. */
const CUT_MARKER = "…";

/**
 * How long a quoted URL can get: enough for any real endpoint, and short
 * enough that a URL with a megabyte-long path does not become a megabyte-long
 * warning in a `--json` document or an MCP result.
 */
const MAX_QUOTED_URL_LENGTH = 200;

/**
 * `url` in the form a diagnostic shows it: without the parts that can hold a
 * credential, and without control characters (see `stripControlCharacters`).
 *
 * User information becomes `***@`, a non-empty query string becomes `?…`, and
 * the fragment is dropped, since any of them can carry a token
 * (`https://user:token@host/mcp`, Google's REST API key as `?key=…`,
 * `?access_token=…`, `#token=…`).
 *
 * The raw string is read before the URL parser. An unencoded `/`, `?` or `#`
 * in a password makes the parser end the authority there and take the start
 * of the password for the host or the port (`https://user:12?x@host` parses as
 * host `user` and port `12`), so the parsed form alone is not safe to print.
 * A URL with an `@` (or a fullwidth or small `@`, see `AT_SIGNS`) therefore
 * shows its scheme and `***@`, then what follows its last `@` up to the first
 * `?` or `#` after it. When a `?` or `#` comes before that `@`, the raw string
 * cannot tell a password holding one from a query string or fragment holding
 * an `@` (`?email=me@example.com&key=…`), and what follows the `@` may be the
 * rest of a query string; so nothing after the scheme is shown, only
 * `<scheme>://***…`. An `@` in the path hides the host and the path before it,
 * which is the side to err on. Only a URL without `@` shows its parsed
 * scheme, host and path; one that does not parse, or has no host, is cut at
 * its first `?` or `#`.
 *
 * A URL may also have a percent-encoded `@` as its separator
 * (`https://user:SECRET%40host/mcp`, or `https://me@corp.com:SECRET%40host/mcp`
 * after a literal `@` in the user name): when what follows its last `@` (the
 * whole URL, when it has none) does not parse to a host, its last `%40` after
 * that `@` ends the user information instead (see `findEncodedUserInfoEnd`),
 * so the password is not printed whole. As with `@`, a `%40` in the path of
 * such a URL hides the path before it.
 *
 * A `file:` URL with an empty authority (`file:///home/me@work/repo`) has no
 * user information to hide (see `isLocalFileUrl`): only its query string and
 * fragment are cut.
 *
 * The path is kept, since it is what tells one endpoint of a host from
 * another; a secret written into the path itself is not recognized.
 */
export function redactUrlForLog(url: string): string {
  const text = stripControlCharacters(url);
  if (isLocalFileUrl(text)) {
    return cutAtQueryOrFragment(text);
  }
  const start = AUTHORITY_START_PATTERN.exec(text)?.[0] ?? "";
  const at = lastIndexOfAtSign(text);
  const { encodedAt, parsed } = readAfterAtSign({ text, start, at });
  if (at === -1 && encodedAt === -1) {
    return parsed === undefined ? cutAtQueryOrFragment(text) : showParsedUrl(parsed);
  }
  // Where the separator starts in `text`, and where what follows it starts.
  const separator = encodedAt === -1 ? at : encodedAt;
  const afterSeparator = separator + (encodedAt === -1 ? 1 : ENCODED_AT_SIGN.length);
  const queryOrFragment = text.search(/[?#]/);
  if (queryOrFragment !== -1 && queryOrFragment < separator) {
    return `${start}***${CUT_MARKER}`;
  }
  return `${start}***@${cutAtQueryOrFragment(text.slice(afterSeparator))}`;
}

/**
 * Where the user information of the URL `text` ends when it is written with a
 * percent-encoded `@` (`https://user:SECRET%40host/mcp`, or
 * `https://me@corp.com:SECRET%40host/mcp` after a literal `@`): the index in
 * `text` of the last `%40` after the `@` at index `at` (anywhere, when `at` is
 * -1), or -1.
 *
 * `start` is how `text` starts: its scheme and `//`. The URL as it reads from
 * that `@` on is `start` followed by what comes after the `@` (`text` itself
 * when `at` is -1); its last `%40` is taken when it neither parses to a host
 * nor is a local file URL (see `isLocalFileUrl`). The parser reads
 * `SECRET%40host` as a port there and refuses the URL, while a URL that does
 * parse to a host has its user information, if any, before a literal `@`.
 *
 * Only `%40` itself is taken: a double-encoded `%2540` or an encoded fullwidth
 * `@` is read as a separator by no client, so it is left as it is.
 */
export function findEncodedUserInfoEnd(params: {
  text: string;
  start: string;
  at: number;
}): number {
  return readAfterAtSign(params).encodedAt;
}

/**
 * `findEncodedUserInfoEnd`, together with the URL as it reads from the `@` on
 * parsed to a host (`undefined` when it does not parse or has no host), so
 * that `redactUrlForLog` parses once.
 */
function readAfterAtSign(params: { text: string; start: string; at: number }): {
  encodedAt: number;
  parsed: URL | undefined;
} {
  const { text, start, at } = params;
  const rest = at === -1 ? text : `${start}${text.slice(at + 1)}`;
  const parsed = parseWithHost(rest);
  const encodedAt =
    parsed === undefined && !isLocalFileUrl(rest) ? rest.lastIndexOf(ENCODED_AT_SIGN) : -1;
  if (encodedAt === -1) {
    return { encodedAt, parsed };
  }
  // `rest` drops what lies between `start` and the end of the `@`.
  return { encodedAt: at === -1 ? encodedAt : encodedAt + at + 1 - start.length, parsed };
}

/** `text` parsed as a URL, when it parses and has a host. */
function parseWithHost(text: string): URL | undefined {
  if (!URL.canParse(text)) {
    return undefined;
  }
  const parsed = new URL(text);
  return parsed.host === "" ? undefined : parsed;
}

/**
 * A URL that parsed to a host, in the form a diagnostic shows it: its scheme,
 * host and path, with `?…` for a non-empty query string. Its user information
 * and fragment are left out.
 */
export function showParsedUrl(parsed: URL): string {
  const query = parsed.search === "" ? "" : QUERY_PLACEHOLDER;
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}${query}`;
}

/**
 * `redactUrlForLog(url)`, cut to `MAX_QUOTED_URL_LENGTH` characters and
 * JSON-quoted like every other value a log line carries (see `quoteForLog`).
 */
export function quoteUrlForLog(url: string): string {
  return quoteForLog(
    truncateText({
      text: redactUrlForLog(url),
      maxLength: MAX_QUOTED_URL_LENGTH,
      suffix: "…(truncated)",
    }),
  );
}

/**
 * `text` up to its first `?` or `#`, followed by `?…` when what was cut starts
 * with a non-empty query string.
 */
export function cutAtQueryOrFragment(text: string): string {
  const cut = text.search(/[?#]/);
  if (cut === -1) {
    return text;
  }
  const next = text[cut + 1];
  const hasQuery = text[cut] === "?" && next !== undefined && next !== "#";
  return `${text.slice(0, cut)}${hasQuery ? QUERY_PLACEHOLDER : ""}`;
}
