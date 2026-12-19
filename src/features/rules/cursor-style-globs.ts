import { quoteForLog } from "../../utils/control-characters.js";
import { displayPath } from "../../utils/file.js";
import { isFlowListItem, parseSingleLineFlowListValue } from "../../utils/frontmatter.js";
import { warnOnceWithFallback } from "../../utils/logger.js";
import { truncateText } from "../../utils/truncate.js";

/**
 * Helpers for the Cursor-style `globs` frontmatter value -- an unquoted,
 * comma-separated scalar -- that Cursor writes and Trae's rule editor writes
 * too, shared by both adapters so the value checked is the value written.
 */

/**
 * `text` on one line: each run of line breaks becomes a space, and the ends
 * are trimmed. NEL, LS and PS count as line breaks with CR and LF: YAML 1.1
 * defines all five as line breaks. Used for the values written unquoted, or
 * as plain scalars, on a Cursor-style frontmatter line.
 */
export function foldLineBreaks(text: string): string {
  return text.replace(/[\r\n\u0085\u2028\u2029]+/g, " ").trim();
}

/**
 * The `globs` value as it is written on its unquoted frontmatter line.
 *
 * Unquoted means the value is interpolated straight into the document, so
 * newlines have to go: a glob carrying one would otherwise close the line and
 * let the rest of the string write further frontmatter keys -- or a second
 * `---`, replacing the rule body an agent is handed. Such a value reaches the
 * writer from a rule fetched or imported from somewhere else (a `.mdc` written
 * with a `globs: |-` block scalar parses to a string with newlines in it, and
 * the parse-time preprocessing only quotes single-line patterns). Folding to
 * spaces mirrors the description, and loses nothing Cursor could have used: its
 * frontmatter parser does not read block scalars either.
 *
 * NEL, LS and PS go with CR and LF (see {@link foldLineBreaks}): Cursor's
 * parser is a simplified one whose treatment of them is not something this
 * side gets to know. Coerced to a string first rather than
 * folded only when it already is one -- the schema types this field as a
 * string, but `validate: false` lets a caller hand over an array, and a value
 * that skips the fold is a value that skips the fix.
 *
 * Shared by the writer and the generate-time warnings (Cursor's and Trae's),
 * so the value checked is always the value written.
 */
export function foldCursorGlobs(globs: unknown): string {
  return foldLineBreaks(String(globs));
}

/** A `globs` value quoted and shortened for a log line. */
export function quoteGlobsForLog(globs: string): string {
  return quoteForLog(truncateText({ text: globs, maxLength: 200, suffix: "..." }));
}

/**
 * Warns that importing rules from `toolName` fails on the `globs` value
 * written to `filePath`, which that tool's importer hands to YAML: `reason`
 * says what YAML makes of it. A failed file stops the whole import for the
 * tool, so the warning says so.
 */
export function warnGlobsFailImport({
  toolName,
  globs,
  filePath,
  reason,
}: {
  toolName: string;
  globs: string;
  filePath: string;
  reason: string;
}): void {
  warnOnceWithFallback(
    undefined,
    `The globs value ${quoteGlobsForLog(globs)} in ${quoteForLog(displayPath({ filePath }))} is written unquoted for ${toolName}, but import reads it as ${reason}, so importing rules from ${toolName} will fail until the pattern is changed.`,
  );
}

/**
 * Warns when a `globs` value written unquoted for Cursor or Trae is a one-line
 * YAML flow list that the importer leaves to YAML. A list of strings (null
 * items, which import drops, aside), such as the lone character class
 * `[a-z]`, is read back as that list (`a-z`) rather than as the glob that was
 * written. A list holding anything else, such as `[12]` or `[!!binary YQ==]`,
 * is not a list of patterns: Trae's importer hands it to YAML and the import
 * fails, while Cursor's (`keepsNonStringListAsText`) reads it as the raw glob
 * text, so it round-trips and is not warned about. The value stays unquoted
 * all the same, since neither tool is known to match a quoted glob. Named
 * after the output file and deduplicated per message, so each affected rule
 * gets one line. Returns whether the value was warned about.
 */
export function warnOnGlobsReadAsYamlList({
  toolName,
  globs,
  filePath,
  keepsNonStringListAsText = false,
}: {
  toolName: string;
  globs: string;
  filePath: string;
  keepsNonStringListAsText?: boolean;
}): boolean {
  const items = parseSingleLineFlowListValue(globs);
  if (items === undefined) {
    return false;
  }
  if (!items.every(isFlowListItem)) {
    if (keepsNonStringListAsText) {
      return false;
    }
    warnGlobsFailImport({
      toolName,
      globs,
      filePath,
      reason: "a YAML list with items that are not patterns",
    });
    return true;
  }
  warnOnceWithFallback(
    undefined,
    `The globs value ${quoteGlobsForLog(globs)} in ${quoteForLog(displayPath({ filePath }))} is written unquoted for ${toolName}, but import reads it back as a YAML list, so a character class such as "[a-z]" comes back as "a-z". Check the imported patterns before regenerating this rule.`,
  );
  return true;
}

/**
 * YAML's null keywords: a `globs` value written unquoted as one of them is
 * left to YAML by both importers (Cursor's and Trae's), so it reads back as
 * no globs at all. Other spellings, such as `nULL`, are strings to YAML.
 */
const YAML_NULL_VALUE_PATTERN = /^(?:null|Null|NULL|~)$/;

/**
 * Warns when a `globs` value written unquoted for Cursor or Trae is a YAML
 * null keyword (a rule whose only glob is `null` or `~`): import reads it
 * back as no globs, the way a hand-written `globs: null` is meant, so the
 * pattern is lost. The value is still written as it is, since neither tool is
 * known to match a quoted glob. Returns whether the value was warned about.
 */
export function warnOnGlobsReadAsNull({
  toolName,
  globs,
  filePath,
}: {
  toolName: string;
  globs: string;
  filePath: string;
}): boolean {
  if (!YAML_NULL_VALUE_PATTERN.test(globs)) {
    return false;
  }
  warnOnceWithFallback(
    undefined,
    `The globs value ${quoteGlobsForLog(globs)} in ${quoteForLog(displayPath({ filePath }))} is written unquoted for ${toolName}, but import reads it as YAML null, so the rule comes back with no globs.`,
  );
  return true;
}
