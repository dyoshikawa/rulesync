import { basename } from "node:path";

import { loadYaml } from "../../utils/yaml.js";

/**
 * Helpers for the Markdown agent profiles (`.codewhale/agents/<id>.md`) that
 * Codewhale v0.10.5+ reads next to TOML profiles.
 *
 * Codewhale does not read their frontmatter as YAML: its shared reader
 * (`parse_frontmatter` in `crates/skill-install/src/frontmatter.rs`) walks the
 * block line by line, lowercases every key and keeps every value as a string.
 * `description: Use when: reviewing` and `name: 123` are therefore valid
 * profiles, while a YAML parser would reject the first and read the second as
 * a number. The reader below follows the same rules so that rulesync accepts
 * every profile Codewhale accepts and sees the same values.
 *
 * @see https://github.com/codewhale-hq/Codewhale/blob/v0.10.5/crates/skill-install/src/frontmatter.rs
 * @see https://github.com/codewhale-hq/Codewhale/blob/v0.10.5/crates/engine/src/fleet/profile.rs
 */

/**
 * Frontmatter keys Codewhale honors in a workspace or personal Markdown
 * profile (`parse_markdown_agent`); any other key makes it refuse the profile.
 */
export const CODEWHALE_MARKDOWN_PROFILE_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "tools",
  "model",
  "color",
  "provider",
  "reasoning_effort",
]);

export type CodewhaleMarkdownProfile = {
  /** Lowercased keys (nested ones as `parent.child`) mapped to string values. */
  metadata: ReadonlyMap<string, string>;
  body: string;
  /**
   * Values Codewhale cannot read, which make it refuse the profile (an
   * unclosed flow sequence, a sequence item that is not a string).
   */
  problems: readonly string[];
};

const indentationOf = (line: string): number => line.length - line.trimStart().length;

const isBlockSequenceItem = (line: string): boolean => {
  const trimmed = line.trim();
  return trimmed === "-" || trimmed.startsWith("- ");
};

const unquote = (value: string): string =>
  value.length >= 2 &&
  ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ? value.slice(1, -1)
    : value;

/**
 * Codewhale skips a `.md` file in an agents directory that does not open with
 * a `---` frontmatter fence (`is_plain_markdown`), so such a file is a note,
 * not a profile.
 */
export function isMarkdownProfileContent(content: string): boolean {
  const firstLine = content
    .replace(/^\uFEFF/, "")
    .trimStart()
    .split(/\r?\n/, 1)[0];
  return firstLine?.trimEnd() === "---";
}

/** A value read from the frontmatter lines, and the index of the next line to read. */
type ReadValue = { value: string; next: number };

const BLOCK_SCALAR_INDICATORS: ReadonlySet<string> = new Set([">", "|", ">-", ">+", "|-", "|+"]);

/** Folds block-scalar lines: lines join with spaces, empty lines become breaks. */
function foldLines(lines: readonly string[]): string {
  let folded = "";
  for (const line of lines) {
    if (line === "") {
      folded += "\n";
    } else {
      folded += folded === "" || folded.endsWith("\n") ? line : ` ${line}`;
    }
  }
  return folded;
}

/** A `|` / `>` block scalar: every following line indented deeper than the key. */
function readBlockScalar({
  lines,
  start,
  indent,
  indicator,
}: {
  lines: readonly string[];
  start: number;
  indent: number;
  indicator: string;
}): ReadValue {
  let next = start;
  const block: string[] = [];
  while (next < lines.length) {
    const line = lines[next] ?? "";
    if (line.trim() !== "" && indentationOf(line) <= indent) {
      break;
    }
    block.push(line);
    next += 1;
  }
  // The content indent is the first non-empty line's; only that much is
  // stripped from each line, so deeper relative indentation survives.
  const firstContent = block.find((line) => line.trim() !== "");
  const contentIndent = firstContent === undefined ? indent : indentationOf(firstContent);
  const stripped = block.map((line) =>
    line.trim() === "" ? "" : line.slice(Math.min(indentationOf(line), contentIndent)),
  );
  if (!indicator.endsWith("+")) {
    while (stripped.at(-1) === "") {
      stripped.pop();
    }
  }
  return {
    value: indicator.startsWith(">") ? foldLines(stripped) : stripped.join("\n"),
    next,
  };
}

/** `tools:` followed by `- Read` lines reads like `tools: Read, Grep`. */
function readBlockSequence({
  lines,
  start,
}: {
  lines: readonly string[];
  start: number;
}): ReadValue {
  let next = start;
  const items: string[] = [];
  while (next < lines.length && isBlockSequenceItem(lines[next] ?? "")) {
    const item = unquote((lines[next] ?? "").trim().slice(1).trim());
    if (item !== "") {
      items.push(item);
    }
    next += 1;
  }
  return { value: items.join(", "), next };
}

