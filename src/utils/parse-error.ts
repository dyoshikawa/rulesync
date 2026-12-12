import { TomlError } from "smol-toml";

import { stripControlCharacters } from "./control-characters.js";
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
  const parts = safeParseErrorParts(error);
  return parts === undefined ? undefined : `${parts.name}: ${parts.text}`;
}

/**
 * The parser error's name and its safe text (reason and position). Control
 * characters are stripped here, not only by the caller: the CLI top level hands
 * this text to the logger as it is, and every reason kept is meant to be one of
 * the parser's own sentences, but nothing of the input may reach the terminal
 * should a parser version add one that is not.
 */
function safeParseErrorParts(error: unknown): { name: string; text: string } | undefined {
  if (isYamlExceptionLike(error)) {
    return {
      name: "YAMLException",
      text: stripControlCharacters(
        `${safeYamlReason(error.reason)}${formatPosition({
          line: error.mark?.line === undefined ? undefined : error.mark.line + 1,
          column: error.mark?.column === undefined ? undefined : error.mark.column + 1,
        })}`,
      ),
    };
  }
  if (error instanceof TomlError) {
    return {
      name: "TomlError",
      text: stripControlCharacters(
        `${safeTomlReason(tomlReason(error.message))}${formatPosition({
          line: error.line,
          column: error.column,
        })}`,
      ),
    };
  }
  if (error instanceof SyntaxError && isJsonParseMessage(error.message)) {
    return {
      name: "SyntaxError",
      text: stripControlCharacters(formatJsonSyntaxError(error.message)),
    };
  }
  return undefined;
}

/**
 * Rewrites, in place, every YAML, TOML or JSON parser error in `error`, its
 * `cause` chain and the `errors` of an `AggregateError` so that it no longer
 * carries the input it was parsing: the message and the head of the stack
 * become the safe text of `formatParseErrorSafely`, and js-yaml's
 * `mark.buffer` (the whole document) and `mark.snippet` and smol-toml's
 * `codeblock` are removed.
 *
 * A wrapped parser error is the `cause` of the error rulesync throws, and
 * `console.error(error)` or `util.inspect` prints the cause expanded, own
 * properties included. The public API (`generate`, `importFromTool`,
 * `convertFromTool`) calls this before an error leaves it; the CLI does not
 * need to, since it prints only the safe text and never the `cause`.
 *
 * The error's class stays. A redacted YAML or TOML error keeps its `reason`,
 * line and column and is still recognized by `formatParseErrorSafely`; a
 * redacted JSON error is not (its message no longer has a `JSON.parse` shape),
 * but `formatError` reports it with the same text either way. An error that
 * cannot be written to (frozen, or with a read-only property) is left as it
 * is rather than letting the redaction throw in place of the original error.
 */
export function redactParseErrors(error: unknown): void {
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!(current instanceof Error) || seen.has(current)) continue;
    seen.add(current);
    try {
      redactParseError(current);
    } catch {
      // Not writable: skip it, the caller still rethrows its own error.
    }
    queue.push(current.cause);
    const errors: unknown = "errors" in current ? current.errors : undefined;
    if (Array.isArray(errors)) queue.push(...errors);
  }
}

/**
 * A V8 stack frame line: `    at fn (file:1:2)`, `    at file:1:2`,
 * `    at new Promise (<anonymous>)`, `    at JSON.parse (<anonymous>)`.
 */
const STACK_FRAME_PATTERN = /^ {4}at (?:.+ \((?:.+:\d+:\d+|<anonymous>|native)\)|.+:\d+:\d+)$/;

/**
 * The frames of `stack` without its header. The header (`Name: message`) can
 * span several lines, and V8 copies input into it, newlines included, so a
 * line of the input can look like a frame: the header is cut off by its known
 * text, or else everything before the first line shaped like a frame goes.
 */
function stackFrames({ stack, header }: { stack: string; header: string }): string[] {
  if (stack.startsWith(header)) {
    return stack
      .slice(header.length)
      .split("\n")
      .filter((line) => line !== "");
  }
  const lines = stack.split("\n");
  const first = lines.findIndex((line) => STACK_FRAME_PATTERN.test(line));
  return first === -1 ? [] : lines.slice(first);
}

