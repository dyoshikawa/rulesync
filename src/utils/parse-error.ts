import { TomlError } from "smol-toml";

import { truncateText } from "./truncate.js";

/**
 * Format a YAML, TOML or JSON syntax error without the code frame the parser
 * put into its message.
 *
 * js-yaml (`YAMLException`) and smol-toml (`TomlError`) append the lines around
 * the error to the message, and V8 quotes a slice of the input in some
 * `JSON.parse` errors (`Unexpected token 'x', "…" is not valid JSON`). A tool
 * config file can hold a literal credential (an `api_key:` under a provider, a
 * token in an MCP server's `env`), and the message ends up on the terminal, in
 * a CI job log, in a `--json` failure document or in an MCP result. Only the
 * parser's reason and the 1-based line and column are kept; the caller already
 * names the file.
 *
 * Returns `undefined` for anything that is not one of these parser errors, so
 * the caller can fall back to its usual formatting.
 */
export function formatParseErrorSafely(error: unknown): string | undefined {
  if (isYamlExceptionLike(error)) {
    return `YAMLException: ${boundReason(error.reason)}${formatPosition({
      line: error.mark?.line === undefined ? undefined : error.mark.line + 1,
      column: error.mark?.column === undefined ? undefined : error.mark.column + 1,
    })}`;
  }
  if (error instanceof TomlError) {
    return `TomlError: ${boundReason(tomlReason(error.message))}${formatPosition({
      line: error.line,
      column: error.column,
    })}`;
  }
  if (error instanceof SyntaxError && isJsonParseMessage(error.message)) {
    return formatJsonSyntaxError(error.message);
  }
  return undefined;
}

/**
 * The longest parser reason kept. The reasons are short fixed sentences; a
 * few quote a tag or alias name, which is bounded so a hostile file cannot
 * make the message as long as itself.
 */
const MAX_REASON_LENGTH = 200;

function boundReason(reason: string): string {
  return truncateText({ text: reason, maxLength: MAX_REASON_LENGTH, suffix: "…" });
}

function formatPosition({
  line,
  column,
}: {
  line: number | undefined;
  column: number | undefined;
}): string {
  if (line === undefined) return "";
  return column === undefined ? ` (line ${line})` : ` (line ${line}, column ${column})`;
}

/**
 * Duck-typed rather than `instanceof YAMLException`: frontmatter is read with
 * js-yaml 4 and everything else with js-yaml 5, and each version has its own
 * `YAMLException` class.
 */
function isYamlExceptionLike(error: unknown): error is Error & {
  reason: string;
  mark?: { line?: number; column?: number } | null;
} {
  if (!(error instanceof Error) || error.name !== "YAMLException") return false;
  if (!("reason" in error) || typeof error.reason !== "string") return false;
  if (!("mark" in error) || error.mark === null || error.mark === undefined) return true;
  const mark: unknown = error.mark;
  return (
    typeof mark === "object" &&
    mark !== null &&
    (!("line" in mark) || typeof mark.line === "number") &&
    (!("column" in mark) || typeof mark.column === "number")
  );
}

const TOML_MESSAGE_PREFIX = "Invalid TOML document: ";

/**
 * smol-toml writes `Invalid TOML document: <reason>\n\n<code frame>`; the
 * reason is the first line without the prefix.
 */
function tomlReason(message: string): string {
  const firstLine = message.split("\n", 1)[0] ?? "";
  return firstLine.startsWith(TOML_MESSAGE_PREFIX)
    ? firstLine.slice(TOML_MESSAGE_PREFIX.length)
    : firstLine;
}

const JSON_UNEXPECTED_END = "Unexpected end of JSON input";

function isJsonParseMessage(message: string): boolean {
  return (
    message === JSON_UNEXPECTED_END ||
    message.endsWith(" is not valid JSON") ||
    / JSON at position \d+/.test(message)
  );
}

/**
 * V8's `JSON.parse` messages come in two shapes: a fixed reason followed by
 * `in JSON at position N (line L column C)`, which is safe to keep, and
 * `Unexpected token 'x', "<slice of the input>" is not valid JSON`, whose
 * slice (and the token) is dropped. A reason that still holds a double quote is dropped too,
 * since a quote is how V8 marks quoted input.
 */
function formatJsonSyntaxError(message: string): string {
  const position = /\(line (\d+) column (\d+)\)/.exec(message);
  const positionText = position
    ? formatPosition({ line: Number(position[1]), column: Number(position[2]) })
    : "";
  let reason: string;
  const atPosition = /^(.*?) at position \d+/.exec(message);
  if (message === JSON_UNEXPECTED_END) {
    reason = message;
  } else if (atPosition?.[1] !== undefined && !atPosition[1].includes('"')) {
    reason = atPosition[1];
  } else if (message.startsWith("Unexpected token ")) {
    // The token itself is a character of the input, so it is left out too.
    reason = "Unexpected token in JSON";
  } else {
    reason = "Invalid JSON";
  }
  return `SyntaxError: ${boundReason(reason)}${positionText}`;
}