/** A YAML scalar that does not load as a string (a number, boolean or null). */
const NON_STRING_SCALAR =
  /^(?:[-+]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|0x[\da-fA-F]+|0o[0-7]+|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN)|true|True|TRUE|false|False|FALSE|null|Null|NULL|~)$/;

/**
 * The index just past the quoted scalar that opens at `inner[start]` (`"` or
 * `'`), or `inner.length` when it is never closed: a double-quoted scalar
 * escapes with a backslash, a single-quoted one doubles its quote (`''`).
 */
function quotedScalarEnd(inner: string, start: number): number {
  const quote = inner[start];
  let index = start + 1;
  while (index < inner.length) {
    const char = inner[index];
    if (quote === '"' && char === "\\") {
      index += 2;
    } else if (char === quote && quote === "'" && inner[index + 1] === "'") {
      index += 2;
    } else if (char === quote) {
      return index + 1;
    } else {
      index += 1;
    }
  }
  return inner.length;
}

/**
 * Splits the text after a flow sequence's `[` into its raw items, at commas
 * outside quotes and nested brackets, and reports whether a `]` closes it
 * with nothing after it but a ` # comment`. A quote opens a quoted item only
 * at the start of an item, as in YAML (`it's` is a plain scalar).
 */
function splitFlowSequence(inner: string): { rawItems: string[]; closed: boolean } {
  const rawItems: string[] = [];
  let current = "";
  let depth = 0;
  let index = 0;
  while (index < inner.length) {
    const char = inner[index] ?? "";
    if ((char === '"' || char === "'") && current.trim() === "") {
      const end = quotedScalarEnd(inner, index);
      current += inner.slice(index, end);
      index = end;
      continue;
    }
    index += 1;
    if (char === "]" && depth === 0) {
      rawItems.push(current.trim());
      const rest = inner.slice(index);
      return { rawItems, closed: rest.trim() === "" || /^\s+#/.test(rest) };
    }
    if (char === "," && depth === 0) {
      rawItems.push(current.trim());
      current = "";
      continue;
    }
    if (char === "[" || char === "{") {
      depth += 1;
    } else if (char === "]" || char === "}") {
      depth = Math.max(0, depth - 1);
    }
    current += char;
  }
  rawItems.push(current.trim());
  return { rawItems, closed: false };
}

/**
 * A quoted flow item as YAML loads it (`''` and backslash escapes resolved),
 * or `undefined` when it is not a well-formed quoted scalar.
 */
function loadQuotedFlowItem(item: string): string | undefined {
  try {
    const loaded = loadYaml(item);
    return typeof loaded === "string" ? loaded : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A flow sequence (`[a, "b"]`) also becomes one comma-separated value.
 * Codewhale loads it as YAML (`parse_frontmatter` hands it to `yaml_rust2`),
 * so a quoted item keeps its commas, a trailing ` # comment` is ignored, and
 * an unclosed sequence or an item that is not a string is an error that makes
 * it refuse the profile; such a problem is reported alongside the value.
 */
function readFlowSequence({ key, value }: { key: string; value: string }): {
  value: string;
  problem?: string;
} {
  const { rawItems, closed } = splitFlowSequence(value.slice(1));
  const items = rawItems.filter((item) => item !== "");
  let notString = false;
  const values = items.map((item) => {
    if (item.startsWith('"') || item.startsWith("'")) {
      const loaded = loadQuotedFlowItem(item);
      if (loaded === undefined) {
        notString = true;
        return unquote(item);
      }
      return loaded;
    }
    if (NON_STRING_SCALAR.test(item) || /^[[{]/.test(item)) {
      notString = true;
    }
    return item;
  });
  const joined = values.join(", ");
  if (!closed) {
    return { value: joined, problem: `frontmatter \`${key}\` is not a closed flow sequence` };
  }
  if (notString) {
    return { value: joined, problem: `frontmatter \`${key}\` sequence items must be strings` };
  }
  return { value: joined };
}

/** A scalar; an unquoted one continues on deeper-indented lines. */
function readScalar({
  lines,
  start,
  indent,
  value,
}: {
  lines: readonly string[];
  start: number;
  indent: number;
  value: string;
}): ReadValue {
  let next = start;
  let text = unquote(value);
  if (/^["'[{]/.test(value)) {
    return { value: text, next };
  }
  while (next < lines.length) {
    const line = lines[next] ?? "";
    if (line.trim() === "" || indentationOf(line) <= indent) {
      break;
    }
    if (!line.trimStart().startsWith("#")) {
      text = `${text} ${line.trim()}`;
    }
    next += 1;
  }
  return { value: text, next };
}

/**
 * Reads the frontmatter lines into lowercased keys (nested ones as
 * `parent.child`) mapped to string values.
 */
function readFrontmatterLines(lines: readonly string[]): {
  metadata: Map<string, string>;
  problems: string[];
} {
  const metadata = new Map<string, string>();
  const problems: string[] = [];
  const maps: Array<{ indent: number; key: string }> = [];
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i] ?? "";
    const line = raw.trim();
    const colon = line.indexOf(":");
    i += 1;
    if (line === "" || line.startsWith("#") || colon === -1) {
      continue;
    }
    const indent = indentationOf(raw);
    while ((maps.at(-1)?.indent ?? -1) >= indent) {
      maps.pop();
    }
    const ownKey = line.slice(0, colon).trim().toLowerCase();
    const parent = maps.at(-1);
    const key = parent === undefined ? ownKey : `${parent.key}.${ownKey}`;
    const value = line.slice(colon + 1).trim();

    let read: ReadValue;
    if (BLOCK_SCALAR_INDICATORS.has(value)) {
      read = readBlockScalar({ lines, start: i, indent, indicator: value });
    } else if (value === "" && isBlockSequenceItem(lines[i] ?? "")) {
      read = readBlockSequence({ lines, start: i });
    } else if (value === "") {
      read = { value: "", next: i };
      maps.push({ indent, key });
    } else if (value.startsWith("[")) {
      const flow = readFlowSequence({ key, value });
      if (flow.problem !== undefined) {
        problems.push(flow.problem);
      }
      read = { value: flow.value, next: i };
    } else {
      read = readScalar({ lines, start: i, indent, value });
    }
    metadata.set(key, read.value);
    i = read.next;
  }
  return { metadata, problems };
}

/**
 * Frontmatter keys of a Claude Code agent, which end an unindented
 * description (`CLAUDE_AGENT_KEYS` in `fleet/profile.rs`).
 */
const CLAUDE_AGENT_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "tools",
  "disallowedtools",
  "model",
  "permissionmode",
  "skills",
  "hooks",
  "color",
  "mcpservers",
  "maxturns",
  "memory",
  "background",
  "isolation",
  "effort",
  "initialprompt",
]);

/**
 * Whether a frontmatter line starts a new key after an unindented description
 * (`is_claude_agent_key_line`): an unindented known Claude key, or an
 * identifier key with a value.
 */
function isClaudeAgentKeyLine(line: string): boolean {
  if (/^[ \t]/.test(line)) {
    return false;
  }
  const colon = line.indexOf(":");
  if (colon === -1) {
    return false;
  }
  const key = line.slice(0, colon);
  if (CLAUDE_AGENT_KEYS.has(key.trim().toLowerCase())) {
    return true;
  }
  return /^[A-Za-z][A-Za-z0-9_-]*$/.test(key) && line.slice(colon + 1).trim() !== "";
}

/**
 * Port of Codewhale's `lenient_claude_description` (v0.10.5,
 * `crates/engine/src/fleet/profile.rs`), which runs before the frontmatter is
 * read. Claude Code agents often continue `description:` on unindented lines
 * (`<example>Context: ...</example>` and the like), which a line reader would
 * cut off or read as keys, so those lines, up to the next key line, are
 * rewritten into a `|-` block scalar. Comment lines among them are dropped.
 *
 * @see https://github.com/codewhale-hq/Codewhale/blob/v0.10.5/crates/engine/src/fleet/profile.rs
 */
function lenientDescription(lines: readonly string[]): readonly string[] {
  const description = lines.findIndex(
    (line) =>
      !/^[ \t]/.test(line) &&
      line.includes(":") &&
      line.slice(0, line.indexOf(":")).trim().toLowerCase() === "description",
  );
  if (description === -1) {
    return lines;
  }
  const descriptionLine = lines[description] ?? "";
  const value = descriptionLine.slice(descriptionLine.indexOf(":") + 1).trim();
  if (value.startsWith("|") || value.startsWith(">")) {
    return lines;
  }
  const keyLine = lines.findIndex(
    (line, index) => index > description && isClaudeAgentKeyLine(line),
  );
  const end = keyLine === -1 ? lines.length : keyLine;
  const continuation = lines.slice(description + 1, end);
  if (
    !continuation.some(
      (line) => line.trim() !== "" && !/^[ \t]/.test(line) && !line.trimStart().startsWith("#"),
    )
  ) {
    return lines;
  }
  const unquoted = unquote(value);
  return [
    ...lines.slice(0, description),
    "description: |-",
    ...(unquoted === "" ? [] : [`  ${unquoted}`]),
    ...continuation
      .filter((line) => !line.trimStart().startsWith("#"))
      .map((line) => (line.trim() === "" ? "" : `  ${line.trimEnd()}`)),
    ...lines.slice(end),
  ];
}

/** The index of the line closing the frontmatter that `lines[0]` opens, or -1. */
const closingFenceIndex = (lines: readonly string[]): number =>
  lines.findIndex((line, index) => index > 0 && line.trimEnd() === "---");

const profileLines = (content: string): string[] =>
  content
    .replace(/^\uFEFF/, "")
    .trimStart()
    .split(/\r?\n/);

/**
 * Whether a Markdown profile that opens a frontmatter block (see
 * {@link isMarkdownProfileContent}) also closes it. Codewhale's
 * `parse_frontmatter` fails on one that does not ("missing frontmatter
 * closing delimiter").
 */
export function hasClosedMarkdownProfileFrontmatter(content: string): boolean {
  return closingFenceIndex(profileLines(content)) !== -1;
}

/**
 * Reads a Markdown profile the way Codewhale's `parse_markdown_agent` does:
 * the `lenient_claude_description` pre-pass, then `parse_frontmatter`.
 * Returns `undefined` for plain Markdown without a frontmatter fence, and
 * throws when the closing fence is missing (Codewhale reports that file as a
 * load error).
 */
export function parseCodewhaleMarkdownProfile(
  content: string,
): CodewhaleMarkdownProfile | undefined {
  if (!isMarkdownProfileContent(content)) {
    return undefined;
  }
  const lines = profileLines(content);
  const close = closingFenceIndex(lines);
  if (close === -1) {
    throw new Error("missing frontmatter closing delimiter");
  }
  const { metadata, problems } = readFrontmatterLines(lenientDescription(lines.slice(1, close)));
  return { metadata, body: lines.slice(close + 1).join("\n"), problems };
}

/** Frontmatter keys of a profile that Codewhale refuses (it then skips the profile). */
export function unsupportedMarkdownProfileKeys(profile: CodewhaleMarkdownProfile): string[] {
  return [...profile.metadata.keys()]
    .filter((key) => !CODEWHALE_MARKDOWN_PROFILE_KEYS.has(key))
    .toSorted();
}

/**
 * Whether a value is a profile id Codewhale accepts (`validate_agent_profile_token`:
 * ASCII letters, digits, `-`, `_` and `.`, no surrounding whitespace). `.` and
 * `..` are refused as well, since the id becomes a file name.
 */
export function isCodewhaleProfileToken(value: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(value) && value !== "." && value !== "..";
}

/** The file stem of a Markdown profile, its id when `name` is absent. */
export function markdownProfileStem(relativeFilePath: string): string {
  return basename(relativeFilePath).replace(/\.md$/, "");
}

/** The non-empty `name` of a Markdown profile, trimmed. */
export function markdownProfileName(profile: CodewhaleMarkdownProfile): string | undefined {
  const name = profile.metadata.get("name")?.trim();
  return name === undefined || name === "" ? undefined : name;
}

/**
 * The profile id Codewhale gives a Markdown file (`markdown_agent_id`): its
 * `name`, else the file stem. A file whose frontmatter cannot be read falls
 * back to the stem.
 */
export function markdownProfileId({
  relativeFilePath,
  content,
}: {
  relativeFilePath: string;
  content: string;
}): string {
  try {
    const profile = parseCodewhaleMarkdownProfile(content);
    const name = profile === undefined ? undefined : markdownProfileName(profile);
    return name ?? markdownProfileStem(relativeFilePath);
  } catch {
    return markdownProfileStem(relativeFilePath);
  }
}

/**
 * Claude Code tools that only read. A Markdown profile whose `tools` list stays
 * inside this set runs on Codewhale's read-only `explore` role
 * (`CLAUDE_READ_ONLY_TOOLS` in `fleet/profile.rs`).
 */
const CLAUDE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "glob",
  "ls",
  "webfetch",
  "websearch",
  "notebookread",
  "todowrite",
  "todoread",
]);

/** Claude Code tools that change files; any of them maps to the `implement` role. */
const CLAUDE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "multiedit",
  "notebookedit",
]);

/**
 * The role Codewhale derives from a Markdown profile's `tools` allowlist
 * (`claude_tools_role` in `fleet/profile.rs`): any write tool means
 * `implement`, only read tools `explore`, anything else `test`. An absent or
 * empty list means Codewhale's default `general`, so `undefined` is returned
 * and no role is written.
 */
export function markdownToolsRole(tools: string | undefined): string | undefined {
  const names = (tools ?? "")
    .split(/[,\s]/)
    .map((tool) =>
      tool
        .trim()
        .replace(/^[[\]"']+|[[\]"']+$/g, "")
        .toLowerCase(),
    )
    .filter((tool) => tool.length > 0);
  if (names.length === 0) {
    return undefined;
  }
  if (names.some((tool) => CLAUDE_WRITE_TOOLS.has(tool))) {
    return "implement";
  }
  if (names.every((tool) => CLAUDE_READ_ONLY_TOOLS.has(tool))) {
    return "explore";
  }
  return "test";
}
