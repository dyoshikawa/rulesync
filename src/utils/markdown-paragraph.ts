import { truncateText } from "./truncate.js";

/** An ATX markdown heading line (`#` … `######`). */
const HEADING_LINE = /^#{1,6}(\s|$)/;

/**
 * The first non-heading paragraph of a Markdown body, collapsed onto one line.
 *
 * JetBrains Junie falls back to this paragraph as the description of a skill,
 * subagent or custom slash command whose frontmatter omits one, and rulesync
 * derives a missing Warp skill description from it too. Warp's own extractor
 * differs in edge cases
 * (it drops every `#`-leading line from each blank-line-separated block and
 * uses the first block that still has text, instead of stopping at a heading;
 * see `deriveWarpDescriptionFromBody` in `warp-skill.ts`). Heading
 * lines are skipped rather than taken, so a body opening with `# Title` does
 * not yield the title. A paragraph runs to the first blank line or heading, and is
 * collapsed onto one line because callers store it as a YAML frontmatter value.
 * A fenced code block is not treated specially: it is ordinary content, so a
 * body whose first paragraph is a fence yields the fence text. Returns an empty
 * string when the body holds no such paragraph.
 */
export function firstNonHeadingParagraph(body: string): string {
  const paragraph: string[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (paragraph.length === 0) {
      // Still looking for the paragraph: blank lines and headings are skipped.
      if (line === "" || HEADING_LINE.test(line)) continue;
      paragraph.push(line);
      continue;
    }
    // Inside the paragraph: a blank line or a heading ends it.
    if (line === "" || HEADING_LINE.test(line)) break;
    paragraph.push(line);
  }
  return paragraph.join(" ").trim();
}

/** Whether a parsed frontmatter text field is absent, YAML `null`, or blank. */
export function isMissingText(value: unknown): boolean {
  return (
    value === undefined || value === null || (typeof value === "string" && value.trim() === "")
  );
}

/**
 * Derive a description from the first non-heading paragraph of a Markdown body,
 * truncated to `maxLength` characters, or by `truncate` (which receives the
 * paragraph as `text` together with `maxLength`) for a tool-specific rule.
 * Returns `undefined` when the body has no non-heading paragraph.
 */
export function deriveDescriptionFromBody({
  body,
  maxLength,
  truncate,
}: {
  body: string;
  maxLength: number;
  truncate?: (params: { text: string; maxLength: number }) => string;
}): string | undefined {
  const paragraph = firstNonHeadingParagraph(body);
  if (paragraph === "") return undefined;
  return truncate
    ? truncate({ text: paragraph, maxLength })
    : truncateText({
        text: paragraph,
        maxLength,
        suffix: "",
      });
}
