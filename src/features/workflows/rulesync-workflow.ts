import { join } from "node:path";

import { RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import { RulesyncFile, type RulesyncFileFromFileParams } from "../../types/rulesync-file.js";
import { readFileContent } from "../../utils/file.js";

/** File extension of a workflow script. */
export const WORKFLOW_FILE_EXTENSION = ".js";

// A saved workflow must begin with `export const meta = { name, description }`;
// Claude Code reads the command name from `meta.name`.
// @see https://code.claude.com/docs/en/workflows#edit-a-saved-script
const WORKFLOW_META_EXPORT_PATTERN = /\bexport\s+const\s+meta\s*=/;

/**
 * Whether a workflow script declares the `export const meta` block Claude Code
 * reads the command name from.
 */
export function hasWorkflowMetaExport(content: string): boolean {
  return WORKFLOW_META_EXPORT_PATTERN.test(content);
}

const IDENTIFIER_START_PATTERN = /[A-Za-z_$]/;
const IDENTIFIER_PART_PATTERN = /[A-Za-z0-9_$]/;
const WHITESPACE_PATTERN = /\s/;

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  r: "\r",
  t: "\t",
  b: "\b",
  f: "\f",
  v: "\v",
  "0": "\0",
};

/**
 * Read a quoted string starting at `start` (the opening quote) and return its
 * raw text between the quotes and the index just past the closing quote, or
 * `undefined` when the string is not closed.
 */
function readQuoted({
  content,
  start,
}: {
  content: string;
  start: number;
}): { raw: string; end: number } | undefined {
  const quote = content[start];
  let index = start + 1;
  while (index < content.length) {
    const char = content[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === quote) {
      return { raw: content.slice(start + 1, index), end: index + 1 };
    }
    index += 1;
  }
  return undefined;
}

/** Decode the common escapes of a JavaScript string literal's raw text. */
function decodeStringLiteral(raw: string): string {
  return raw.replace(
    /\\(u\{[0-9A-Fa-f]+\}|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|\r\n|[\s\S])/g,
    (_match, escape: string) => {
      if (escape.startsWith("u{")) return String.fromCodePoint(parseInt(escape.slice(2, -1), 16));
      if (escape.startsWith("u") && escape.length === 5) {
        return String.fromCharCode(parseInt(escape.slice(1), 16));
      }
      if (escape.startsWith("x") && escape.length === 3) {
        return String.fromCharCode(parseInt(escape.slice(1), 16));
      }
      // A backslash before a line break continues the line.
      if (escape === "\n" || escape === "\r\n" || escape === "\r") return "";
      return SIMPLE_ESCAPES[escape] ?? escape;
    },
  );
}

function skipWhitespace({ content, start }: { content: string; start: number }): number {
  let index = start;
  while (index < content.length && WHITESPACE_PATTERN.test(content[index] ?? "")) index += 1;
  return index;
}

/**
 * The string value of the property whose key ends just before `start`, when
 * that value is a plain string literal (no template substitution) directly
 * followed by `,` or `}`. Anything else (a number, an array, a concatenation)
 * yields `undefined`.
 */
function readPlainStringValue({
  content,
  start,
}: {
  content: string;
  start: number;
}): string | undefined {
  let index = skipWhitespace({ content, start });
  if (content[index] !== ":") return undefined;
  index = skipWhitespace({ content, start: index + 1 });
  const quote = content[index];
  if (quote !== '"' && quote !== "'" && quote !== "`") return undefined;
  const quoted = readQuoted({ content, start: index });
  if (!quoted) return undefined;
  if (quote === "`" && quoted.raw.includes("${")) return undefined;
  const after = content[skipWhitespace({ content, start: quoted.end })];
  if (after !== "," && after !== "}") return undefined;
  return decodeStringLiteral(quoted.raw);
}

/** A top-level property of a workflow's `meta` literal. */
export type WorkflowMetaEntry = {
  key: string;
  /** The value when it is a plain string literal, otherwise `undefined`. */
  value?: string;
};

type MetaScanState = {
  content: string;
  entries: WorkflowMetaEntry[];
  depth: number;
  /** Whether the next token at depth 1 sits where a property key may start. */
  expectKey: boolean;
};

/** Sentinel a scan step returns when the literal cannot be scanned. */
const SCAN_FAILED = -1;

function pushMetaEntry({
  state,
  key,
  keyEnd,
}: {
  state: MetaScanState;
  key: string;
  keyEnd: number;
}): void {
  const value = readPlainStringValue({ content: state.content, start: keyEnd });
  state.entries.push(value === undefined ? { key } : { key, value });
  state.expectKey = false;
}

