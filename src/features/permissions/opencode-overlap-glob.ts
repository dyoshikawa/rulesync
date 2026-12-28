import { createShadowingRestrictionsTest } from "./shell-command-categories.js";

/**
 * Whether two globs can name one input, with the left side's parsed test
 * built once per distinct pattern rather than once per pair. Both sides are
 * first read as OpenCode's `Wildcard.match` reads them (see
 * `toOpencodeOverlapGlob`), which takes the colon of a trailing `:*` literally.
 */
export function createGlobsOverlap(): (left: string, right: string) => boolean {
  const tests = new Map<string, (allowPattern: string) => string[]>();
  return (left, right) => {
    let test = tests.get(left);
    if (test === undefined) {
      test = createShadowingRestrictionsTest(
        [{ pattern: toOpencodeOverlapGlob(left), fromAllToolsCategory: false }],
        { comparesCommands: false },
      );
      tests.set(left, test);
    }
    return test(toOpencodeOverlapGlob(right)).length > 0;
  };
}

/**
 * A pattern as the overlap test's glob, covering every input OpenCode's
 * `Wildcard.match` may match it against: a `\` is read as `/` on both sides
 * there, a bracket is a literal character rather than the start of a class
 * (so it becomes `?`, which also matches it), and on Windows letters match
 * whatever their case (so each character is compared by the canonical case
 * JavaScript's case-insensitive matching uses). Each rewrite only widens, so
 * the test can report more overlaps, never fewer.
 */
function toOpencodeOverlapGlob(pattern: string): string {
  return [...pattern.replaceAll("\\", "/")]
    .map((character) => {
      if (character === "[" || character === "]") return "?";
      return toCanonicalCase(character);
    })
    .join("");
}

/**
 * A character in the case JavaScript's case-insensitive matching compares it
 * by: its upper case, unless that is not one character (`ß` is `SS`) or turns
 * a non-ASCII character into an ASCII one (`ı` is `I`), which the regular
 * expression flag `i` (without `u`) does not map.
 */
function toCanonicalCase(character: string): string {
  const upper = character.toUpperCase();
  return [...upper].length === 1 && !(character.charCodeAt(0) > 127 && upper.charCodeAt(0) <= 127)
    ? upper
    : character;
}
