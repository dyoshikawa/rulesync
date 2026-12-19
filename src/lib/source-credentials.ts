import type { SourceEntry } from "../config/config.js";
import { ALL_GIT_PROVIDERS } from "../types/git-provider.js";
import type { Logger } from "../utils/logger.js";
import {
  AT_SIGN_PATTERN,
  cutAtQueryOrFragment,
  findEncodedUserInfoEnd,
  isLocalFileUrl,
  lastIndexOfAtSign,
  redactUrlForLog,
  showParsedUrl,
} from "../utils/url-for-log.js";

/** The scheme and authority a URL starts with (`https://user:token@host`). */
const URL_AUTHORITY_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#]*)/;

/**
 * What marks a part `redactUrlForLog` can hide: the end of user information
 * (an `@`, see `AT_SIGN_PATTERN`, or a percent-encoded one, see
 * `findEncodedUserInfoEnd`), a query string or a fragment.
 */
const HIDDEN_PART_PATTERN = /[@＠﹫?#]|%40/;

/**
 * The shapes of a source that are certainly not a URL, and so cannot hold a
 * credential even though they hold an `@`:
 *
 * - a repository shorthand, `[provider:]owner/repo[@ref][:path]`, where the
 *   `/` between owner and repository comes before the `@`; the ref and the
 *   path may hold an `@` of their own (`owner/repo@pkg@1.0.0`,
 *   `owner/repo@v1:skills/@scope/x`);
 * - an apm dependency with a ref, `owner/repo[/sub/path]#ref`;
 * - an scp-like git remote, `user@host:path`, whose user is an SSH login;
 * - an npm package, `@scope/name[@version]` or `name@version` (an apm
 *   `plugin@marketplace` reads the same way);
 * - a local path, which starts with `/` (one, not two), `./`, `../` or `~`
 *   and holds no `:` and no control character.
 *
 * Anything else is taken for a URL, however it is spelled: a rejected source
 * is printed by the error that rejects it, and a URL with a leading space, a
 * single `/` after the scheme, or no scheme at all is rejected.
 */
const SHORTHAND_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `^(?:(?:${ALL_GIT_PROVIDERS.join("|")}):)?[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:@[^\\s:＠﹫?#]*)?(?::[^\\s＠﹫?#]*)?$`,
  ),
  /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+#[^\s:@＠﹫?#]+$/,
  /^(?:\/(?!\/)|\.\.?\/|~)[^:?#＠﹫\p{Cc}]*$/u,
  /^[A-Za-z0-9_.+-]+@[A-Za-z0-9.-]+:[A-Za-z0-9_.+/~-]+$/,
  /^@[A-Za-z0-9~-][A-Za-z0-9._~-]*\/[A-Za-z0-9~-][A-Za-z0-9._~-]*(?:@[A-Za-z0-9._~^<>=*+-]+)?$/,
  /^[A-Za-z0-9._~-]+@[A-Za-z0-9._~^<>=*+-]+$/,
];

function isShorthand(source: string): boolean {
  return SHORTHAND_PATTERNS.some((pattern) => pattern.test(source));
}

/**
 * An authority that is plainly a host with an optional numeric port: empty
 * (`file:///path`), `localhost`, a dotted name or address, or a bracketed IPv6
 * address. An unencoded `/` in a password or a token ends the authority early
 * (`https://token/rest@host/...`), and what is left then is rarely a dotted
 * name, so only an authority of this shape is trusted to be the real host.
 */
const PLAIN_HOST_PATTERN =
  /^(?:|localhost|(?:[A-Za-z0-9-]+\.)+[A-Za-z0-9-]+|\[[0-9A-Fa-f:.]+\])(?::\d+)?$/;

/**
 * The host of an SSH URL that has a login name and no password, with an
 * optional numeric port. It need not be dotted: an internal server or an
 * alias of `~/.ssh/config` is commonly a single label.
 */
const SSH_HOST_PATTERN = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d+)?$/;

/** The hosts `parseSource` knows, without user information, with an optional numeric port. */
const KNOWN_HOST_PATTERN = /^(?:www\.)?(?:github|gitlab)\.com(?::\d+)?$/i;

/**
 * What a host looks like in a path: it ends with a dotted label that starts
 * with a letter of any script (`fake.invalid`, unlike the `1.0` of a
 * version), is `localhost` or an IPv4 or bracketed address, or holds a `:` or
 * a `\`.
 */
