import type { PermissionAction } from "../../types/permissions.js";
import { parseGlobPattern } from "../../utils/glob.js";
import type { Logger } from "../../utils/logger.js";
import { warnWithFallback } from "../../utils/logger.js";

/**
 * A `/…/`-delimited pattern written as an **anchored** regex literal, with the
 * body after `^` captured so the prefix can be read out of it.
 *
 * The anchor is required for two reasons. An absolute command path
 * (`/usr/bin/curl`, `/bin/sh`, `/etc/init.d/x`) has the delimiters and nothing
 * else, so matching on those alone would read `/bin/sh` as the regex `bin` and
 * throw the real command prefix away. And an unanchored regex pins down no
 * prefix in the first place — only `^` promises that a match starts where the
 * pattern starts, which is the sole reason a prefix can be derived at all.
 */
const REGEX_LITERAL = /^\/\^(.*)\/[a-z]*$/;

/**
 * Grouping and alternation. A pattern using them names alternatives rather
 * than one prefix, and `parseCommand` splits a command chain on `|` before
 * matching, so such a pattern cannot match a parsed subcommand at all. No
 * sound prefix can be derived either — the prefix common to `npm run (build|
 * test)` is `npm run `, which denies every script rather than the two named —
 * so these are reported as inert instead of widened. Tested before any prefix
 * is derived, so `npm run (build|test)`, `^npm run (build|test)` and
 * `/^npm run (build|test)/` all reach that same answer.
 */
const ALTERNATION = /[()|]/;

/**
 * Where a regex stops pinning down literal text. Deliberately the full regex
 * metacharacter set, since a pattern that announces itself as a regex has to be
 * read as one.
 */
const REGEX_METACHARACTERS = /[.*+?^${}()|[\]\\]/;

/**
 * What a pattern is, once read the way the Roo Code / Zoo Code lineage reads
 * it: `findLongestPrefixMatch` lowercases both sides and compares with
 * `startsWith`, with exactly one special case — the entry `"*"` on its own,
 * which matches any command.
 *
 * `literal` is the overwhelmingly common case and covers far more than it
 * looks like it does. `parseCommand` splits a chain on `&&`, `||`, `;`, `|` and
 * `&`, but every other shell character is put back verbatim by
 * `restorePlaceholders` before matching — variables, parameter expansions,
 * bracket and brace syntax, quoted strings — so `echo $HOME`, `[ -f x ]` and
 * `mv a{,.bak}` are all real command prefixes that really do match. Only
 * syntax that cannot be anything but a matcher is treated as one, because the
 * remedy below (widening a deny) is destructive when misapplied: turning
 * `echo $HOME` into `echo ` would auto-deny every `echo`.
 *
 * @see https://github.com/RooCodeInc/Roo-Code/blob/v3.54.0/src/core/auto-approval/commands.ts
 * @see https://github.com/RooCodeInc/Roo-Code/blob/v3.54.0/src/shared/parse-command.ts
 */
type PatternShape =
  /** Compared as-is, and correct as written. Includes the bare `"*"` wildcard. */
  | { kind: "literal" }
  /** Glob or regex syntax, pinning down this literal command prefix. */
  | { kind: "matcher"; prefix: string }
  /** Glob or regex syntax pinning down no prefix at all, e.g. `"*.sh"`. */
  | { kind: "matcher"; prefix: undefined };

function firstPrefix(text: string, stopAt: RegExp): string | undefined {
  const index = text.search(stopAt);
  const prefix = index < 0 ? text : text.slice(0, index);
  // A blank prefix is not a usable answer. The empty string is a prefix of
  // every command, so acting on it would deny everything; a whitespace-only one
  // is dropped outright by the Roo lineage's `mergeCommandLists` (Zoo Code's
  // `sanitizeCommandList` in `commandScope.ts` after v3.100.0), both of which
  // filter on `trim().length > 0`, so claiming the deny now takes effect would
  // be a lie.
  return prefix.trim() === "" ? undefined : prefix;
}

