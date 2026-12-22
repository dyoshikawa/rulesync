/** A run of letters, a run of digits, or one emoji. Anything else separates words. */
const RUN_PATTERN = /\p{L}+|[0-9]+|\p{Emoji_Presentation}|\p{Extended_Pictographic}/gu;

/** The first letter that is neither upper nor lower case (kanji, kana, ...). */
const UNCASED_LETTER_PATTERN = /[^\p{Lu}\p{Ll}]/u;

/** Between `e` and `S` in `caseStyle`, and between `P` and `S` in `HTTPServer`. */
const CASE_BOUNDARY_PATTERN = /(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u;

/**
 * Split a run at its case changes. Case stops meaning anything at the first
 * letter without one, so the run is a single word from there on.
 */
function splitRun(run: string): string[] {
  const uncasedStart = run.search(UNCASED_LETTER_PATTERN);
  if (uncasedStart === -1) {
    return run.split(CASE_BOUNDARY_PATTERN);
  }
  const cased = run.slice(0, uncasedStart);
  const rest = run.slice(uncasedStart);
  return cased === "" ? [rest] : [...cased.split(CASE_BOUNDARY_PATTERN), rest];
}

/** `value` as lowercase words joined with `-`: `APIReference_v2` is `api-reference-v-2`. */
export function kebabCase(value: string): string {
  return (value.match(RUN_PATTERN) ?? [])
    .flatMap(splitRun)
    .map((word) => word.toLowerCase())
    .join("-");
}
