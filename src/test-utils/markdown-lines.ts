import { expect } from "vite-plus/test";

/**
 * Assert that every line of generated Markdown is at most `width` columns
 * (markdownlint's MD013 defaults to 80) and that no inline code span is split
 * across lines, which shows as an odd backtick count. Code fence lines are left
 * out of the backtick check, but still count toward the width, as in MD013.
 */
export function expectMarkdownLinesWithin({ text, width }: { text: string; width: number }): void {
  for (const line of text.split("\n")) {
    expect(line.length, `line longer than ${width} columns: ${line}`).toBeLessThanOrEqual(width);
    if (!/^\s*(```|~~~)/u.test(line)) {
      expect(line.split("`").length % 2, `inline code split across lines: ${line}`).toBe(1);
    }
  }
}
