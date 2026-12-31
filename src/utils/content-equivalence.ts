import { extname } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import * as smolToml from "smol-toml";

import { addTrailingNewline } from "./file.js";
import { parseFrontmatter } from "./frontmatter.js";
import { loadYaml } from "./yaml.js";

/**
 * Result of a structured parse. `ok: false` means "this content is not parseable
 * as its extension's format" — distinct from a successful parse that happens to
 * yield `undefined` (e.g. `loadYaml` on a comment-only document).
 */
type ParseResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

const PARSE_FAILED: ParseResult = { ok: false };

/**
 * Structured parse for known extensions. JSON and JSONC both go through
 * jsonc-parser (valid JSON parses the same as JSONC). Returns `ok: false` for
 * unknown extensions and for content that does not parse.
 */
function tryParseStructured({
  filePath,
  content,
}: {
  filePath: string;
  content: string;
}): ParseResult {
  const ext = extname(filePath).toLowerCase();

  switch (ext) {
    case ".json":
    case ".jsonc": {
      const errors: ParseError[] = [];
      const value = parseJsonc(content, errors);
      return errors.length > 0 ? PARSE_FAILED : { ok: true, value };
    }
    case ".yaml":
    case ".yml":
      try {
        return { ok: true, value: loadYaml(content) };
      } catch {
        return PARSE_FAILED;
      }
    case ".toml":
      try {
        return { ok: true, value: smolToml.parse(content) };
      } catch {
        return PARSE_FAILED;
      }
    default:
      return PARSE_FAILED;
  }
}

/**
 * Key paths, from the document root (a Markdown file's frontmatter), of the
 * objects whose key order carries meaning: a permission map that the tool
 * reads first- or last-match-wins.
 */
export type OrderedKeyPaths = ReadonlyArray<readonly string[]>;

/** The value at `path` under `root`, or `undefined` where the path leaves the objects. */
function valueAtKeyPath({ root, path }: { root: unknown; path: readonly string[] }): unknown {
  let value = root;
  for (const key of path) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) {
      return undefined;
    }
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/**
 * Whether two values that are already deep-equal list the keys of every object
 * under them in the same order (array elements compared pairwise).
 * `isDeepStrictEqual` ignores key order, which is right for most files and
 * wrong for a map the tool evaluates in order.
 */
function sameKeyOrder(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.every((item, index) => sameKeyOrder(item, right[index]));
  }
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) {
    return true;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key, index) =>
        key === rightKeys[index] &&
        sameKeyOrder(
          (left as Record<string, unknown>)[key],
          (right as Record<string, unknown>)[key],
        ),
    )
  );
}

/**
 * Whether two parsed documents say the same thing: equal regardless of key
 * order, except under `orderedKeyPaths`, where the key order must match too
 * (`[[]]` compares the order of every object in the documents).
 */
export function structuredValuesEquivalent({
  expected,
  existing,
  orderedKeyPaths,
}: {
  expected: unknown;
  existing: unknown;
  orderedKeyPaths: OrderedKeyPaths;
}): boolean {
  return (
    isDeepStrictEqual(expected, existing) &&
    orderedKeyPaths.every((path) =>
      sameKeyOrder(
        valueAtKeyPath({ root: expected, path }),
        valueAtKeyPath({ root: existing, path }),
      ),
    )
  );
}

/**
 * The parsed body often starts with extra newlines right after the closing ---; strip those so the
 * body matches across generators vs on-disk formatters. Trailing whitespace is normalized via
 * addTrailingNewline (trimEnd + single newline), same as writes.
 */
function normalizeMarkdownBody(body: string): string {
  return addTrailingNewline(body.replace(/^\n+/, ""));
}