function redactParseError(error: Error): void {
  const parts = safeParseErrorParts(error);
  if (parts === undefined) return;

  const header = `${error.name}: ${error.message}`;
  const frames = stackFrames({ stack: error.stack ?? "", header });

  if (isYamlExceptionLike(error)) {
    if (error.mark) {
      delete (error.mark as { buffer?: unknown }).buffer;
      delete (error.mark as { snippet?: unknown }).snippet;
    }
    // js-yaml's `reason` is kept for `formatParseErrorSafely`, but a reason
    // that quotes a tag or alias of the file is replaced by its safe form.
    error.reason = safeYamlReason(error.reason);
    error.message = parts.text;
  } else if (error instanceof TomlError) {
    error.codeblock = "";
    // Keep the shape `tomlReason` reads; the position is on `line`/`column`.
    error.message = `${TOML_MESSAGE_PREFIX}${safeTomlReason(tomlReason(error.message))}`;
  } else {
    error.message = parts.text;
  }

  error.stack = [`${parts.name}: ${parts.text}`, ...frames].join("\n");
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
  "binary keys are not supported",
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

/**
 * smol-toml's reasons, all fixed sentences. It also forwards the message of a
 * `Temporal` parse failure for a date-like value, which can quote the value;
 * that one, and any reason a later version adds, is reported generically.
 */
const FIXED_TOML_REASONS: ReadonlySet<string> = new Set([
  "control characters are not allowed in comments",
  "control characters are not allowed in strings",
  "document contains an unsafe property",
  "document contains excessively nested structures. aborting.",
  "each key-value declaration must be followed by an end-of-line",
  "expected comma or end of structure",
  "expected end of table array declaration",
  "illegal character in key",
  "illegal character in numeric literal",
  "illegal empty bare key",
  "illegal leading zero",
  "illegal quoted key: multiline strings are not allowed",
  "illegal underscore",
  "incomplete key-value: cannot find end of key",
  "integer value cannot be represented losslessly",
  "invalid date",
  "invalid date-time: date part is malformed",
  "invalid date-time: time part is malformed",
  "invalid escape: only line-ending whitespace may be escaped",
  "invalid non-hex character in unicode escape",
  "invalid unicode escape",
  "invalid value",
  "trying to redefine an already defined table or value",
  "trying to redefine an already defined value",
  "unexpected end of key",
  "unfinished array",
  "unfinished numeric value",
  "unfinished string",
  "unfinished table",
  // cspell:disable-next-line -- smol-toml's own spelling
  "unrecognised escape sequence",
]);

const GENERIC_TOML_REASON = "TOML syntax error";

function safeTomlReason(reason: string): string {
  return FIXED_TOML_REASONS.has(reason) ? reason : GENERIC_TOML_REASON;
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
 * - JavaScriptCore (Bun): `JSON Parse error: <reason>` is checked against the
 *   reasons JSC's `LiteralParser` writes (see `safeJscJsonReason`). JSC gives
 *   no position.
 */
function formatJsonSyntaxError(message: string): string {
  const position = /\(line (\d+) column (\d+)\)/.exec(message);
  const positionText = position
    ? formatPosition({ line: Number(position[1]), column: Number(position[2]) })
    : "";
  return `${boundReason(jsonReason(message))}${positionText}`;
}

function jsonReason(message: string): string {
  if (message === JSON_UNEXPECTED_END) return message;
  if (message.startsWith("Unexpected token")) return "Unexpected token in JSON";
  if (message.startsWith(JSC_JSON_PREFIX)) {
    const reason = safeJscJsonReason(message.slice(JSC_JSON_PREFIX.length));
    if (reason === undefined) return GENERIC_JSON_REASON;
    return reason.includes("JSON") ? reason : `${reason} in JSON`;
  }
  const atPosition = /^(.*?) at position \d+/.exec(message);
  const reason = atPosition?.[1];
  // V8's own reasons quote a single expected character (`Expected ',' or
  // '}'`), which is part of the sentence, not of the input.
  return reason !== undefined && !reason.includes('"') ? reason : GENERIC_JSON_REASON;
}

const GENERIC_JSON_REASON = "Invalid JSON";

/**
 * The fixed reasons of JavaScriptCore's JSON parser (`LiteralParser.cpp`, and
 * `Unable to parse JSON string`, the fallback in `LiteralParser.h` when no
 * more specific reason was recorded). The quoted character in `Expected
 * '}'` or `Unexpected token ','` is a token kind named by the sentence, not a
 * character copied from the input.
 */
const FIXED_JSC_JSON_REASONS: ReadonlySet<string> = new Set([
  "\\u must be followed by 4 hex digits",
  "Attempted to redefine __proto__ property",
  "Could not parse statement",
  "Could not parse value expression",
  "Expected ':' before value in object property definition",
  "Expected ']'",
  "Expected '}'",
  "Exponent symbols should be followed by an optional '+' or '-' and then by at least one number",
  "Invalid digits after decimal point",
  "Invalid number",
  "Property name must be a string literal",
  "Single quotes (') are not allowed in JSON",
  "Unable to parse JSON string",
  "Unexpected EOF",
  "Unexpected comma at the end of array expression",
  "Unexpected content at end of JSON literal",
  "Unexpected identifier",
  "Unexpected token '('",
  "Unexpected token ')'",
  "Unexpected token ','",
  "Unexpected token '.'",
  "Unexpected token ':'",
  "Unexpected token ';'",
  "Unexpected token '='",
  "Unexpected token ']'",
  "Unexpected token 'false'",
  "Unexpected token 'null'",
  "Unexpected token 'true'",
  "Unexpected token '{'",
  "Unexpected token '}'",
  "Unterminated string",
]);

/**
 * JSC's reasons that copy part of the input, each replaced by a fixed
 * sentence. `Invalid escape character q` writes the character unquoted, so
 * no quote check would catch it.
 */
const PARAMETERIZED_JSC_JSON_REASONS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /^Invalid escape character /, reason: "Invalid escape character" },
  { pattern: /^Unrecognized token /, reason: "Unrecognized token" },
  { pattern: /^Unexpected identifier /, reason: "Unexpected identifier" },
  { pattern: / is not a valid unicode escape$/, reason: "Invalid unicode escape" },
];

/**
 * An allowlist, like the YAML one: a reason a later JSC or Bun version adds is
 * reported as `Invalid JSON` until it is reviewed here.
 */
function safeJscJsonReason(reason: string): string | undefined {
  if (FIXED_JSC_JSON_REASONS.has(reason)) return reason;
  return PARAMETERIZED_JSC_JSON_REASONS.find(({ pattern }) => pattern.test(reason))?.reason;
}
