/**
 * One word of a name written in any case style. The alternatives are tried in
 * order at each position:
 *
 * 1. a run of digits (`v2` is `v`, `2`)
 * 2. capitals that no lowercase letter follows (`API`, the `HTTP` of `HTTPServer`)
 * 3. lowercase letters with at most one capital in front (`Server`, `case`)
 * 4. a run of letters starting with one that has no case (kanji, kana, ...)
 * 5. a single emoji
 *
 * Everything else, such as spaces, punctuation and combining marks, separates
 * words and is dropped.
 */
const WORD_PATTERN =
  /[0-9]+|\p{Lu}+(?!\p{Ll})|\p{Lu}?\p{Ll}+|\p{L}+|\p{Emoji_Presentation}|\p{Extended_Pictographic}/gu;

/** `value` as lowercase words joined with `-`: `APIReference_v2` is `api-reference-v-2`. */
export function kebabCase(value: string): string {
  return (value.match(WORD_PATTERN) ?? []).map((word) => word.toLowerCase()).join("-");
}
