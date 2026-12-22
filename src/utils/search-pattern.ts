import { posix, win32 } from "node:path";

/**
 * The glob patterns `findFilesByGlobs` searches with, parsed and matched
 * without touching the file system.
 *
 * Every pattern comes from Rulesync's own code; the directory a search starts
 * in is passed separately and never becomes part of a pattern. The language is
 * therefore kept to what that code needs:
 *
 * - `*` matches any run of characters within one path segment;
 * - `**` as a whole segment matches any number of segments, including none;
 * - `{a,b}` stands for each of its alternatives, which may contain `*` and `/`;
 * - a leading `!` turns the pattern into an exclusion;
 * - every other character stands for itself, and names are compared
 *   case-sensitively.
 *
 * Unless `dot` is set, neither wildcard matches a name that starts with a dot;
 * a pattern that spells the dot out (`.claude/*.md`) does.
 *
 * Anything else that means something in another glob dialect (`?`, `[a-z]`,
 * `(a|b)`, `a**`, nested braces ...) is refused with an error, because a
 * pattern read differently from what its author meant would silently find the
 * wrong files.
 */

/** Invisible characters, which no pattern of ours holds other than by mistake. */
const INVISIBLE_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** Characters with a meaning in other glob dialects and none in this one. */
const UNSUPPORTED_CHARACTERS = /[\\?[\]()|!{}"'`]/;

/** Most patterns one pattern may stand for once its braces are written out. */
const MAX_BRACE_ALTERNATIVES = 64;

/**
 * Line terminators. The search has never matched a name holding one with a
 * `**`, nor one starting with one with a leading `*`. Nothing a tool reads has
 * such a name, so they stay left out.
 */
const LINE_TERMINATORS = "\n\r\u2028\u2029";
const HAS_LINE_TERMINATOR = new RegExp(`[${LINE_TERMINATORS}]`);
const STARTS_VISIBLE = new RegExp(`^[^.${LINE_TERMINATORS}]`);
const STARTS_VISIBLE_OR_DOT = new RegExp(`^[^${LINE_TERMINATORS}]`);

type NameSegment = {
  kind: "name";
  /** What the pattern spells around its `*`s; a single piece is a literal name. */
  pieces: readonly string[];
};

type PatternSegment = NameSegment | { kind: "anyDepth" };

export type SearchPattern = {
  /** `/`, `C:/` or `//server/share/` for an absolute pattern, `""` otherwise. */
  root: string;
  segments: readonly PatternSegment[];
  /** How many leading segments are literal names. */
  literalPrefixLength: number;
  dot: boolean;
};

/**
 * How far a path has got through a pattern: the positions its segments can have
 * reached. Holding every position at once is what keeps matching free of
 * backtracking, however many `**` a pattern has.
 */
export type MatchState = readonly number[];

const DEAD_STATE: MatchState = [];

function invalidPattern(pattern: string, reason: string): Error {
  return new Error(`Unsupported file search pattern ${JSON.stringify(pattern)}: ${reason}.`);
}

/**
 * Split `**\/*.{md,mdc}` into the patterns it stands for. Several groups
 * multiply; a group inside another one is refused.
 */
function expandBraces(pattern: string): string[] {
  let expanded = [""];
  let index = 0;
  while (index < pattern.length) {
    const open = pattern.indexOf("{", index);
    const literal = pattern.slice(index, open === -1 ? undefined : open);
    if (literal.includes("}")) {
      throw invalidPattern(pattern, "a brace is not balanced");
    }
    expanded = expanded.map((prefix) => prefix + literal);
    if (open === -1) {
      return expanded;
    }
    const close = pattern.indexOf("}", open);
    const body = pattern.slice(open + 1, close === -1 ? undefined : close);
    if (close === -1 || body.includes("{")) {
      throw invalidPattern(pattern, "braces must be balanced and cannot be nested");
    }
    const alternatives = body.split(",");
    if (alternatives.length < 2 || alternatives.includes("")) {
      throw invalidPattern(pattern, "braces need at least two alternatives, none of them empty");
    }
    if (expanded.length * alternatives.length > MAX_BRACE_ALTERNATIVES) {
      throw invalidPattern(pattern, `it stands for more than ${MAX_BRACE_ALTERNATIVES} patterns`);
    }
    expanded = expanded.flatMap((prefix) =>
      alternatives.map((alternative) => prefix + alternative),
    );
    index = close + 1;
  }
  return expanded;
}

function parseSegment(pattern: string, segment: string): PatternSegment {
  if (segment === "**") {
    return { kind: "anyDepth" };
  }
  if (segment === "" || segment === "." || segment.startsWith("..")) {
    throw invalidPattern(pattern, `the segment ${JSON.stringify(segment)} is not allowed`);
  }
  if (UNSUPPORTED_CHARACTERS.test(segment)) {
    throw invalidPattern(pattern, "only `*`, `**` and `{a,b}` are supported");
  }
  if (INVISIBLE_CHARACTERS.test(segment) || segment.trim() !== segment) {
    throw invalidPattern(pattern, "a segment holds an invisible character or a space at its end");
  }
  if (segment.includes("**")) {
    throw invalidPattern(pattern, "`**` must be a whole path segment");
  }
  return { kind: "name", pieces: segment.split("*") };
}

/** Whether a pattern segment names exactly one name. */
function isLiteral(segment: PatternSegment | undefined): segment is NameSegment {
  return segment?.kind === "name" && segment.pieces.length === 1;
}

/** A segment as it was spelled. */
function spellSegment(segment: PatternSegment): string {
  return segment.kind === "anyDepth" ? "**" : segment.pieces.join("*");
}

/**
 * Parse one brace-free pattern. An absolute one keeps its root apart: `/`, and
 * on Windows also a drive (`C:/`) or a share (`//server/share/`).
 */
function parseExpanded({
  pattern,
  dot,
  platform,
}: {
  pattern: string;
  dot: boolean;
  platform: NodeJS.Platform;
}): SearchPattern {
  const root =
    platform === "win32"
      ? win32.parse(pattern).root.replaceAll("\\", "/")
      : posix.parse(pattern).root;
  if (root !== "" && !root.endsWith("/")) {
    throw invalidPattern(pattern, "a drive-relative path is not supported");
  }
  // `//server` is a share only on Windows, where `root` then holds more than the slashes.
  const segments = pattern
    .slice(root.length)
    .split("/")
    .map((segment) => parseSegment(pattern, segment));
  if (
    segments.some(
      ({ kind }, index) => kind === "anyDepth" && segments[index + 1]?.kind === "anyDepth",
    )
  ) {
    throw invalidPattern(pattern, "one `**` cannot follow another");
  }
  const firstWildcard = segments.findIndex((segment) => !isLiteral(segment));
  return {
    root,
    segments,
    literalPrefixLength: firstWildcard === -1 ? segments.length : firstWildcard,
    dot,
  };
}

/** Every pattern `pattern` stands for, with its braces written out. */
export function parseSearchPattern({
  pattern,
  dot,
  platform = process.platform,
}: {
  pattern: string;
  dot: boolean;
  platform?: NodeJS.Platform;
}): SearchPattern[] {
  const parsed = expandBraces(pattern).map((expanded) =>
    parseExpanded({ pattern: expanded, dot, platform }),
  );
  const [first] = parsed;
  if (first !== undefined && parsed.length > 1) {
    // Alternatives are searched one after the other. Ones that name a file
    // outright, or that start in different directories, are clearer as
    // patterns of their own, so they are not given a meaning here.
    const base = searchBase(first);
    if (parsed.some((one) => !hasWildcard(one) || searchBase(one) !== base)) {
      throw invalidPattern(
        pattern,
        "every brace alternative needs a wildcard and the same leading directories; pass them as separate patterns instead",
      );
    }
  }
  return parsed;
}

/** Whether a pattern has to be searched for, rather than naming one path. */
export function hasWildcard(pattern: SearchPattern): boolean {
  return pattern.literalPrefixLength < pattern.segments.length;
}

/** The names of the directories a search for `pattern` starts below. */
export function literalPrefix(pattern: SearchPattern): string[] {
  return pattern.segments.slice(0, pattern.literalPrefixLength).map(spellSegment);
}

/** The path a search for `pattern` starts at, posix-separated. */
function searchBase(pattern: SearchPattern): string {
  return pattern.root + literalPrefix(pattern).join("/");
}

/** A pattern as it was spelled, posix-separated. */
export function spellPattern(pattern: SearchPattern): string {
  return pattern.root + pattern.segments.map(spellSegment).join("/");
}

/** The pattern for everything below what `pattern` names, at any depth. */
export function contentsOf(pattern: SearchPattern): SearchPattern {
  return {
    ...pattern,
    segments: [...pattern.segments, { kind: "anyDepth" }],
  };
}

/**
 * Whether `pattern` is `.../**\/<name>` with a name that reads as a directory
 * (`skills`, `.claude`) rather than as a file (`AGENTS.md`). Such a pattern
 * also stands for the contents of the directories it matches.
 */
export function endsInDirectoryName(pattern: SearchPattern): boolean {
  const last = pattern.segments.at(-1);
  if (!isLiteral(last) || pattern.segments.at(-2)?.kind !== "anyDepth") {
    return false;
  }
  const name = spellSegment(last);
  return name.startsWith(".") || posix.extname(name) === "";
}

function matchesName(segment: NameSegment, name: string, dot: boolean): boolean {
  const { pieces } = segment;
  const first = pieces[0] ?? "";
  if (pieces.length === 1) {
    return name === first;
  }
  if (name === "") {
    // Only the segment before the leading `/` of an absolute path is empty.
    return pieces.every((piece) => piece === "");
  }
  if (first === "" && !(dot ? STARTS_VISIBLE_OR_DOT : STARTS_VISIBLE).test(name)) {
    return false;
  }
  const last = pieces.at(-1) ?? "";
  if (name.length < first.length + last.length || !name.startsWith(first) || !name.endsWith(last)) {
    return false;
  }
  // Each piece between two `*` is taken at the first place it occurs: a later
  // place never helps, since the `*` after it can take up any difference.
  const end = name.length - last.length;
  let index = first.length;
  for (const piece of pieces.slice(1, -1)) {
    const found = name.indexOf(piece, index);
    if (found === -1 || found + piece.length > end) {
      return false;
    }
    index = found + piece.length;
  }
  return true;
}

/** Whether `**` matches one directory or file name. */
export function matchesAnyDepth(name: string, dot: boolean): boolean {
  return (dot || !name.startsWith(".")) && !HAS_LINE_TERMINATOR.test(name);
}

/** Add `position` and, since `**` may match nothing, the one after each `**`. */
function reach(pattern: SearchPattern, position: number, reached: number[]): void {
  const { segments } = pattern;
  for (let next = position; !reached.includes(next); next += 1) {
    reached.push(next);
    if (segments[next]?.kind !== "anyDepth" || next === segments.length - 1) {
      return;
    }
  }
}

/** The state before any segment of a path has been read. */
export function startMatch(pattern: SearchPattern): MatchState {
  const reached: number[] = [];
  reach(pattern, 0, reached);
  return reached;
}

/** The state after one more path segment. */
export function advanceMatch(pattern: SearchPattern, state: MatchState, name: string): MatchState {
  if (state.length === 0) {
    return DEAD_STATE;
  }
  const reached: number[] = [];
  for (const position of state) {
    const segment = pattern.segments[position];
    if (segment === undefined) {
      continue;
    }
    if (segment.kind === "name") {
      if (matchesName(segment, name, pattern.dot)) {
        reach(pattern, position + 1, reached);
      }
    } else if (matchesAnyDepth(name, pattern.dot)) {
      reach(pattern, position, reached);
      if (position === pattern.segments.length - 1) {
        reach(pattern, position + 1, reached);
      }
    }
  }
  return reached.length === 0 ? DEAD_STATE : reached;
}

/**
 * Whether the path read so far matches the whole pattern. `dir/**` also matches
 * the directory `dir` itself, so that excluding a tree excludes its root too.
 * Unless `isDirectory` is set, that root counts only when the segment before
 * the `**` does not end in a `*`.
 */
export function isMatch(
  pattern: SearchPattern,
  state: MatchState,
  { isDirectory }: { isDirectory: boolean },
): boolean {
  const { segments } = pattern;
  if (state.includes(segments.length)) {
    return true;
  }
  const last = segments.length - 1;
  const before = segments[last - 1];
  return (
    segments[last]?.kind === "anyDepth" &&
    state.includes(last) &&
    before?.kind === "name" &&
    (isDirectory || before.pieces.length === 1 || before.pieces.at(-1) !== "")
  );
}

/** Whether a longer path can still match, by the segments the pattern has left. */
export function canContinue(pattern: SearchPattern, state: MatchState): boolean {
  return state.some((position) => position < pattern.segments.length);
}

/** Whether the path read so far has reached a `**`. */
export function entersAnyDepth(pattern: SearchPattern, state: MatchState): boolean {
  return state.some((position) => pattern.segments[position]?.kind === "anyDepth");
}