function tryMarkdownEquivalent({
  expected,
  existing,
  orderedKeyPaths,
}: {
  expected: string;
  existing: string;
  orderedKeyPaths: OrderedKeyPaths;
}): boolean | undefined {
  try {
    const parsedExpected = parseFrontmatter(expected);
    const parsedExisting = parseFrontmatter(existing);

    if (
      !structuredValuesEquivalent({
        expected: parsedExpected.frontmatter,
        existing: parsedExisting.frontmatter,
        orderedKeyPaths,
      })
    ) {
      return false;
    }

    return (
      normalizeMarkdownBody(parsedExpected.body) === normalizeMarkdownBody(parsedExisting.body)
    );
  } catch {
    return undefined;
  }
}

/**
 * Structured compare for known extensions. Returns `undefined` when this path should use
 * strict text comparison instead (unknown extension, or parse not applicable / failed).
 * Key order counts only under `orderedKeyPaths`.
 */
function tryFileContentsEquivalent({
  filePath,
  expected,
  existing,
  orderedKeyPaths,
}: {
  filePath: string;
  expected: string;
  existing: string;
  orderedKeyPaths: OrderedKeyPaths;
}): boolean | undefined {
  const ext = extname(filePath).toLowerCase();

  if (ext === ".md" || ext === ".mdc") {
    return tryMarkdownEquivalent({ expected, existing, orderedKeyPaths });
  }

  const parsedExpected = tryParseStructured({ filePath, content: expected });
  const parsedExisting = tryParseStructured({ filePath, content: existing });

  if (!parsedExpected.ok || !parsedExisting.ok) {
    return undefined;
  }

  return structuredValuesEquivalent({
    expected: parsedExpected.value,
    existing: parsedExisting.value,
    orderedKeyPaths,
  });
}

/**
 * Whether a parsed structured value carries no information: `null`/`undefined`,
 * an empty array, or a plain object whose every value is itself empty by this
 * same rule. Any scalar (string, number, boolean) counts as content.
 *
 * Deliberately conservative — anything it cannot prove empty counts as content,
 * because the only consequence of "not empty" is that the file gets written:
 *
 * - A non-empty array is content regardless of what its elements hold, so
 *   `[{}]` counts as content while `{"a":{}}` does not.
 * - An object with a non-plain prototype counts as content. That covers `Date` /
 *   `TomlDate` values (whose payload is invisible to `Object.values`) and a
 *   `{"__proto__": {…}}` entry, which jsonc-parser resolves by replacing the
 *   prototype rather than creating an own property. (`{"__proto__": null}` still
 *   counts as empty — a null prototype hides nothing.)
 * - A value already on the current path counts as content, so a self-referential
 *   YAML anchor cannot drive this into infinite recursion.
 */
function isEmptyStructuredValue({
  value,
  seen = new Set(),
}: {
  value: unknown;
  seen?: Set<object>;
}): boolean {
  if (value === null || value === undefined) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (typeof value === "object") {
    if (seen.has(value)) {
      return false;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return false;
    }
    seen.add(value);
    const empty = Object.values(value).every((child) =>
      isEmptyStructuredValue({ value: child, seen }),
    );
    seen.delete(value);
    return empty;
  }
  return false;
}

/**
 * Whether generated content carries nothing worth writing — an empty structured
 * document such as `{}`, `{"permissions":{}}` or `{"mcpServers":{}}`, or (for
 * unstructured formats) whitespace-only text.
 *
 * Used to avoid creating shared, user-managed config files that rulesync merges
 * into but does not own: writing an empty file there hands the user a file to
 * manage without giving them anything in return.
 */
export function fileContentIsEmptyPayload({
  filePath,
  content,
}: {
  filePath: string;
  content: string;
}): boolean {
  if (content.trim() === "") {
    return true;
  }

  const parsed = tryParseStructured({ filePath, content });

  return parsed.ok && isEmptyStructuredValue({ value: parsed.value });
}

/**
 * Whether content parses as its extension's structured format and carries
 * something — the opposite of {@link fileContentIsEmptyPayload} for content
 * that parses, and `false` for content that does not. A leading byte order mark
 * is skipped, as it is when the file is read.
 */
