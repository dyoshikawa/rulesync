import { quoteForLog, stripControlCharacters } from "./control-characters.js";

/** A scheme followed by `//`: how an absolute URL with an authority starts. */
const SCHEME_WITH_AUTHORITY_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/** What a non-empty query string is shown as. */
const QUERY_PLACEHOLDER = "?…";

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
 * A URL with an `@` anywhere therefore shows its scheme, `***@` and what
 * follows its last `@`, cut at the first `?` or `#` after it; when that `@`
 * sits in the path or the query, this hides more than it needs to, which is
 * the side to err on. Only a URL without `@` shows its parsed scheme, host and
 * path; one that does not parse, or has no host, is cut at its first `?` or
 * `#`.
 *
 * The path is kept, since it is what tells one endpoint of a host from
 * another; a secret written into the path itself is not recognized.
 */
export function redactUrlForLog(url: string): string {
  const text = stripControlCharacters(url);
  const at = text.lastIndexOf("@");
  if (at !== -1) {
    const scheme = SCHEME_WITH_AUTHORITY_PATTERN.exec(text)?.[0] ?? "";
    return `${scheme}***@${cutAtQueryOrFragment(text.slice(at + 1))}`;
  }
  if (URL.canParse(text)) {
    const parsed = new URL(text);
    if (parsed.host !== "") {
      const query = parsed.search === "" ? "" : QUERY_PLACEHOLDER;
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}${query}`;
    }
  }
  return cutAtQueryOrFragment(text);
}

/**
 * `redactUrlForLog(url)`, JSON-quoted like every other value a log line
 * carries (see `quoteForLog`).
 */
export function quoteUrlForLog(url: string): string {
  return quoteForLog(redactUrlForLog(url));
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
