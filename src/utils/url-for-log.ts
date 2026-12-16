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

/** What a non-empty query string is shown as. */
const QUERY_PLACEHOLDER = "?…";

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
 * A URL with no `@` that does not parse to a host may still have a
 * percent-encoded one as its separator (`https://user:SECRET%40host/mcp`): the
 * parser reads `SECRET%40host` as a port and refuses it. Its last `%40` is then
 * taken as the `@`, so the password is not printed whole.
 *
 * The path is kept, since it is what tells one endpoint of a host from
 * another; a secret written into the path itself is not recognized.
 */
export function redactUrlForLog(url: string): string {
  const text = stripControlCharacters(url);
  const separator = findUserInfoSeparator(text);
  if (separator !== undefined) {
    const start = AUTHORITY_START_PATTERN.exec(text)?.[0] ?? "";
    const queryOrFragment = text.search(/[?#]/);
    if (queryOrFragment !== -1 && queryOrFragment < separator.index) {
      return `${start}***${CUT_MARKER}`;
    }
    return `${start}***@${cutAtQueryOrFragment(text.slice(separator.index + separator.length))}`;
  }
  const parsed = parseWithHost(text);
  if (parsed !== undefined) {
    const query = parsed.search === "" ? "" : QUERY_PLACEHOLDER;
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${query}`;
  }
  return cutAtQueryOrFragment(text);
}

/**
 * Where the user information of `text` ends: its last `@` (see `AT_SIGNS`),
 * or, when it has none and does not parse to a host, its last `%40`.
 */
function findUserInfoSeparator(text: string): { index: number; length: number } | undefined {
  const at = Math.max(...AT_SIGNS.map((sign) => text.lastIndexOf(sign)));
  if (at !== -1) {
    return { index: at, length: 1 };
  }
  if (parseWithHost(text) !== undefined) {
    return undefined;
  }
  const encodedAt = text.lastIndexOf("%40");
  return encodedAt === -1 ? undefined : { index: encodedAt, length: "%40".length };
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
function cutAtQueryOrFragment(text: string): string {
  const cut = text.search(/[?#]/);
  if (cut === -1) {
    return text;
  }
  const next = text[cut + 1];
  const hasQuery = text[cut] === "?" && next !== undefined && next !== "#";
  return `${text.slice(0, cut)}${hasQuery ? QUERY_PLACEHOLDER : ""}`;
}
