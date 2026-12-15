import type { SourceEntry } from "../config/config.js";
import type { Logger } from "../utils/logger.js";
import { redactUrlForLog } from "../utils/url-for-log.js";

/** The scheme and authority a URL starts with (`https://user:token@host`). */
const URL_AUTHORITY_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#]*)/;

/**
 * A source written as `user:token@host/owner/repo`: a URL whose scheme was
 * left out. No transport accepts it, so it only ever shows up in the error
 * that refuses it. Neither a shorthand (`owner/repo@ref:path`,
 * `github:owner/repo@ref`), an scp-like git remote (`git@host:owner/repo`) nor
 * an npm package (`@scope/name`) matches: each has a `/` or an `@` before the
 * place a password would take.
 */
const NO_SCHEME_USERINFO_PATTERN = /^[^/@:\s]+:[^/@\s]+@/;

/**
 * The characters that mark something `redactUrlForLog` hides: the end of user
 * information, a query string or a fragment. The fullwidth (U+FF20) and small
 * (U+FE6B) `@` are the ones it also reads as the end of user information.
 */
const HIDDEN_PART_PATTERN = /[@＠﹫?#]/;

/**
 * `source` in the form a log line or an error message shows it.
 *
 * A source is a URL (`https://host/owner/repo`, a git remote, an npm registry
 * or tarball URL) or a shorthand (`owner/repo@ref:path`, `github:owner/repo`,
 * `git@host:owner/repo`, an npm package name). A URL goes through
 * `redactUrlForLog`, which hides its user information, query string and
 * fragment; a shorthand cannot hold a credential and is shown as it is, since
 * its `@` introduces a ref or belongs to an scp-like remote.
 */
export function redactSourceForLog(source: string): string {
  // A URL with nothing to hide is shown as it was written, rather than in the
  // normalized form `redactUrlForLog` gives it (lower-cased host, default port
  // dropped), so that a message names the source the way the configuration
  // does.
  if (!HIDDEN_PART_PATTERN.test(source) || isUrlWithBareUserName(source)) {
    return source;
  }
  if (URL_AUTHORITY_PATTERN.test(source) || NO_SCHEME_USERINFO_PATTERN.test(source)) {
    return redactUrlForLog(source);
  }
  return source;
}

/**
 * Whether `source` is a URL of a scheme other than `http(s)` whose only `@`
 * ends a user name without a password, and which has no query string or
 * fragment: `ssh://git@host/owner/repo.git`. That user name is how the remote
 * is addressed rather than a credential (see `findCredentials`), so the URL
 * has nothing to hide.
 */
function isUrlWithBareUserName(source: string): boolean {
  const match = URL_AUTHORITY_PATTERN.exec(source);
  const scheme = match?.[1];
  const authority = match?.[2];
  if (scheme === undefined || authority === undefined || /^https?:\/\/$/i.test(scheme)) {
    return false;
  }
  const at = authority.indexOf("@");
  if (at === -1 || authority.slice(0, at).includes(":")) {
    return false;
  }
  return !HIDDEN_PART_PATTERN.test(source.slice(scheme.length + at + 1));
}

/**
 * A URL rulesync is about to request, in the form a message shows it: the
 * tarball URL a registry answered with, as opposed to a URL the user wrote.
 *
 * Such a URL is shown the way the URL parser reads it, because that reading is
 * where the request goes; so an `@` in its path stays (the tarball of a scoped
 * package is `https://registry.npmjs.org/@scope/name/-/name-1.0.0.tgz`), where
 * `redactSourceForLog` would take it for the end of user information and hide
 * the host. Only the query string is hidden, which is where a registry or a
 * CDN puts a download token. A URL that does carry user information, or does
 * not parse, falls back to `redactSourceForLog`.
 */
export function redactRequestUrlForLog(url: string): string {
  if (URL.canParse(url)) {
    const parsed = new URL(url);
    if (parsed.username === "" && parsed.password === "" && parsed.host !== "") {
      const query = parsed.search === "" ? "" : "?…";
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}${query}`;
    }
  }
  return redactSourceForLog(url);
}

/**
 * `text` with every verbatim occurrence of `source` replaced by its redacted
 * form. For text rulesync did not write itself and forwards to the user, such
 * as the message of an error a library or a child process raised, which can
 * quote the URL it was given (`git` echoes the remote in `fatal: unable to
 * access '...'`, and a failed `execFile` lists its whole command line).
 */
export function redactSourceInText(params: { text: string; source: string }): string {
  const { text, source } = params;
  const shown = redactSourceForLog(source);
  return shown === source ? text : text.replaceAll(source, shown);
}

/**
 * Where the user information of a source URL ends, when that user information
 * is a credential: any user information of an `http(s)` URL (a token is
 * commonly written as the user name alone, `https://<token>@host/...`), and a
 * `user:password` pair of any other scheme. The bare user name of an SSH URL
 * (`ssh://git@host/...`) is not a credential.
 */
function findCredentials(source: string): { scheme: string; rest: string } | undefined {
  const match = URL_AUTHORITY_PATTERN.exec(source);
  const scheme = match?.[1];
  const authority = match?.[2];
  if (scheme === undefined || authority === undefined) {
    return undefined;
  }
  const at = authority.lastIndexOf("@");
  if (at === -1) {
    return undefined;
  }
  const isHttp = /^https?:\/\/$/i.test(scheme);
  if (!isHttp && !authority.slice(0, at).includes(":")) {
    return undefined;
  }
  return { scheme, rest: source.slice(scheme.length + at + 1) };
}

/** Whether `source` is a URL that carries a credential in its user information. */
export function sourceHasCredentials(source: string): boolean {
  return findCredentials(source) !== undefined;
}

/**
 * `source` without the credential in its user information, for the places a
 * source is stored rather than fetched from (a lockfile key or field). A
 * source without a credential is returned unchanged.
 */
export function stripSourceCredentials(source: string): string {
  const found = findCredentials(source);
  return found === undefined ? source : `${found.scheme}${found.rest}`;
}

/**
 * Warn once per declared source whose URL (or npm `registry`) carries a
 * credential. `rulesync add` refuses such a source, but a configuration file
 * written by hand can hold one, and refusing it at install time would break
 * configurations that work today.
 */
export function warnAboutSourceCredentials(params: {
  sources: SourceEntry[];
  logger: Logger;
}): void {
  const { sources, logger } = params;
  for (const entry of sources) {
    if (sourceHasCredentials(entry.source)) {
      logger.warn(
        `Source "${redactSourceForLog(entry.source)}" has credentials in its URL. Rulesync keeps them out of its messages and lockfiles, but they stay readable in the configuration file. Use a credential helper, SSH authentication or a token environment variable instead.`,
      );
    }
    if (entry.registry !== undefined && sourceHasCredentials(entry.registry)) {
      logger.warn(
        `The registry "${redactSourceForLog(entry.registry)}" of source "${redactSourceForLog(entry.source)}" has credentials in its URL, which the npm transport cannot use. Remove them and set "tokenEnv" instead.`,
      );
    }
  }
}