function classifyPattern(pattern: string, bareStarIsWildcard: boolean): PatternShape {
  if (pattern === "*") {
    // Only the Roo Code lineage documents the bare `"*"` entry as a wildcard.
    // Elsewhere it is literal prefix text that pins down no command, so it is
    // reported like any other matcher that names no prefix.
    return bareStarIsWildcard ? { kind: "literal" } : { kind: "matcher", prefix: undefined };
  }
  // A leading anchor is regex syntax wherever it appears, so the rest is read
  // as a regex whether or not the pattern also carries the `/…/` delimiters.
  const regexBody =
    REGEX_LITERAL.exec(pattern)?.[1] ?? (pattern.startsWith("^") ? pattern.slice(1) : undefined);
  const body = regexBody ?? pattern;
  // Checked before any prefix is derived, and against the regex body rather
  // than the whole pattern, so that all three spellings of an alternation reach
  // the same answer. `REGEX_METACHARACTERS` includes `(`, so deriving first
  // would cut `/^npm run (build|test)/` down to the common prefix `npm run `
  // that the inert tier exists to avoid.
  if (ALTERNATION.test(body)) {
    return { kind: "matcher", prefix: undefined };
  }
  if (regexBody !== undefined) {
    return { kind: "matcher", prefix: firstPrefix(regexBody, REGEX_METACHARACTERS) };
  }
  if (pattern.includes("*")) {
    return { kind: "matcher", prefix: firstPrefix(pattern, /\*/) };
  }
  return { kind: "literal" };
}

/**
 * The canonical glob naming every command that starts with the literal native
 * prefix `pattern`, as the Roo Code lineage and Bob match it (`startsWith`).
 * Only `*`, `?` and a closed `[...]` class carry meaning in a canonical glob.
 * `*` and `?` in the prefix only make the glob match more, but a `[` would open
 * a class where the native entry has a literal bracket, so the glob would miss
 * the very commands the entry names; it is written as `?`, which matches the
 * bracket and anything else in its place, so the glob never matches less.
 */
function prefixDenyGlob(pattern: string): string {
  return `${pattern.replaceAll("[", "?")}*`;
}

/**
 * The deny globs an import adds for the literal prefix deny `pattern`:
 * `<deny> *` for targets that read a pattern word by word, the
 * {@link prefixDenyGlob}, and, when that one had to rewrite a `[`, the prefix
 * followed by `*` as written too, provided a canonical glob reads every one of
 * its brackets literally (no closed class): where `?` is not a wildcard, the
 * rewritten glob names only the prefix spelled with a literal `?`. A closed
 * class could stand for any character (`[ -f x ]*` would deny `cat` and
 * `echo`), so the raw glob is left out then.
 */
function prefixDenyGlobs(pattern: string): string[] {
  const stem = pattern.trimEnd();
  if (pattern.endsWith("*") || stem.length === 0) {
    return [];
  }
  const raw = `${pattern}*`;
  const rewritten = prefixDenyGlob(pattern);
  const readsBracketsLiterally = parseGlobPattern(raw).steps.every((step) => step.kind !== "class");
  return [`${stem} *`, rewritten, ...(raw !== rewritten && readsBracketsLiterally ? [raw] : [])];
}

/**
 * Whether `pattern` is a `<words>*` glob an import added beside a `<words>` or
 * `<words> *` rule at least as strict (see {@link importVscodeCommandLists}).
 * A target that cannot write the glob still enforces those words, and loses
 * only the commands that merely start with the same letters (`rmdir` for
 * `rm*`), so it can skip the glob without the warning a rule it drops gets.
 */