/**
 * Skip a comment starting at `index`. Returns the index after it, `undefined`
 * when there is no comment there, or {@link SCAN_FAILED} when it is unclosed.
 */
function skipComment({ content, index }: { content: string; index: number }): number | undefined {
  if (content[index] !== "/") return undefined;
  const next = content[index + 1];
  if (next === "/") {
    const end = content.indexOf("\n", index);
    return end === -1 ? SCAN_FAILED : end + 1;
  }
  if (next === "*") {
    const end = content.indexOf("*/", index + 2);
    return end === -1 ? SCAN_FAILED : end + 2;
  }
  return undefined;
}

/** Scan a string at `index`, recording it as a key where one may start. */
function scanQuoted({ state, index }: { state: MetaScanState; index: number }): number {
  const quote = state.content[index];
  const quoted = readQuoted({ content: state.content, start: index });
  if (!quoted) return SCAN_FAILED;
  if (state.depth === 1 && state.expectKey && quote !== "`") {
    pushMetaEntry({ state, key: decodeStringLiteral(quoted.raw), keyEnd: quoted.end });
  }
  state.expectKey = false;
  return quoted.end;
}

/** Scan an identifier at `index`, recording it as a key where one may start. */
function scanIdentifier({ state, index }: { state: MetaScanState; index: number }): number {
  const { content } = state;
  let end = index + 1;
  while (end < content.length && IDENTIFIER_PART_PATTERN.test(content[end] ?? "")) end += 1;
  if (state.depth === 1 && state.expectKey) {
    pushMetaEntry({ state, key: content.slice(index, end), keyEnd: end });
  }
  state.expectKey = false;
  return end;
}

/**
 * Scan one token at `index` and return the index after it, or
 * {@link SCAN_FAILED}. The caller stops once `state.depth` drops to 0.
 */
function scanMetaToken({ state, index }: { state: MetaScanState; index: number }): number {
  const { content } = state;
  const char = content[index] ?? "";
  const afterComment = skipComment({ content, index });
  if (afterComment !== undefined) return afterComment;
  if (char === '"' || char === "'" || char === "`") return scanQuoted({ state, index });
  if (IDENTIFIER_START_PATTERN.test(char)) return scanIdentifier({ state, index });
  if (char === "{" || char === "[" || char === "(") {
    state.depth += 1;
    state.expectKey = state.depth === 1;
  } else if (char === "}" || char === "]" || char === ")") {
    state.depth -= 1;
  } else if (char === ",") {
    state.expectKey = state.depth === 1;
  } else if (!WHITESPACE_PATTERN.test(char)) {
    state.expectKey = false;
  }
  return index + 1;
}

/**
 * The top-level properties of the object literal assigned by
 * `export const meta =`, in source order, or `undefined` when there is no such
 * literal or it cannot be scanned (an unclosed string, comment or brace).
 * Nested objects, arrays, strings and comments are skipped, so only the
 * properties of `meta` itself count. This is a light scanner for the pure
 * literal the workflow runtimes require, not a JavaScript parser.
 */
export function extractWorkflowMetaEntries(content: string): WorkflowMetaEntry[] | undefined {
  const match = WORKFLOW_META_EXPORT_PATTERN.exec(content);
  if (!match) return undefined;
  let index = skipWhitespace({ content, start: match.index + match[0].length });
  if (content[index] !== "{") return undefined;

  const state: MetaScanState = { content, entries: [], depth: 0, expectKey: false };
  while (index < content.length) {
    index = scanMetaToken({ state, index });
    if (index === SCAN_FAILED) return undefined;
    if (state.depth === 0) return state.entries;
  }
  return undefined;
}

type RulesyncWorkflowSettablePaths = {
  relativeDirPath: string;
};

/**
 * A workflow script under `.rulesync/workflows/<name>.js`. Workflows are plain
 * JavaScript with no frontmatter, so the file is carried byte for byte: there
 * is nothing to convert and no per-target selection.
 */
export class RulesyncWorkflow extends RulesyncFile {
  static getSettablePaths(): RulesyncWorkflowSettablePaths {
    return { relativeDirPath: RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH };
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: RulesyncFileFromFileParams): Promise<RulesyncWorkflow> {
    const dirPath = relativeDirPath ?? this.getSettablePaths().relativeDirPath;
    const fileContent = await readFileContent(join(outputRoot, dirPath, relativeFilePath));
    return new RulesyncWorkflow({
      outputRoot,
      relativeDirPath: dirPath,
      relativeFilePath,
      fileContent,
    });
  }
}
