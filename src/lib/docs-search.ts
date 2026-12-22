/**
 * How much a match in each field counts: titles and headings identify a
 * document better than a body mention.
 */
const FIELDS = [
  { name: "title", weight: 4 },
  { name: "headings", weight: 3 },
  { name: "id", weight: 2 },
  { name: "body", weight: 1 },
] as const;

/** The usual BM25 constants: how fast repeats stop adding score, and how much length discounts it. */
const TERM_SATURATION = 1.2;
const LENGTH_NORMALIZATION = 0.75;

/**
 * Words of a question that say nothing about its subject, ignored next to
 * words that do. "why" is not one of them: a page is named after it.
 */
const FILLER_WORDS = new Set(
  "a an and are can do does for how i in is it my of on or the to what when where which with".split(
    " ",
  ),
);

export type SearchableDocument = Record<(typeof FIELDS)[number]["name"], string>;

/** Lowercased runs of letters and digits, so `command-syntax` is two words. */
function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

/** Word count of a text, and how often each of `terms` occurs in it. */
function countTerms({ text, terms }: { text: string; terms: Set<string> }): {
  length: number;
  counts: Map<string, number>;
} {
  const words = wordsOf(text);
  const counts = new Map<string, number>();
  for (const word of words) {
    if (terms.has(word)) {
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }
  return { length: words.length, counts };
}

/**
 * Identifiers of the documents that contain any word of `query`, best match
 * first. Words match whole and case-insensitively. The score is BM25 summed
 * over the fields: a word counts more the fewer documents contain it, the more
 * often it occurs, the shorter the field is, and the more the field weighs.
 */
export function rankDocuments({
  documents,
  query,
}: {
  documents: SearchableDocument[];
  query: string;
}): string[] {
  const words = new Set(wordsOf(query));
  const subjects = words.difference(FILLER_WORDS);
  const terms = subjects.size > 0 ? subjects : words;
  const scores = new Map<string, number>();

  const indexed = documents.map((document) => ({
    id: document.id,
    fields: FIELDS.map(({ name, weight }) => ({
      weight,
      ...countTerms({ text: document[name], terms }),
    })),
  }));
  const averageLengths = FIELDS.map(
    (_, index) =>
      indexed.reduce((total, { fields }) => total + (fields[index]?.length ?? 0), 0) /
      indexed.length,
  );

  for (const term of terms) {
    const matches = indexed.filter(({ fields }) => fields.some(({ counts }) => counts.has(term)));
    const rarity = Math.log(1 + (indexed.length - matches.length + 0.5) / (matches.length + 0.5));
    for (const { id, fields } of matches) {
      const relevance = fields.reduce((total, { weight, length, counts }, index) => {
        const count = counts.get(term) ?? 0;
        if (count === 0) {
          return total;
        }
        const relativeLength = length / (averageLengths[index] ?? length);
        const damping =
          TERM_SATURATION * (1 - LENGTH_NORMALIZATION + LENGTH_NORMALIZATION * relativeLength);
        return total + (weight * count) / (count + damping);
      }, 0);
      scores.set(id, (scores.get(id) ?? 0) + rarity * relevance);
    }
  }

  return [...scores].toSorted(([, left], [, right]) => right - left).map(([id]) => id);
}
