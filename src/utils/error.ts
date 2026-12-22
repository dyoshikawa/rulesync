import {
  stripControlCharacters,
  stripControlCharactersKeepingLineFeeds,
} from "./control-characters.js";
import { formatParseErrorSafely } from "./parse-error.js";
import { truncateText } from "./truncate.js";
import { SchemaError } from "./valibot.js";

/**
 * Convert various error types to a readable error message
 * @param error Error instance (SchemaError, Error, or unknown)
 * @returns Human-readable error message
 *
 * @example
 * // SchemaError
 * const result = v.safeParse(schema, data);
 * if (!result.success) {
 *   throw new Error(`Validation failed: ${formatError(result.error)}`);
 * }
 *
 * @example
 * // Standard Error
 * try {
 *   // some operation
 * } catch (error) {
 *   console.error(formatError(error));
 * }
 */
/**
 * How much of a schema error the formatted message spells out.
 *
 * One `safeParse` of a large invalid document produces an issue per offending
 * node, each carrying the path and message, so the full list is bounded by
 * the size of the input rather than by anything rulesync decides — and the
 * formatted message no longer stops at a terminal: it becomes the `message` of
 * a `--json` failure document and of an MCP result. The first few issues are
 * what tells the reader which file to open; the rest is the same information
 * again, at whatever length the input chose.
 */
const MAX_SCHEMA_ISSUES_LENGTH = 2_000;

/**
 * How much of any other error the formatted message spells out.
 *
 * Larger than the schema bound because the text is the error's own sentence rather
 * than a re-listing of one issue per offending node, and because the MCP
 * `generate` failure hands this one a line per unreadable source. Bounded all
 * the same: a parser quotes the offending line verbatim, and a minified file is
 * one line the length of the file.
 */
const MAX_ERROR_MESSAGE_LENGTH = 8_000;

/**
 * Strip and bound an error message that is about to be read by something other
 * than a terminal — a `--json` failure document, an MCP result.
 *
 * The line feed stays: several messages are deliberately written over more than
 * one line, and running them together would cost more than the newline can do
 * here. Everything that reorders the text around it, or that an escape sequence
 * is written with, goes.
 */
function boundErrorMessage(text: string): string {
  return truncateText({
    text: stripControlCharactersKeepingLineFeeds(text),
    maxLength: MAX_ERROR_MESSAGE_LENGTH,
    suffix: "…(truncated)",
  });
}

export function formatError(error: unknown): string {
  if (error instanceof SchemaError) {
    // Stripped as well as bounded: a path or a custom message read out of an
    // untrusted document can carry line breaks, an escape sequence or a
    // bidirectional override.
    return `Invalid input: ${truncateText({
      text: stripControlCharacters(error.message),
      maxLength: MAX_SCHEMA_ISSUES_LENGTH,
      suffix: "…(truncated)",
    })}`;
  }

  // A YAML, TOML or JSON syntax error quotes the lines around the error, and
  // the file may be a tool config holding a credential: report the reason and
  // position only (see `formatParseErrorSafely`).
  const parseErrorText = formatParseErrorSafely(error);
  if (parseErrorText !== undefined) {
    return boundErrorMessage(parseErrorText);
  }

  if (error instanceof Error) {
    return boundErrorMessage(`${error.name}: ${error.message}`);
  }

  return boundErrorMessage(String(error));
}