const HOST_LIKE_PATTERN =
  /[:\\]|\.\p{L}[\p{L}\p{N}-]*\.?$|^localhost$|^\d{1,3}(?:\.\d{1,3}){3}$|^\[/iu;

/**
 * Whether the path of a URL (without its query string and fragment) can be
 * trusted to hold no user information, given the URL's authority. An
 * unencoded `/` in a token ends the authority early, and when the token is
 * dotted what is left looks like a host (`https://to.ken/x@real.host/o/r`),
 * so an `@` in the path may be the end of user information, with the real
 * host behind it.
 *
 * - After a host `parseSource` knows, every `@` belongs to the path
 *   (`https://github.com/o/r/tree/feature@2/skills`).
 * - After any other host, a single `@` is trusted, and only when the rest of
 *   its path segment does not look like a host (see `HOST_LIKE_PATTERN`), and
 *   either the path ends with that segment (`/tree/release@1.0`) or the `@`
 *   starts it (`/@scope/name`).
 *
 * Everything else is not trusted, which also hides some harmless paths on a
 * host that is not known (`/name@1.2.3-beta.rc`, `/@my.scope/name`, a path
 * with two `@`).
 */
function isPathFreeOfUserInfo(params: { authority: string; path: string }): boolean {
  const { authority, path } = params;
  if (KNOWN_HOST_PATTERN.test(authority)) {
    return true;
  }
  const first = path.search(AT_SIGN_PATTERN);
  if (first === -1) {
    return true;
  }
  const last = lastIndexOfAtSign(path);
  if (first !== last || path.charAt(first) !== "@") {
    return false;
  }
  const tail = path.slice(first + 1);
  const slash = tail.indexOf("/");
  if (slash !== -1 && path.charAt(first - 1) !== "/") {
    return false;
  }
  return !HOST_LIKE_PATTERN.test(slash === -1 ? tail : tail.slice(0, slash));
}

/** The schemes whose user information is a login name rather than a secret. */
function isSshScheme(scheme: string): boolean {
  return /^(?:git\+)?ssh:\/\/$/i.test(scheme);
}

/**
 * `source` in the form a log line or an error message shows it.
 *
 * A source is a URL (`https://host/owner/repo`, a git remote, an npm registry
 * URL) or a shorthand (see `SHORTHAND_PATTERNS`). A shorthand is shown as it
 * is. Everything else with an `@`, a `%40`, a `?` or a `#` (see
 * `HIDDEN_PART_PATTERN`) is trimmed and goes through
 * `redactUrlForLog`, which hides user information, query string and fragment,
 * with two exceptions that keep an ordinary source readable:
 *
 * - a URL whose authority is plainly a host (see `PLAIN_HOST_PATTERN`) keeps
 *   an `@` in its path where that cannot be the end of user information (see
 *   `isPathFreeOfUserInfo`: `https://github.com/o/r/tree/release@1.0`,
 *   `https://npm.pkg.example.com/@scope/`), and loses only its query string
 *   and fragment. A `file:///` URL has an empty authority by its own
 *   spelling, so its whole path is kept (`file:///home/me@work/repo`);
 * - an SSH URL keeps a user name without a password (`ssh://git@host/o/r`),
 *   which is how the remote is addressed (see `findCredentials`).
 */
export function redactSourceForLog(source: string): string {
  // Nothing to hide: shown as written, rather than in the normalized form
  // `redactUrlForLog` gives a URL (lower-cased host, default port dropped).
  if (!HIDDEN_PART_PATTERN.test(source) || isShorthand(source)) {
    return source;
  }
  const text = source.trim();
  if (isUrlFreeOfUserInfo(text)) {
    const shown = cutAtQueryOrFragment(text);
    return shown === text ? source : shown;
  }
  return redactUrlForLog(text);
}

/**
 * Whether `text` is a URL with a plain host and nothing that can be a
 * credential in front of it or in its path: the two exceptions described at
 * `redactSourceForLog`.
 */
function isUrlFreeOfUserInfo(text: string): boolean {
  const match = URL_AUTHORITY_PATTERN.exec(text);
  const scheme = match?.[1];
  const authority = match?.[2];
  if (scheme === undefined || authority === undefined) {
    return false;
  }
  if (authority === "") {
    // A local file: its whole path is a path.
    return isLocalFileUrl(text);
  }
  const at = authority.indexOf("@");
  const host = authority.slice(at + 1);
  const hasOnlyLoginName =
    at !== -1 && isSshScheme(scheme) && !/[:@＠﹫]/.test(authority.slice(0, at));
  if (at !== -1 && !hasOnlyLoginName) {
    return false;
  }
  if (!(hasOnlyLoginName ? SSH_HOST_PATTERN : PLAIN_HOST_PATTERN).test(host)) {
    return false;
  }
  const path = text.slice(scheme.length + authority.length).split(/[?#]/)[0] ?? "";
  return isPathFreeOfUserInfo({ authority, path });
}

/**
 * A URL rulesync is about to request, in the form a message shows it: the
 * tarball URL a registry answered with, as opposed to a URL the user wrote.
 *
 * Such a URL is shown the way the URL parser reads it, because that reading is
 * where the request goes; so an `@` in its path stays (the tarball of a scoped
 * package is `https://registry.npmjs.org/@scope/name/-/name-1.0.0.tgz`)
 * whatever its host looks like. Only the query string is hidden, which is
 * where a registry or a CDN puts a download token. A URL that does carry user
 * information, or does not parse, falls back to `redactSourceForLog`.
 */
export function redactRequestUrlForLog(url: string): string {
  if (URL.canParse(url)) {
    const parsed = new URL(url);
    if (parsed.username === "" && parsed.password === "" && parsed.host !== "") {
      return showParsedUrl(parsed);
    }
  }
  return redactSourceForLog(url);
}

/** A secret shorter than this is not searched for on its own: it would match ordinary words. */
const MIN_STANDALONE_SECRET_LENGTH = 4;

/**
 * A piece of user information that an unencoded `/`, `?` or `#` split off is
 * searched for on its own only from this length on. A token is long, while
 * the shorter pieces are mostly the path words of a harmless URL whose `@` is
 * taken for the end of user information (`skills` in
 * `https://git-server/team/skills@v1`), which rulesync's own messages also use.
 */
const MIN_SECRET_PART_LENGTH = 8;

/**
 * How many such pieces (and how many query parameter values) are searched for
 * at most. Each one costs a pass over the forwarded text, and a source can be
 * split into thousands of them; the first and the last ones are kept, which is
 * where a token ends up (taken for the host, or right in front of the `@`; the
 * first or the last parameter). A token in a piece between them stays visible
 * where forwarded text quotes that piece apart from the rest of the source.
 */
const MAX_SECRET_PARTS = 32;

/**
 * The strings of `source` that must not show up anywhere: its user
 * information, the password in it, its query string, and the percent-decoded
 * form of each (a tool can print either spelling). Empty for a shorthand, for
 * an SSH login name, and for a URL without user information or query string.
 *
 * With a password, the user name alone is not one of them: it is an ordinary
 * word (`git`, `token`, `oauth2`) that forwarded text may use for something
 * else. User information of a single part is the secret itself (a token
 * written as the user name), so it is replaced wherever it occurs, at the
 * price of also hiding that word where it means something else.
 *
 * When an unencoded `/`, `?` or `#` in the user information ended the
 * authority early, a tool that reads the URL its own way prints the pieces
 * apart, so two more kinds of string are searched for:
 *
 * - the user information without the separators it ends with, which `git`
 *   takes for the host (`Could not resolve host: SECRET.invalid` for
 *   `https://SECRET.invalid/@host.example/o/r`);
 * - each piece of its secret part (the password, or the whole user
 *   information) of at least `MIN_SECRET_PART_LENGTH` characters, up to
 *   `MAX_SECRET_PARTS` of them: the `0123456789abcdef` of
 *   `https://to.ken/0123456789abcdef@host.example/o/r`. A shorter piece stays
 *   visible on its own (`to.ken` there). A longer one is hidden even where it
 *   is harmless, which is accepted: for `https://git-server/team/skills@v1`,
 *   whose `@` reads as the end of user information, forwarded text shows
 *   `git-server` as `***` (and `team` and `skills` as they are).
 *
 * The query string is searched for whole, but only when one of its values is
 * long enough to be a secret (see `hasSecretQueryValue`): a tool that prints
 * the URL in its own spelling (a lower-cased host, a dropped default port)
 * keeps the query string, where a token can sit (`?access_token=…`), as it
 * was. Each value of a `name=value` parameter of at least
 * `MIN_SECRET_PART_LENGTH` characters is searched for on its own as well, up
 * to `MAX_SECRET_PARTS` of them, for a tool that prints one parameter rather
 * than the whole query string (`access_token=…` out of `?a=1&access_token=…`).
 * A parameter without `=` is left to the search for the whole query string:
 * on its own it is mostly a word (`?download`) that forwarded text also uses.
 */
function findSecrets(source: string): string[] {
  const secrets = new Set<string>();
  const add = (text: string, accepts: (spelling: string) => boolean): void => {
    for (const spelling of [text, safeDecode(text)]) {
      if (spelling !== "" && accepts(spelling)) {
        secrets.add(spelling);
      }
    }
  };
  // A spelling with a `:` (`user:token`) is no ordinary word.
  const isUserInfoSecret = (spelling: string): boolean =>
    spelling.includes(":") || spelling.length >= MIN_STANDALONE_SECRET_LENGTH;
  const isLongPart = (spelling: string): boolean => spelling.length >= MIN_SECRET_PART_LENGTH;
  for (const userInfo of findUserInfoTexts(source)) {
    add(userInfo, isUserInfoSecret);
    const colon = userInfo.indexOf(":");
    const secretPart = colon === -1 ? userInfo : userInfo.slice(colon + 1);
    if (colon !== -1) {
      add(secretPart, isUserInfoSecret);
    }
    if (/[/?#]/.test(userInfo)) {
      add(trimTrailingSeparators(userInfo), isUserInfoSecret);
      for (const part of pickSearchedParts(secretPart.split(/[/?#]/))) {
        add(part, isLongPart);
      }
    }
  }
  for (const query of findQueryTexts(source)) {
    add(query, hasSecretQueryValue);
    for (const value of pickSearchedParts(findAssignedQueryValues(query))) {
      add(value, isLongPart);
    }
  }
  return [...secrets].toSorted((a, b) => b.length - a.length);
}

/**
 * The distinct `parts` that are long enough to be searched for on their own
 * (`MIN_SECRET_PART_LENGTH`), at most `MAX_SECRET_PARTS` of them: the first
 * and the last ones.
 */
function pickSearchedParts(parts: string[]): string[] {
  const searched = [...new Set(parts.filter((part) => part.length >= MIN_SECRET_PART_LENGTH))];
  if (searched.length <= MAX_SECRET_PARTS) {
    return searched;
  }
  const half = MAX_SECRET_PARTS / 2;
  return [...searched.slice(0, half), ...searched.slice(-half)];
}

/** The value of a query parameter: what follows its first `=`, or all of it without one. */
function queryParameterValue(parameter: string): string {
  const equals = parameter.indexOf("=");
  return equals === -1 ? parameter : parameter.slice(equals + 1);
}

/** The values of the `name=value` parameters of a query string. */
function findAssignedQueryValues(query: string): string[] {
  return query
    .split(/[&;]/)
    .filter((parameter) => parameter.includes("="))
    .map(queryParameterValue);
}

/**
 * Whether a query string holds a value that can be a secret: a parameter
 * value (or a parameter without `=`) of at least
 * `MIN_STANDALONE_SECRET_LENGTH` characters. A query string of short values
 * or of separators alone (`a=`, `=`, `x=1&y=2`) would match ordinary text.
 */
function hasSecretQueryValue(query: string): boolean {
  return query
    .split(/[&;]/)
    .some((parameter) => queryParameterValue(parameter).length >= MIN_STANDALONE_SECRET_LENGTH);
}

/**
 * `text` without the `/`, `?` and `#` it ends with: a loop rather than a
 * regular expression, which takes quadratic time on a long run of them.
 */
function trimTrailingSeparators(text: string): string {
  let end = text.length;
  while (end > 0 && "/?#".includes(text.charAt(end - 1))) {
    end--;
  }
  return text.slice(0, end);
}

/**
 * The query string of `source` (without its `?` and its fragment) as it is
 * written, and as the URL parser spells it when that differs; empty for a
 * shorthand and for a source without a query string.
 */
function findQueryTexts(source: string): string[] {
  if (isShorthand(source)) {
    return [];
  }
  const text = source.trim();
  const question = text.indexOf("?");
  if (question === -1) {
    return [];
  }
  const queries = new Set([text.slice(question + 1).split("#")[0] ?? ""]);
  if (URL.canParse(text)) {
    queries.add(new URL(text).search.slice(1));
  }
  queries.delete("");
  return [...queries];
}

/**
 * The user information of `source` as it is written, however the source is
 * spelled; empty for a shorthand, for an SSH login name and for a URL without
 * user information.
 *
 * It ends at the `@` that `findUserInfoAtSign` finds. When what follows that
 * `@` (the whole source, when there is none) does not read as a URL with a
 * host, a percent-encoded `@` after it can end the user information instead
 * (see `findEncodedUserInfoEnd`): `user:SECRET` in
 * `https://user:SECRET%40host/o/r`, and `me@corp.com:SECRET` in
 * `https://me@corp.com:SECRET%40host/o/r`, which is where `redactUrlForLog`
 * cuts such a URL too. Both readings are returned then, so that what precedes
 * the `@` is searched for on its own as well.
 */
function findUserInfoTexts(source: string): string[] {
  if (isShorthand(source)) {
    return [];
  }
  const text = source.trim();
  const match = URL_AUTHORITY_PATTERN.exec(text);
  const scheme = match?.[1] ?? /^\/\//.exec(text)?.[0] ?? "";
  const afterScheme = text.slice(scheme.length);
  const at = findUserInfoAtSign({ hasScheme: match !== null, afterScheme });
  const encodedAt = findEncodedUserInfoEnd({
    text,
    start: scheme,
    at: at === -1 ? -1 : scheme.length + at,
  });
  return [at, encodedAt === -1 ? -1 : encodedAt - scheme.length]
    .filter((end) => end !== -1)
    .map((end) => afterScheme.slice(0, end))
    .filter(
      // A login name alone (no password, and nothing that ended the authority
      // early) is how an SSH remote is addressed.
      (userInfo) => !(isSshScheme(scheme) && !/[:/?#]/.test(userInfo)),
    );
}

/**
 * The index in `afterScheme` (a source without its scheme) of the `@` that
 * ends its user information, or -1: the last `@` of the authority, or, when an
 * unencoded `/`, `?` or `#` in the user information ended the authority early,
 * the last `@` of the rest (unless the authority is plainly a host and its
 * path cannot hold user information, see `isPathFreeOfUserInfo`).
 */
function findUserInfoAtSign(params: { hasScheme: boolean; afterScheme: string }): number {
  const { hasScheme, afterScheme } = params;
  const authority = /^[^/?#]*/.exec(afterScheme)?.[0] ?? "";
  if (AT_SIGN_PATTERN.test(authority)) {
    return lastIndexOfAtSign(authority);
  }
  if (!hasScheme || authority === "" || !afterScheme.includes("@")) {
    return -1;
  }
  const path = afterScheme.slice(authority.length).split(/[?#]/)[0] ?? "";
  if (PLAIN_HOST_PATTERN.test(authority) && isPathFreeOfUserInfo({ authority, path })) {
    return -1;
  }
  return afterScheme.lastIndexOf("@");
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * `text` without the credentials of `source`: every verbatim occurrence of
 * the source is replaced by its redacted form, and then the user information
 * itself (and the password alone, and their percent-decoded forms) by `***`
 * wherever it still occurs (see `maskSecrets`). For text rulesync did not
 * write itself and forwards to the user, such as the message of an error a
 * library or a child process raised: `git` echoes the remote in
 * `fatal: unable to access '...'`, possibly normalized, and a failed
 * `execFile` lists its whole command line.
 */
export function redactSourceInText(params: { text: string; source: string }): string {
  return createSourceRedactor(params.source)(params.text);
}

/**
 * `redactSourceInText` for one `source` and any number of texts, with the
 * redacted form and the secrets of the source found once.
 */
function createSourceRedactor(source: string): (text: string) => string {
  const shown = redactSourceForLog(source);
  const secrets = findSecrets(source);
  return (text) =>
    maskSecrets({
      text: shown === source ? text : text.replaceAll(source, shown),
      secrets,
    });
}

/**
 * `text` with every occurrence of each of `secrets` replaced by `***`, the
 * occurrences found in `text` as it is, overlapping ones included. Where
 * occurrences overlap or touch, their union becomes a single `***`, so no
 * character of any of them is left: replacing one secret after another would
 * leave the part of a secret that lies outside another one replaced before it
 * (`***-TOKEN` for `abcdefghSECRET` and `SECRET-TOKEN` in `abcdefghSECRET-TOKEN`).
 *
 * Each secret's occurrences are merged into runs as they are found, so the
 * work stays proportional to the text and the secrets even when a periodic
 * secret occurs at every index of a long text (`aaaa...`): what is kept per
 * secret is at most one run per gap between its occurrences, never one entry
 * per occurrence.
 */
function maskSecrets(params: { text: string; secrets: string[] }): string {
  const { text, secrets } = params;
  const runs = secrets.flatMap((secret) => findOccurrenceRuns({ text, secret }));
  if (runs.length === 0) {
    return text;
  }
  let result = "";
  // The end of the union being masked, -1 before the first one.
  let maskedEnd = -1;
  for (const { start, end } of runs.toSorted((a, b) => a.start - b.start)) {
    if (start > maskedEnd) {
      // Apart from the previous union (one that touches it joins it).
      result += `${text.slice(Math.max(maskedEnd, 0), start)}***`;
      maskedEnd = end;
    } else {
      maskedEnd = Math.max(maskedEnd, end);
    }
  }
  return result + text.slice(maskedEnd);
}

/**
 * The stretches of `text` that occurrences of `secret` (not empty) cover, in
 * order: occurrences that overlap or touch each other, overlapping ones
 * included, form one run. Found in time proportional to the two lengths:
 * `indexOf` skips to an occurrence, and the Knuth-Morris-Pratt automaton
 * follows the run of occurrences that overlap it (a search from each next
 * index would take quadratic time on `aaaa...`).
 */
export function findOccurrenceRuns(params: {
  text: string;
  secret: string;
}): { start: number; end: number }[] {
  const { text, secret } = params;
  const runs: { start: number; end: number }[] = [];
  const addOccurrence = (start: number): void => {
    const end = start + secret.length;
    const last = runs.at(-1);
    if (last !== undefined && start <= last.end) {
      last.end = end;
    } else {
      runs.push({ start, end });
    }
  };
  let failure: number[] | undefined;
  let next = text.indexOf(secret);
  while (next !== -1) {
    failure ??= buildFailureTable(secret);
    let matched = 0;
    let index = next;
    for (; index < text.length; index++) {
      while (matched > 0 && text[index] !== secret[matched]) {
        matched = failure[matched - 1] ?? 0;
      }
      if (text[index] === secret[matched]) {
        matched++;
      }
      if (matched === secret.length) {
        addOccurrence(index + 1 - matched);
        matched = failure[matched - 1] ?? 0;
      } else if (matched === 0) {
        // No occurrence starts before `index + 1`.
        break;
      }
    }
    next = index + 1 < text.length ? text.indexOf(secret, index + 1) : -1;
  }
  return runs;
}

/**
 * For each prefix of `pattern`, the length of its longest proper prefix that
 * is also a suffix of it (the failure function of Knuth-Morris-Pratt).
 */
function buildFailureTable(pattern: string): number[] {
  const failure = Array.from({ length: pattern.length }, () => 0);
  let length = 0;
  for (let index = 1; index < pattern.length; index++) {
    while (length > 0 && pattern[index] !== pattern[length]) {
      length = failure[length - 1] ?? 0;
    }
    if (pattern[index] === pattern[length]) {
      length++;
    }
    failure[index] = length;
  }
  return failure;
}

/** The own properties of a failed child process that can quote its command line. */
const CHILD_PROCESS_TEXT_PROPERTIES = ["cmd", "stdout", "stderr"] as const;

/**
 * `error` in a form that is safe to keep as the `cause` of the error rulesync
 * throws: a copy whose message, stack and child-process output went through
 * `redactSourceInText`, and whose own `cause` was treated the same way (a
 * string is redacted, another object is copied with its texts redacted). The
 * `cause` chain is not printed by rulesync itself, but it travels with the
 * error to whatever inspects it (`util.inspect`, a debugger, a programmatic
 * caller). Returns `error` itself when it holds nothing to hide.
 */
export function redactSourceInError(params: { error: unknown; source: string }): unknown {
  const { error, source } = params;
  if (findSecrets(source).length === 0 && redactSourceForLog(source) === source) {
    return error;
  }
  return redactErrorChain({ error, redact: createSourceRedactor(source), seen: new Set() });
}

/**
 * A value whose content the copy cannot redact as text: raw bytes (a `Buffer`,
 * a typed array, an `ArrayBuffer`) and a `Map` or `Set`. It is left out of
 * the copy rather than carried along unread.
 */
function isOpaqueContainer(value: unknown): boolean {
  return (
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer ||
    value instanceof Map ||
    value instanceof Set
  );
}

/**
 * The text a `String` object wraps, or `undefined` for any other object. Read
 * with `String.prototype.valueOf`, which looks at the wrapped value itself, so
 * neither a spoofed `Symbol.toStringTag` nor a throwing `toString` can fool or
 * break it.
 */
function readStringObject(value: object): string | undefined {
  try {
    return String.prototype.valueOf.call(value);
  } catch {
    return undefined;
  }
}

/** How deep a thrown value is followed: its `cause` chain and what it holds. */
const MAX_ERROR_DEPTH = 8;

function redactErrorChain(params: {
  error: unknown;
  /** `redactSourceInText` for the source at hand. */
  redact: (text: string) => string;
  seen: Set<unknown>;
  depth?: number;
}): unknown {
  const { error, redact, seen, depth = 0 } = params;
  if (typeof error === "string") {
    return redact(error);
  }
  if (typeof error !== "object" || error === null) {
    return error;
  }
  const stringValue = readStringObject(error);
  if (stringValue !== undefined) {
    // A `String` object would be copied as one property per character.
    return redact(stringValue);
  }
  if (seen.has(error) || depth > MAX_ERROR_DEPTH) {
    // A chain that loops back on itself, or goes too deep, ends here.
    return undefined;
  }
  seen.add(error);
  const next = (value: unknown): unknown =>
    redactErrorChain({ error: value, redact, seen, depth: depth + 1 });
  if (isOpaqueContainer(error)) {
    return undefined;
  }
  if (Array.isArray(error)) {
    return error.filter((value) => !isOpaqueContainer(value)).map(next);
  }
  if (!(error instanceof Error)) {
    // Something else that was thrown: a copy with its texts, property names
    // included, redacted.
    return Object.fromEntries(
      Object.entries(error)
        .filter(([, value]) => !isOpaqueContainer(value))
        .map(([key, value]) => [redact(key), next(value)]),
    );
  }
  const copy = new Error(redact(error.message), {
    cause: error.cause === undefined ? undefined : next(error.cause),
  });
  copy.name = error.name;
  if (error.stack !== undefined) {
    copy.stack = redact(error.stack);
  }
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(error)) {
    const isText = (CHILD_PROCESS_TEXT_PROPERTIES as readonly string[]).includes(key);
    if (isText && typeof value === "string") {
      extras[key] = redact(value);
    } else if (key === "code" || key === "signal" || key === "killed" || key === "statusCode") {
      extras[key] = value;
    }
  }
  return Object.assign(copy, extras);
}

/**
 * The user information of a source URL, when it is a credential, with what
 * surrounds it.
 *
 * Any user information counts (a token is commonly written as the user name
 * alone, `https://<token>@host/...`, also behind `git+https://`, and `git://`
 * has no use for a user at all), except the login name of an SSH URL
 * (`ssh://git@host/...`, `git+ssh://git@host/...`), which counts only together
 * with a password.
 *
 * A URL whose authority holds a backslash is left alone: the URL parser reads
 * `https://evil.example\@github.com/o/r` as the host `evil.example`, so what
 * precedes the `@` there is the host rather than user information, and taking
 * it away would turn a refused source into an accepted one.
 */
function findCredentials(source: string): { scheme: string; rest: string } | undefined {
  const match = URL_AUTHORITY_PATTERN.exec(source);
  const scheme = match?.[1];
  const authority = match?.[2];
  if (scheme === undefined || authority === undefined || authority.includes("\\")) {
    return undefined;
  }
  const at = authority.lastIndexOf("@");
  if (at === -1) {
    return undefined;
  }
  if (isSshScheme(scheme) && !authority.slice(0, at).includes(":")) {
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
 * source without a credential is returned unchanged. The query string and the
 * fragment are kept: they are part of what the source names.
 */
export function stripSourceCredentials(source: string): string {
  const found = findCredentials(source);
  return found === undefined ? source : `${found.scheme}${found.rest}`;
}

/**
 * `source` up to its first `?` or `#`: without its query string and fragment,
 * for a stored URL whose query string and fragment name nothing (an npm
 * registry, see `registryForLockfile`). Unlike `cutAtQueryOrFragment`, which
 * shows a message where something was cut, nothing marks the cut.
 */
export function stripSourceQueryAndFragment(source: string): string {
  const cut = source.search(/[?#]/);
  return cut === -1 ? source : source.slice(0, cut);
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
