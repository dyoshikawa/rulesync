/**
 * The rules of one ignore file, parsed and matched as documented in
 * gitignore(5), without touching the file system.
 *
 * Git compares bytes, not characters: `?` and a bracket expression stand for
 * one byte of the UTF-8 name. Patterns and names are therefore handled as
 * strings that hold one byte per character (see {@link toByteString}).
 *
 * The rules come from the project being read, which may be somebody else's
 * repository, so they are never turned into a regular expression: every
 * comparison here takes time proportional to the pattern times the name.
 */

/** @see https://git-scm.com/docs/gitignore */
type Token =
  | { kind: "byte"; value: string }
  | { kind: "any" }
  | { kind: "star" }
  | { kind: "class"; negated: boolean; accepts: ReadonlySet<string> };

type RuleSegment = { kind: "anyDepth" } | { kind: "name"; tokens: readonly Token[] };

const ANY_NAME: RuleSegment = { kind: "name", tokens: [{ kind: "star" }] };

export type IgnoreRule = {
  /** A `!` rule, which includes again what an earlier rule excluded. */
  negated: boolean;
  segments: readonly RuleSegment[];
};

/** Encode text as a string holding one character per UTF-8 byte. */
export function toByteString(text: string): string {
  return Buffer.from(text, "utf8").toString("latin1");
}

/**
 * The segments of a posix-separated path as rules are compared with them. With
 * `ignoreCase` they are folded, as the rules have to be parsed to match.
 */
export function toByteNames(path: string, ignoreCase: boolean): string[] {
  const bytes = toByteString(path);
  return (ignoreCase ? foldCase(bytes) : bytes).split("/");
}

/** The members of `[[:name:]]`, which like Git cover ASCII only. */
const NAMED_CLASSES: Readonly<Record<string, (code: number) => boolean>> = {
  alnum: (code) => isAlpha(code) || isDigit(code),
  alpha: (code) => isAlpha(code),
  blank: (code) => code === 0x20 || code === 0x09,
  cntrl: (code) => code < 0x20 || code === 0x7f,
  digit: (code) => isDigit(code),
  graph: (code) => code > 0x20 && code < 0x7f,
  lower: (code) => isLower(code),
  print: (code) => code >= 0x20 && code < 0x7f,
  punct: (code) => code > 0x20 && code < 0x7f && !isAlpha(code) && !isDigit(code),
  // Git leaves out the form feed and the vertical tab.
  space: (code) => code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d,
  upper: (code) => isUpper(code),
  xdigit: (code) =>
    isDigit(code) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66),
};

const BYTE_VALUES = Array.from({ length: 256 }, (_, code) => code);

function isLower(code: number): boolean {
  return code >= 0x61 && code <= 0x7a;
}

function isUpper(code: number): boolean {
  return code >= 0x41 && code <= 0x5a;
}

