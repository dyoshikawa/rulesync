import { isUtf8 } from "node:buffer";
import { isAbsolute } from "node:path";

import { escapeControlCharacters } from "./control-characters.js";

/** Unchanged lines shown around each change, as `git diff` shows. */
const CONTEXT_LINES = 3;

/**
 * The largest comparison table built to line two texts up: about 2,000 changed
 * lines against 2,000, or 16 MB. Past it the changed region is shown as one
 * block removed and one added, which is still a correct diff, only longer.
 */
const MAX_TABLE_CELLS = 4_000_000;

type DiffLine = { mark: " " | "-" | "+"; text: string };

/** Each line keeps its `\n`, so a missing final newline counts as a difference. */
function splitLines(text: string): string[] {
  return text === "" ? [] : text.split(/(?<=\n)/);
}

/** Line up the lines two texts share (longest common subsequence) and mark the rest. */
function diffLines({ before, after }: { before: string[]; after: string[] }): DiffLine[] {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start++;
  let tail = 0;
  while (tail < shorter - start && before.at(-1 - tail) === after.at(-1 - tail)) tail++;

  const removed = before.slice(start, before.length - tail);
  const added = after.slice(start, after.length - tail);
  const mark = (lines: string[], sign: DiffLine["mark"]): DiffLine[] =>
    lines.map((text) => ({ mark: sign, text }));
  return [
    ...mark(before.slice(0, start), " "),
    ...(removed.length * added.length > MAX_TABLE_CELLS
      ? [...mark(removed, "-"), ...mark(added, "+")]
      : diffChangedLines({ removed, added })),
    ...mark(before.slice(before.length - tail), " "),
  ];
}

function diffChangedLines({ removed, added }: { removed: string[]; added: string[] }): DiffLine[] {
  // common[i * width + j]: how many lines `removed` from i and `added` from j share.
  const width = added.length + 1;
  const common = new Uint32Array((removed.length + 1) * width);
  const commonFrom = (i: number, j: number): number => common[i * width + j] ?? 0;
  for (let i = removed.length - 1; i >= 0; i--) {
    for (let j = added.length - 1; j >= 0; j--) {
      common[i * width + j] =
        removed[i] === added[j]
          ? commonFrom(i + 1, j + 1) + 1
          : Math.max(commonFrom(i + 1, j), commonFrom(i, j + 1));
    }
  }

  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < removed.length || j < added.length) {
    const oldLine = removed[i];
    const newLine = added[j];
    if (oldLine !== undefined && oldLine === newLine) {
      lines.push({ mark: " ", text: oldLine });
      i++;
      j++;
    } else if (
      oldLine !== undefined &&
      (newLine === undefined || commonFrom(i + 1, j) >= commonFrom(i, j + 1))
    ) {
      lines.push({ mark: "-", text: oldLine });
      i++;
    } else {
      lines.push({ mark: "+", text: newLine ?? "" });
      j++;
    }
  }
  return lines;
}

/** `@@` range: 1-based, except that an empty range names the line before it. */
function formatRange({ linesBefore, count }: { linesBefore: number; count: number }): string {
  return count === 1 ? `${linesBefore + 1}` : `${linesBefore + (count === 0 ? 0 : 1)},${count}`;
}

function formatHunks(lines: DiffLine[]): string[] {
  const hunks: Array<{ from: number; to: number }> = [];
  for (const [index, { mark }] of lines.entries()) {
    if (mark === " ") continue;
    const from = Math.max(0, index - CONTEXT_LINES);
    const to = Math.min(lines.length, index + CONTEXT_LINES + 1);
    const previous = hunks.at(-1);
    if (previous !== undefined && from <= previous.to) {
      previous.to = to;
    } else {
      hunks.push({ from, to });
    }
  }

  const output: string[] = [];
  let position = 0;
  let oldLines = 0;
  let newLines = 0;
  for (const { from, to } of hunks) {
    // Only unchanged lines lie between two hunks.
    oldLines += from - position;
    newLines += from - position;
    position = to;
    const shown = lines.slice(from, to);
    const oldCount = shown.filter(({ mark }) => mark !== "+").length;
    const newCount = shown.filter(({ mark }) => mark !== "-").length;
    const oldRange = formatRange({ linesBefore: oldLines, count: oldCount });
    const newRange = formatRange({ linesBefore: newLines, count: newCount });
    output.push(`@@ -${oldRange} +${newRange} @@`);
    for (const { mark, text } of shown) {
      const terminated = text.endsWith("\n");
      output.push(mark + escapeControlCharacters(terminated ? text.slice(0, -1) : text));
      if (!terminated) output.push("\\ No newline at end of file");
    }
    oldLines += oldCount;
    newLines += newCount;
  }
  return output;
}

/** What `git diff` calls text, except that invalid UTF-8 counts as binary too. */
function isText(content: Buffer): boolean {
  return isUtf8(content) && !content.includes(0);
}

/**
 * The change to one file in unified diff format, without a final newline;
 * `null` stands for a file that does not exist. Control characters are escaped
 * (`\r`, `\u001b`), so the text is safe to print and a change of line endings
 * is visible. That makes it a diff to read, not always one to apply.
 */
export function formatUnifiedDiff({
  path,
  before,
  after,
}: {
  path: string;
  before: Buffer | null;
  after: Buffer | null;
}): string {
  const side = (prefix: string, content: Buffer | null): string =>
    content === null
      ? "/dev/null"
      : escapeControlCharacters(isAbsolute(path) ? path : `${prefix}/${path}`);
  const oldName = side("a", before);
  const newName = side("b", after);
  const oldContent = before ?? Buffer.alloc(0);
  const newContent = after ?? Buffer.alloc(0);
  if (!isText(oldContent) || !isText(newContent)) {
    return `Binary files ${oldName} and ${newName} differ`;
  }
  const lines = diffLines({
    before: splitLines(oldContent.toString("utf-8")),
    after: splitLines(newContent.toString("utf-8")),
  });
  return [`--- ${oldName}`, `+++ ${newName}`, ...formatHunks(lines)].join("\n");
}
