import { TomlError } from "smol-toml";

import { truncateText } from "./truncate.js";

/**
 * Format a YAML, TOML or JSON syntax error without the code frame the parser
 * put into its message.
 *
 * js-yaml (`YAMLException`) and smol-toml (`TomlError`) append the lines around
 * the error to the message, some js-yaml reasons quote a tag or alias name
 * written in the file, and both V8 and JavaScriptCore (the engine of the
 * Bun-compiled release binaries) quote part of the input in some `JSON.parse`
 * errors (`Unexpected token 'x', "…" is not valid JSON`,
 * `JSON Parse error: Unexpected identifier "…"`). A tool
 * config file can hold a literal credential (an `api_key:` under a provider, a
 * token in an MCP server's `env`), and the message ends up on the terminal, in
 * a CI job log, in a `--json` failure document or in an MCP result. Only the
 * parser's reason — only when it is one of the parser's fixed sentences — and
 * the 1-based line and column are kept; the caller already names the file.
 *
 * Returns `undefined` for anything that is not one of these parser errors, so
 * the caller can fall back to its usual formatting.
 */
export function formatParseErrorSafely(error: unknown): string | undefined {
  if (isYamlExceptionLike(error)) {
    return `YAMLException: ${safeYamlReason(error.reason)}${formatPosition({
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
 * The longest parser reason kept. Every reason kept is one of the parser's
 * own sentences, but the bound holds should a future parser version add one
 * that quotes its input.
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

/**
 * js-yaml's reasons that are fixed sentences (js-yaml 5, and js-yaml 4 used for
 * frontmatter), kept as they are.
 */
const FIXED_YAML_REASONS: ReadonlySet<string> = new Set([
  "TAG directive accepts exactly two arguments",
  "YAML directive accepts exactly one argument",
  "a line break is expected",
  "a whitespace character is expected after the key-value separator within a block mapping",
  "abnormal merge sequence size",
  "alias node should not have any properties",
  "bad explicit indentation width of a block scalar; it cannot be less than one",
  "bad indentation of a mapping entry",
  "bad indentation of a sequence entry",
  "can not read a block mapping entry; a multiline key may not be an implicit key",
  "can not read a document",
  "can not read an implicit mapping pair; a colon is missed",
  "cannot merge mappings; the provided source object is unacceptable",
  "cannot resolve a pairs item",
  "cannot resolve a set item",
  "cannot resolve an ordered map item",
  "deficient indentation",
  "directive name must not be less than one character in length",
  "directives end mark is expected",
  "duplicate key in ordered map",
  "duplicated mapping key",
  "duplication of %YAML directive",
  "duplication of a tag property",
  "duplication of an anchor property",
  "end of the stream or a document separator is expected",
  "expected ':' after a mapping key",
  "expected a document, but the input is empty",
  "expected a single document in the stream, but found more",
  "expected hexadecimal character",
  "expected the node content, but found ','",
  "expected valid JSON character",
  "ill-formed argument of the YAML directive",
  "ill-formed tag handle (first argument) of the TAG directive",
  "ill-formed tag prefix (second argument) of the TAG directive",
  "incomplete explicit mapping pair; a key node is missed; or followed by a non-tabulated empty line",
  "incomplete mapping pair in event stream",
  "missed comma between flow collection entries",
  "missing indentation for block scalar",
  "name of an alias node must contain at least one character",
  "name of an anchor node must contain at least one character",
  "named tag handle cannot contain such characters",
  "nested arrays are not supported inside keys",
  "non-ASCII line breaks are interpreted as content",
  "null byte is not allowed in input",
  "object-based map does not support complex keys",
  "repeat of a chomping mode identifier",
  "repeat of an indentation width identifier",
  "tab characters must not be used in indentation",
  "tag suffix cannot contain exclamation marks",
  "tag suffix cannot contain flow indicator characters",
  "the stream contains non-printable characters",
  "unacceptable YAML version of the document",
  "unexpected end of the document within a double quoted scalar",
  "unexpected end of the document within a single quoted scalar",
  "unexpected end of the stream within a double quoted scalar",
  "unexpected end of the stream within a flow collection",
  "unexpected end of the stream within a single quoted scalar",
  "unexpected end of the stream within a verbatim tag",
  "unknown escape sequence",
  "unsupported YAML version of the document",
]);

/**
 * js-yaml's reasons that quote something written in the file (a tag, an alias
 * or anchor name, a directive) or a limit, each replaced by a fixed sentence.
 * `password: !Secret` would otherwise print `unknown tag !<!Secret>`.
 */
const PARAMETERIZED_YAML_REASONS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /^unknown (?:scalar |sequence |mapping )?tag /, reason: "unknown tag" },
  { pattern: /^unidentified alias /, reason: "unidentified alias" },
  { pattern: /^recursive alias /, reason: "unsupported recursive alias" },
  {
    pattern: /^cannot resolve a node with /,
    reason: "cannot resolve a node with its explicit tag",
  },
  { pattern: /^unacceptable node kind for /, reason: "unacceptable node kind for its tag" },
  {
    pattern: /^tag name cannot contain such characters/,
    reason: "tag name cannot contain such characters",
  },
  { pattern: /^tag name is malformed/, reason: "tag name is malformed" },
  { pattern: /^tag prefix is malformed/, reason: "tag prefix is malformed" },
  { pattern: /^undeclared tag handle /, reason: "undeclared tag handle" },
  {
    pattern: /^there is a previously declared suffix for /,
    reason: "there is a previously declared suffix for a tag handle",
  },
  { pattern: /^unknown document directive /, reason: "unknown document directive" },
  { pattern: /^nesting exceeded maxDepth /, reason: "nesting exceeded maxDepth" },
  { pattern: /^aliases exceeded maxAliases /, reason: "aliases exceeded maxAliases" },
  {
    pattern: /^merge keys exceeded maxTotalMergeKeys /,
    reason: "merge keys exceeded maxTotalMergeKeys",
  },
];

const GENERIC_YAML_REASON = "YAML syntax error";

/**
 * An allowlist rather than a denylist: a reason js-yaml adds in a later
 * version is reported generically until it is reviewed here, instead of being
 * printed with whatever it quotes.
 */
function safeYamlReason(reason: string): string {
  if (FIXED_YAML_REASONS.has(reason)) return reason;
  return (
    PARAMETERIZED_YAML_REASONS.find(({ pattern }) => pattern.test(reason))?.reason ??
    GENERIC_YAML_REASON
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
const JSC_JSON_PREFIX = "JSON Parse error: ";

function isJsonParseMessage(message: string): boolean {
  return (
    message === JSON_UNEXPECTED_END ||
    message.startsWith(JSC_JSON_PREFIX) ||
    message.endsWith(" is not valid JSON") ||
    / JSON at position \d+/.test(message)
  );
}

/**
 * Keep a `JSON.parse` reason only in a shape known to quote nothing of the
 * input; anything else is reported as `Invalid JSON`.
 *
 * - V8 (Node): a fixed reason followed by `in JSON at position N (line L
 *   column C)` is kept with its position. `Unexpected token 'x', "<slice>" is
 *   not valid JSON` (and the older `Unexpected token x in JSON at position N`)
 *   drops the slice and the token, which is a character of the input too.
 * - JavaScriptCore (Bun): `JSON Parse error: <reason>` keeps the reason unless
 *   it quotes something (`Unexpected identifier "ghp_…"`). JSC gives no
 *   position.
 *
 * A double or single quote in a reason is how both engines mark quoted input,
 * so a reason holding one is never kept.
 */
function formatJsonSyntaxError(message: string): string {
  const position = /\(line (\d+) column (\d+)\)/.exec(message);
  const positionText = position
    ? formatPosition({ line: Number(position[1]), column: Number(position[2]) })
    : "";
  return `SyntaxError: ${boundReason(jsonReason(message))}${positionText}`;
}

function jsonReason(message: string): string {
  if (message === JSON_UNEXPECTED_END) return message;
  if (message.startsWith("Unexpected token")) return "Unexpected token in JSON";
  if (message.startsWith(JSC_JSON_PREFIX)) {
    const reason = message.slice(JSC_JSON_PREFIX.length);
    return isUnquoted(reason) ? `${reason} in JSON` : "Invalid JSON";
  }
  const atPosition = /^(.*?) at position \d+/.exec(message);
  const reason = atPosition?.[1];
  // V8's own reasons quote a single expected character (`Expected ',' or
  // '}'`), which is part of the sentence, not of the input.
  return reason !== undefined && !reason.includes('"') ? reason : "Invalid JSON";
}

function isUnquoted(reason: string): boolean {
  return reason !== "" && !/["'`]/.test(reason);
}