function isAlpha(code: number): boolean {
  return isLower(code) || isUpper(code);
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

/** Lower-case the ASCII letters, the only folding Git does. */
export function foldCase(bytes: string): string {
  return bytes.replaceAll(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/**
 * Read a bracket expression whose `[` is at `start`, or `undefined` for one
 * that is never closed or names an unknown class: a rule holding it matches
 * nothing.
 */
function parseClass(
  pattern: string,
  start: number,
  ignoreCase: boolean,
): { token: Token; next: number } | undefined {
  let index = start + 1;
  const negated = pattern[index] === "!" || pattern[index] === "^";
  if (negated) {
    index += 1;
  }
  const accepts = new Set<string>();
  // A `]` right after the opening is a member rather than the end.
  for (let first = true; first || pattern[index] !== "]"; first = false) {
    if (pattern[index] === undefined) {
      return undefined;
    }
    const named = readNamedClass(pattern, index);
    if (named !== undefined) {
      if (named.includes === undefined) {
        return undefined;
      }
      for (const code of BYTE_VALUES) {
        if (named.includes(code)) {
          accepts.add(String.fromCharCode(code));
        }
      }
      index = named.next;
      continue;
    }
    const low = readClassMember(pattern, index);
    if (low === undefined) {
      return undefined;
    }
    index = low.next;
    // The start of a range is a member even when the range runs backwards.
    accepts.add(low.value);
    if (pattern[index] !== "-" || pattern[index + 1] === undefined || pattern[index + 1] === "]") {
      continue;
    }
    const high = readClassMember(pattern, index + 1);
    if (high === undefined) {
      return undefined;
    }
    index = high.next;
    for (let code = low.value.charCodeAt(0); code <= high.value.charCodeAt(0); code += 1) {
      accepts.add(String.fromCharCode(code));
    }
  }
  if (ignoreCase) {
    // Names are folded to lower case before they are compared, while a range
    // such as `[A-Z]` is written in upper case.
    for (const member of accepts) {
      accepts.add(foldCase(member));
    }
  }
  return { token: { kind: "class", negated, accepts }, next: index + 1 };
}

/**
 * Read a `[:name:]` at `index`, without `includes` when it is left open or names
 * no class Git knows. Without its `:]` the opening is an ordinary `[`.
 */
function readNamedClass(
  pattern: string,
  index: number,
): { includes: ((code: number) => boolean) | undefined; next: number } | undefined {
  if (!pattern.startsWith("[:", index)) {
    return undefined;
  }
  const close = pattern.indexOf("]", index + 2);
  if (close === -1) {
    return { includes: undefined, next: pattern.length };
  }
  if (close === index + 2 || pattern[close - 1] !== ":") {
    return undefined;
  }
  const name = pattern.slice(index + 2, close - 1);
  return {
    includes: Object.hasOwn(NAMED_CLASSES, name) ? NAMED_CLASSES[name] : undefined,
    next: close + 1,
  };
}

function readClassMember(
  pattern: string,
  index: number,
): { value: string; next: number } | undefined {
  const escaped = pattern[index] === "\\";
  const value = pattern[escaped ? index + 1 : index];
  return value === undefined ? undefined : { value, next: index + (escaped ? 2 : 1) };
}

/**
 * Split a pattern into segments, or `undefined` when it can match nothing.
 * A `**` counts as "any depth" only as a whole segment; anywhere else a run of
 * stars is one `*`.
 */
export function parseWildmatch(pattern: string, ignoreCase: boolean): RuleSegment[] | undefined {
  const segments: RuleSegment[] = [];
  let tokens: Token[] = [];
  let segmentStart = 0;
  const closeSegment = (end: number, needsName: boolean): void => {
    if (/^\*{2,}$/.test(pattern.slice(segmentStart, end))) {
      segments.push({ kind: "anyDepth" }, ...(needsName ? [ANY_NAME] : []));
    } else {
      segments.push({ kind: "name", tokens });
    }
    tokens = [];
  };
  let index = 0;
  while (index < pattern.length) {
    const character = pattern[index] ?? "";
    // An escaped separator is a separator.
    const separatorLength = character === "/" ? 1 : pattern.startsWith("\\/", index) ? 2 : 0;
    if (separatorLength > 0) {
      // Only a plain `/` lets the `**` before it stand for no directory.
      closeSegment(index, separatorLength === 2);
      index += separatorLength;
      segmentStart = index;
    } else if (character === "*") {
      if (tokens.at(-1)?.kind !== "star") {
        tokens.push({ kind: "star" });
      }
      index += 1;
    } else if (character === "?") {
      tokens.push({ kind: "any" });
      index += 1;
    } else if (character === "[") {
      const parsed = parseClass(pattern, index, ignoreCase);
      if (parsed === undefined) {
        return undefined;
      }
      tokens.push(parsed.token);
      index = parsed.next;
    } else {
      const value = character === "\\" ? pattern[index + 1] : character;
      if (value === undefined) {
        // A backslash with nothing to escape.
        return undefined;
      }
      tokens.push({ kind: "byte", value: ignoreCase ? foldCase(value) : value });
      index += character === "\\" ? 2 : 1;
    }
  }
  // `dir/**` is what `dir` holds, not `dir` itself, so a last `**` stands for
  // at least one name.
  closeSegment(pattern.length, true);
  return segments;
}

function matchesToken(token: Token | undefined, byte: string): boolean {
  switch (token?.kind) {
    case "byte":
      return token.value === byte;
    case "any":
      return true;
    case "class":
      return token.accepts.has(byte) !== token.negated;
    default:
      return false;
  }
}

/**
 * Match the elements of `values` from `start` up to `end` against a pattern in
 * which `isWild` elements stand for any run of elements. Falling back to the
 * most recent one is enough: an earlier one can always give up whatever the
 * later one needed.
 */
function matchesSequence<P, V>(
  pattern: readonly P[],
  values: ArrayLike<V>,
  isWild: (element: P | undefined) => boolean,
  matches: (element: P | undefined, value: V) => boolean,
  start = 0,
  end = values.length,
): boolean {
  let patternIndex = 0;
  let wildIndex = -1;
  let wildValueIndex = 0;
  let valueIndex = start;
  while (valueIndex < end) {
    if (isWild(pattern[patternIndex])) {
      if (patternIndex === pattern.length - 1) {
        return true;
      }
      wildIndex = patternIndex;
      wildValueIndex = valueIndex;
      patternIndex += 1;
      continue;
    }
    const value = values[valueIndex];
    if (value !== undefined && matches(pattern[patternIndex], value)) {
      patternIndex += 1;
      valueIndex += 1;
      continue;
    }
    if (wildIndex === -1) {
      return false;
    }
    wildValueIndex += 1;
    patternIndex = wildIndex + 1;
    valueIndex = wildValueIndex;
  }
  while (isWild(pattern[patternIndex])) {
    patternIndex += 1;
  }
  return patternIndex === pattern.length;
}

function matchesNameTokens(tokens: readonly Token[], name: string): boolean {
  return matchesSequence(tokens, name, (token) => token?.kind === "star", matchesToken);
}

/** Whether `names`, as {@link toByteNames} returns them, match `segments` from `start` on. */
export function matchesWildmatch(
  segments: readonly RuleSegment[],
  names: readonly string[],
  start = 0,
): boolean {
  // What follows the last `**` stands for one name each. Looking at those names
  // first, from the end, settles nearly every rule without going through a deep
  // path.
  const wild = segments.findLastIndex(isAnyDepth);
  const split = names.length - (segments.length - 1 - wild);
  if (split < start || (wild === -1 && split !== start)) {
    return false;
  }
  for (let index = names.length - 1; index >= split; index -= 1) {
    if (!matchesSegment(segments[wild + 1 + index - split], names[index] ?? "")) {
      return false;
    }
  }
  return (
    wild === -1 ||
    matchesSequence(segments.slice(0, wild + 1), names, isAnyDepth, matchesSegment, start, split)
  );
}

function isAnyDepth(segment: RuleSegment | undefined): boolean {
  return segment?.kind === "anyDepth";
}

function matchesSegment(segment: RuleSegment | undefined, name: string): boolean {
  return segment?.kind === "name" && matchesNameTokens(segment.tokens, name);
}

/** Drop trailing spaces, keeping one that a backslash escapes. */
function trimTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === " ") {
    end -= 1;
  }
  let backslashes = 0;
  while (line[end - 1 - backslashes] === "\\") {
    backslashes += 1;
  }
  return line.slice(0, end < line.length && backslashes % 2 === 1 ? end + 1 : end);
}

function parseRule(line: string, ignoreCase: boolean): IgnoreRule | undefined {
  let pattern = line;
  const negated = pattern.startsWith("!");
  if (negated) {
    pattern = pattern.slice(1);
  }
  // A rule ending in `/` matches directories only, and directories are all that
  // is ever asked about, so the separator carries nothing further.
  if (pattern.endsWith("/")) {
    pattern = pattern.slice(0, -1);
  }
  // A separator anywhere but at the end ties the rule to the directory of its
  // file; without one it applies at any depth.
  const anchored = pattern.includes("/");
  // Git reads the dots in `/...` as a name; here that rule has never had an effect.
  const hasNoEffect = /^\/\.+$/.test(pattern);
  if (pattern.startsWith("/")) {
    pattern = pattern.slice(1);
  }
  if (pattern === "" || hasNoEffect) {
    return undefined;
  }
  const segments = parseWildmatch(pattern, ignoreCase);
  if (segments === undefined) {
    return undefined;
  }
  return {
    negated,
    segments: anchored ? segments : [{ kind: "anyDepth" }, ...segments],
  };
}

/** Parse the content of one ignore file. */
export function parseIgnoreRules({
  content,
  ignoreCase,
}: {
  content: string;
  ignoreCase: boolean;
}): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const text of toByteString(content.replace(/^\uFEFF/, "")).split("\n")) {
    // Git reads a line up to the first NUL.
    const [line = ""] = text.split("\0", 1);
    if (line.startsWith("#")) {
      continue;
    }
    const pattern = trimTrailingSpaces(line.replace(/\r$/, ""));
    const rule = pattern === "" ? undefined : parseRule(pattern, ignoreCase);
    if (rule !== undefined) {
      rules.push(rule);
    }
  }
  return rules;
}

/**
 * What the last rule matching a directory says about it: `true` to ignore it,
 * `false` to include it again, `undefined` when no rule names it. `names` are
 * the segments of its path, as {@link toByteNames} returns them; the ones from
 * `start` on are below the ignore file.
 */
export function judgeDirectory(
  rules: readonly IgnoreRule[],
  names: readonly string[],
  start = 0,
): boolean | undefined {
  const rule = rules.findLast(({ segments }) => matchesWildmatch(segments, names, start));
  return rule === undefined ? undefined : !rule.negated;
}