export function isPrefixGlobBesideWords({
  pattern,
  action,
  rules,
}: {
  pattern: string;
  action: PermissionAction;
  rules: Record<string, PermissionAction>;
}): boolean {
  if (action === "allow" || !pattern.endsWith("*") || pattern.endsWith(" *")) {
    return false;
  }
  const words = pattern.slice(0, -1);
  if (words.trim().length === 0 || /[*?[]/.test(words)) {
    return false;
  }
  return [words, `${words} *`].some((rule) => {
    const ruleAction = Object.hasOwn(rules, rule) ? rules[rule] : undefined;
    return ruleAction === "deny" || (ruleAction === "ask" && action === "ask");
  });
}

/** The literal (prefix) deny entries, minus the bare wildcard. */
function collectLiteralDenies({
  rules,
  bareStarIsWildcard,
}: {
  rules: Record<string, PermissionAction>;
  bareStarIsWildcard: boolean;
}): string[] {
  return Object.entries(rules)
    .filter(
      ([pattern, action]) =>
        action === "deny" &&
        pattern !== "*" &&
        pattern.trimEnd().length > 0 &&
        classifyPattern(pattern, bareStarIsWildcard).kind === "literal",
    )
    .map(([pattern]) => pattern);
}

/**
 * Whether a deny glob is one an import added beside a literal prefix deny (see
 * {@link importVscodeCommandLists}): `<deny> *`, or {@link prefixDenyGlob}'s
 * `<deny>*`. The literal deny already blocks every command the glob was added
 * for, so the glob is folded into it rather than written (it would only be
 * widened back to the same prefix, with a warning). For a deny holding a `[`,
 * the glob's `?` also names other characters in that place, which a native
 * prefix cannot say either way: written, the glob would add only the prefix
 * spelled with a literal `?`.
 */
function isCoveredByLiteralDeny({
  pattern,
  literalDenies,
}: {
  pattern: string;
  literalDenies: readonly string[];
}): boolean {
  if (!pattern.endsWith("*")) {
    return false;
  }
  return literalDenies.some(
    (deny) =>
      pattern === prefixDenyGlob(deny) ||
      pattern === `${deny}*` ||
      (pattern.endsWith(" *") && pattern.slice(0, -2).trimEnd() === deny.trimEnd()),
  );
}

/**
 * Lower a VS Code style command allow/deny list pair into canonical `bash`
 * rules on import.
 *
 * The native entries are compared as literal command prefixes, while canonical
 * patterns are globs, so a verbatim copy changes their meaning:
 *
 * - A prefix deny such as `python` blocks `python x.py` and `python3 x.py`
 *   natively but would only block the exact command `python` canonically, so a
 *   broad allow beside it would auto-approve what the native config blocked.
 *   Each deny that does not already end in `*` is imported as itself, plus
 *   the {@link prefixDenyGlobs}: `<deny>*`, which names every command the
 *   native entry matched, and `<deny> *` for targets that read a pattern word
 *   by word (Codex CLI turns `python *` into a `python` prefix rule but reads
 *   `python*` as one literal word). The Roo Code lineage also ignores letter
 *   case, which a canonical glob does not, so a command spelled with other
 *   capitals (`PYTHON x.py`) is covered only by targets that match
 *   case-insensitively themselves; the import says so.
 * - An allow holding glob syntax (`npm *`) is literal prefix text natively and
 *   approves almost nothing, but canonically it is a wildcard. Such an allow is
 *   not imported (with a warning) rather than imported wider than it matched.
 *   The Roo Code lineage's bare `*` is a real wildcard natively and is kept.
 *
 * A pattern in both lists imports as `deny`, matching both tools' precedence
 * for identical entries.
 */
export function importVscodeCommandLists({
  allowed,
  denied,
  toolLabel,
  logger,
  prefixSemantics = "roo-lineage",
}: {
  allowed: string[];
  denied: string[];
  toolLabel: string;
  logger?: Logger | undefined;
  prefixSemantics?: "roo-lineage" | "documented-prefix";
}): Record<string, PermissionAction> {
  const isRooLineage = prefixSemantics === "roo-lineage";
  const rules: Record<string, PermissionAction> = {};
  const skippedAllows: string[] = [];
  for (const pattern of allowed) {
    const isWildcard = isRooLineage && pattern === "*";
    if (!isWildcard && /[*?]/.test(pattern)) {
      skippedAllows.push(pattern);
      continue;
    }
    rules[pattern] = "allow";
  }
  for (const pattern of denied) {
    rules[pattern] = "deny";
    for (const glob of prefixDenyGlobs(pattern)) {
      rules[glob] = "deny";
    }
  }
  const caseFolded = isRooLineage
    ? denied.filter((pattern) => pattern.toLowerCase() !== pattern.toUpperCase())
    : [];
  if (caseFolded.length > 0) {
    const count = caseFolded.length;
    warnWithFallback(
      logger,
      `${toolLabel}: ${toolLabel} ignores letter case when it matches commands, so the deny ` +
        `${pluralize(count, "pattern", "patterns")} ${formatPatterns(caseFolded)} also ` +
        `${pluralize(count, "blocks", "block")} the same commands spelled with other capitals. ` +
        `The imported rulesync patterns keep the letters as written, so a target that compares ` +
        `case-sensitively does not block those spellings.`,
    );
  }
  if (skippedAllows.length > 0) {
    const count = skippedAllows.length;
    warnWithFallback(
      logger,
      `${toolLabel}: allow ${pluralize(count, "pattern", "patterns")} ` +
        `${formatPatterns(skippedAllows)} ${pluralize(count, "was", "were")} not imported. ` +
        `${toolLabel} compares ${pluralize(count, "it", "them")} as literal command prefix text, ` +
        `while a rulesync pattern is a glob, so importing ${pluralize(count, "it", "them")} would ` +
        `approve more commands than the native config does.` +
        (isRooLineage ? ` Only a bare "*" is a wildcard there.` : ""),
    );
  }
  return rules;
}

function pluralize(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : plural;
}

function formatPatterns(patterns: string[]): string {
  return patterns.map((pattern) => JSON.stringify(pattern)).join(", ");
}

function formatAdditions(additions: { from: string; prefix: string }[]): string {
  return additions
    .map(({ from, prefix }) => `${JSON.stringify(from)} → ${JSON.stringify(prefix)}`)
    .join(", ");
}

/**
 * Report the denies that pin down no prefix and return the allow entries that
 * may still be written. With `failClosed`, such a deny withholds every allow:
 * without a longest-match rule there is no allow it could be weighed against,
 * so writing them would auto-approve a command the deny was meant to block.
 */
function resolveInertDenies({
  toolLabel,
  logger,
  inertDenies,
  allowed,
  failClosed,
}: {
  toolLabel: string;
  logger?: Logger | undefined;
  inertDenies: string[];
  allowed: string[];
  failClosed: boolean;
}): string[] {
  if (inertDenies.length === 0) {
    return allowed;
  }
  const count = inertDenies.length;
  let consequence = `That leaves the command auto-approved whenever an allow entry does match; `;
  if (failClosed) {
    consequence =
      allowed.length > 0
        ? `Every allow entry (${formatPatterns(allowed)}) has been withheld so no command it ` +
          `was meant to block is auto-approved; `
        : "Instead, ";
  }
  warnWithFallback(
    logger,
    `${toolLabel}: deny ${pluralize(count, "pattern", "patterns")} ${formatPatterns(inertDenies)} ` +
      `${pluralize(count, "uses", "use")} glob or regex syntax that pins down no command ` +
      `prefix, so ${pluralize(count, "it is", "they are")} written unchanged and will never ` +
      `match. ` +
      consequence +
      `rewrite each one as the literal text a command starts with — an alternation needs one ` +
      `entry per alternative.`,
  );
  return failClosed ? [] : allowed;
}

/**
 * Split one canonical category's rules into the two command lists the Roo Code
 * and Zoo Code lineages read from `.vscode/settings.json`.
 *
 * Entries are matched as command **prefixes**, and a command matching both
 * lists is resolved by the longer match: auto-approval needs a strictly longer
 * allowed match, and a denied match that is longer or equal auto-denies. `ask`
 * is represented by listing the pattern in neither list, which leaves the
 * extension's own approval prompt in charge.
 *
 * The two lists are handled **asymmetrically when empty**, because their
 * contributed defaults are asymmetric. The reasons below hold for the Roo Code
 * lineage and for Zoo Code v3.100.0 and earlier, which read the effective
 * configuration value, so an absent key resolves to whatever the wider scopes
 * supply:
 *
 * - `allowedCommands` is contributed as `["git log", "git diff", "git show"]`,
 *   so an empty allow list must be written as `[]`. Retracting the key would
 *   re-grant those three auto-approvals, leaving a canonical config of
 *   `{"git ": "deny"}` with `git log` still auto-approved; `[]` overrides them
 *   at workspace scope and short-circuits `isAutoApprovedSingleCommand` on
 *   `!allowedCommands?.length`. It is returned unconditionally for that reason.
 * - `deniedCommands` is contributed as `[]`, so nothing resurfaces when the key
 *   is absent — and VS Code resolves array settings by scope precedence rather
 *   than by merging, which means writing `[]` at workspace scope would *erase*
 *   a deny list the user hand-authored in their user-scope `settings.json` for
 *   every project rulesync manages. An empty deny list is therefore returned as
 *   `undefined` so the caller retracts the key and leaves the wider scope
 *   intact.
 *
 * (The lists the extension finally uses are still merged with its own
 * global-state entries, which live in VS Code extension storage rather than in
 * any committable file, so they are outside what rulesync can express.)
 *
 * Zoo Code releases after v3.100.0 (Zoo-Code-Org/Zoo-Code#2056) read the
 * workspace layer by itself through `inspect()` and combine it with the live
 * user-level list (`readCommandListScopes` / `selectLiveGlobalCommandList` in
 * `src/core/auto-approval/commandScope.ts`). There a workspace `[]` empties only
 * the workspace layer — the contributed `git log`/`git diff`/`git show`
 * defaults still apply at user level — and a workspace `[]` deny list cannot
 * erase a user-scope one. Both writes above are harmless under that model, so
 * one behavior serves every release.
 *
 * Glob- and regex-shaped patterns — which the canonical `bash` category carries
 * for most other targets, since claudecode writes `Bash(rm -rf *)` — are
 * handled asymmetrically too, and for the same reason: which way the mismatch
 * fails.
 *
 * - A matcher-shaped **deny** fails **open**: `{"*": "allow", "rm -rf *":
 *   "deny"}` yields a denied entry that never matches `rm -rf /` — the literal
 *   text `rm -rf *` is not a prefix of it — while the bare `"*"` on the allow
 *   side still matches everything, so the command auto-approves with no prompt.
 *   The literal prefix such a pattern pins down (`"rm -rf "`) is therefore
 *   **added alongside** it, which makes the deny take effect. Adding rather
 *   than replacing keeps the author's own text in the file, so importing the
 *   settings back does not quietly narrow the canonical rule and degrade what
 *   every other target generates from it; the added prefix only ever widens
 *   what is denied, so both directions stay on the safe side.
 * - A matcher-shaped **allow** fails **closed**: it approves fewer commands
 *   than it looks like it does, and the rest reach the approval prompt. Adding
 *   its prefix would widen what runs unattended, so allow patterns are passed
 *   through unchanged and only warned about.
 *
 * `prefixSemantics` selects which matching rules the warnings describe. The
 * default, `"roo-lineage"`, is the Roo Code / Zoo Code behavior above. IBM
 * Bob documents the same prefix lists with a stricter, simpler contract —
 * `deniedCommands` always takes precedence over `approvedCommands` — and
 * documents no bare `"*"` wildcard, so `"documented-prefix"` treats `"*"` as
 * a matcher that pins down no prefix and words the shadowing warning without
 * the longest-match rule. It also fails closed on a deny that pins down no
 * prefix: since that deny can never match, every allow entry is withheld so
 * the command it meant to block reaches the approval prompt instead of being
 * auto-approved.
 */
export function buildVscodeCommandLists({
  rules,
  toolLabel,
  logger,
  prefixSemantics = "roo-lineage",
}: {
  rules: Record<string, PermissionAction>;
  toolLabel: string;
  logger?: Logger | undefined;
  prefixSemantics?: "roo-lineage" | "documented-prefix";
}): { allowed: string[]; denied: string[] | undefined } {
  const isRooLineage = prefixSemantics === "roo-lineage";
  const allowed: string[] = [];
  const denied: string[] = [];
  const matcherAllows: string[] = [];
  const widenedDenies: { from: string; prefix: string }[] = [];
  const inertDenies: string[] = [];
  const literalDenies = collectLiteralDenies({ rules, bareStarIsWildcard: isRooLineage });
  for (const [pattern, action] of Object.entries(rules)) {
    if (action !== "allow" && action !== "deny") {
      continue;
    }
    if (action === "deny" && isCoveredByLiteralDeny({ pattern, literalDenies })) {
      // `curl *` or `curl*` beside a literal `curl` deny: the prefix `curl`
      // already denies every command the glob names, so the glob is not
      // written (it would only be widened back to `curl` with a warning). These
      // are the globs the importer gives a native prefix deny, so it
      // round-trips unchanged.
      continue;
    }
    const shape = classifyPattern(pattern, isRooLineage);
    if (action === "allow") {
      allowed.push(pattern);
      if (shape.kind === "matcher") {
        matcherAllows.push(pattern);
      }
      continue;
    }
    denied.push(pattern);
    if (shape.kind !== "matcher") {
      continue;
    }
    if (shape.prefix === undefined) {
      inertDenies.push(pattern);
      continue;
    }
    denied.push(shape.prefix);
    widenedDenies.push({ from: pattern, prefix: shape.prefix });
  }

  // Denies are reported first: they are the direction that widens what runs
  // unattended, while a matcher-shaped allow only narrows it.
  if (widenedDenies.length > 0) {
    const count = widenedDenies.length;
    warnWithFallback(
      logger,
      `${toolLabel}: deny ${pluralize(count, "pattern", "patterns")} ` +
        `${formatAdditions(widenedDenies)} — glob or regex syntax compared as literal command ` +
        `prefix text, so ${pluralize(count, "it cannot match on its", "they cannot match on their")} ` +
        `own. ${pluralize(count, "The literal prefix it pins down has", "The literal prefix each one pins down has")} ` +
        `been added alongside it so the deny takes effect. Each added prefix denies at least ` +
        `everything its pattern named, so review it if that is wider than you intended.`,
    );
  }
  const keptAllows = resolveInertDenies({
    toolLabel,
    logger,
    inertDenies,
    allowed,
    failClosed: !isRooLineage,
  });
  // An added prefix can land on a pattern the author allowed. Deny wins on an
  // equal-length match, so the allow entry stops approving anything — the safe
  // direction, but not obviously what was written.
  const allowedSet = new Set(keptAllows);
  // Deduplicated before it is counted: two matcher denies can pin down the same
  // prefix, and the message names each shadowed allow entry once.
  const shadowedAllows = [
    ...new Set(
      widenedDenies.map(({ prefix }) => prefix).filter((prefix) => allowedSet.has(prefix)),
    ),
  ];
  if (shadowedAllows.length > 0) {
    const count = shadowedAllows.length;
    warnWithFallback(
      logger,
      `${toolLabel}: the added deny ${pluralize(count, "prefix", "prefixes")} ` +
        `${formatPatterns(shadowedAllows)} also ${pluralize(count, "appears", "appear")} ` +
        `in the allow list. ${
          isRooLineage
            ? "A denied match of equal length wins over an allowed one"
            : "The deny list takes precedence over the allow list"
        }, so ` +
        `${pluralize(count, "that allow entry", "those allow entries")} no longer ` +
        `${pluralize(count, "approves", "approve")} anything.`,
    );
  }
  const reportedMatcherAllows = matcherAllows.filter((pattern) => allowedSet.has(pattern));
  if (reportedMatcherAllows.length > 0) {
    const count = reportedMatcherAllows.length;
    warnWithFallback(
      logger,
      `${toolLabel}: allow ${pluralize(count, "pattern", "patterns")} ` +
        `${formatPatterns(reportedMatcherAllows)} will be compared as literal command prefix text, not as ` +
        `a glob or regex, so ${pluralize(count, "it approves", "they approve")} fewer commands ` +
        `than ${pluralize(count, "it looks", "they look")} like. ` +
        `${pluralize(count, "It is", "They are")} left unchanged, since narrowing an allow is the ` +
        `safe direction; write the literal prefix instead if you meant more.` +
        (isRooLineage ? ` A bare "*" is the one entry treated as a wildcard.` : ""),
    );
  }

  // A widened prefix can coincide with another entry — with a second matcher
  // that pins down the same prefix, or with a literal the author already wrote.
  const deduped = [...new Set(denied)];
  return {
    allowed: keptAllows,
    denied: deduped.length > 0 ? deduped : undefined,
  };
}