export function fileContentIsNonEmptyDocument({
  filePath,
  content,
}: {
  filePath: string;
  content: string;
}): boolean {
  const parsed = tryParseStructured({ filePath, content: content.replace(/^\uFEFF/, "") });
  return parsed.ok && !isEmptyStructuredValue({ value: parsed.value });
}

/**
 * Whether content is a document with nothing in it at all — not even a comment:
 * blank text, or a bare `{}`. What a shared config file serializes to once its
 * last key is gone.
 */
export function fileContentIsBlankDocument(content: string): boolean {
  const trimmed = content.trim();
  return trimmed === "" || trimmed === "{}";
}

/**
 * Whether on-disk content is equivalent to generated content for --check / dry-run.
 *
 * Uses structured comparison for JSON/JSONC (via jsonc-parser), YAML, TOML, and Markdown-like
 * frontmatter files (.md, .mdc — same frontmatter parser as elsewhere). The structured
 * comparison ignores comments, whitespace and key order, except that the objects under
 * `orderedKeyPaths` (see `AiFile.getOrderedKeyPaths`; in a Markdown file, paths into its
 * frontmatter) must also list their keys in the same order: there the same entries in
 * another order decide differently.
 *
 * A JSON or JSONC file that only one side starts with a byte order mark is not equivalent,
 * although Rulesync reads both: a strict JSON parser refuses the mark, so a file Rulesync
 * writes whole must be written again without it.
 */
export function fileContentsEquivalent({
  filePath,
  expected,
  existing,
  orderedKeyPaths = [],
}: {
  filePath: string;
  expected: string;
  existing: string | null;
  orderedKeyPaths?: OrderedKeyPaths;
}): boolean {
  if (existing === null) {
    return false;
  }
  // The usual case, and by far the cheapest to tell.
  if (existing === expected) {
    return true;
  }

  const structured = tryFileContentsEquivalent({ filePath, expected, existing, orderedKeyPaths });

  if (structured !== undefined) {
    return structured;
  }

  return addTrailingNewline(expected) === addTrailingNewline(existing);
}

/**
 * Whether an on-disk companion file is equivalent to the generated one.
 *
 * Companion files (everything beside a skill's `SKILL.md`) are written byte for
 * byte, so byte equality is the whole test for a user asset carried through
 * from the source directory: a CRLF fixture or a deliberately newline-less file
 * must compare equal to itself and unequal to a normalized copy, and a copy
 * that has drifted must be repaired rather than tolerated.
 *
 * A `composed` file is different — Rulesync builds it from frontmatter (Codex
 * CLI's `agents/openai.yaml`), so differing bytes fall back to the structured
 * comparison and a formatter re-indenting it is not reported as a change on
 * every generate. Only the structured verdict counts: there is deliberately no
 * text fallback, since trailing-whitespace-insensitive text equality is exactly
 * the normalization companion files no longer get.
 */
export function companionFileContentsEquivalent({
  filePath,
  expected,
  existing,
  composed = false,
}: {
  filePath: string;
  expected: Buffer;
  existing: Buffer | null;
  composed?: boolean;
}): boolean {
  if (existing === null) {
    return false;
  }
  if (existing.equals(expected)) {
    return true;
  }
  if (!composed) {
    return false;
  }

  const expectedText = expected.toString("utf-8");
  const existingText = existing.toString("utf-8");
  // A buffer that does not survive the UTF-8 round-trip is binary; no
  // structured parser applies and the differing bytes are the answer.
  if (
    !Buffer.from(expectedText, "utf-8").equals(expected) ||
    !Buffer.from(existingText, "utf-8").equals(existing)
  ) {
    return false;
  }

  return (
    tryFileContentsEquivalent({
      filePath,
      expected: expectedText,
      existing: existingText,
      orderedKeyPaths: [],
    }) ?? false
  );
}
