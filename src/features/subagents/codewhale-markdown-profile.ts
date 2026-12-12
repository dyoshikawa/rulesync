import { basename } from "node:path";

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
  const firstLine = content.replace(/^﻿/, "").trimStart().split(/\r?\n/, 1)[0];
  return firstLine?.trimEnd() === "---";
}

/**
 * Reads a Markdown profile the way Codewhale's `parse_frontmatter` does.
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
  const lines = content.replace(/^﻿/, "").trimStart().split(/\r?\n/);
  const close = lines.findIndex((line, index) => index > 0 && line.trimEnd() === "---");
  if (close === -1) {
    throw new Error("missing frontmatter closing delimiter");
  }
  const frontmatter = lines.slice(1, close);
  const body = lines.slice(close + 1).join("\n");

  const metadata = new Map<string, string>();
  const maps: Array<{ indent: number; key: string }> = [];
  let i = 0;
  while (i < frontmatter.length) {
    const raw = frontmatter[i] ?? "";
    const line = raw.trim();
    const colon = line.indexOf(":");
    if (line === "" || line.startsWith("#") || colon === -1) {
      i += 1;
      continue;
    }
    const indent = indentationOf(raw);
    while (maps.length > 0 && (maps.at(-1)?.indent ?? -1) >= indent) {
      maps.pop();
    }
    const ownKey = line.slice(0, colon).trim().toLowerCase();
    const parent = maps.at(-1);
    const key = parent === undefined ? ownKey : `${parent.key}.${ownKey}`;
    const value = line.slice(colon + 1).trim();
    i += 1;

    if ([">", "|", ">-", ">+", "|-", "|+"].includes(value)) {
      // Block scalar: every following line indented deeper than the key.
      const block: string[] = [];
      while (i < frontmatter.length) {
        const next = frontmatter[i] ?? "";
        if (next.trim() !== "" && indentationOf(next) <= indent) {
          break;
        }
        block.push(next);
        i += 1;
      }
      const contentIndent = Math.min(
        ...block.filter((entry) => entry.trim() !== "").map(indentationOf),
      );
      const stripped = block.map((entry) =>
        entry.trim() === "" ? "" : entry.slice(contentIndent),
      );
      if (!value.endsWith("+")) {
        while (stripped.at(-1) === "") {
          stripped.pop();
        }
      }
      metadata.set(
        key,
        value.startsWith(">")
          ? stripped.reduce(
              (folded, entry) =>
                entry === ""
                  ? `${folded}\n`
                  : folded === "" || folded.endsWith("\n")
                    ? `${folded}${entry}`
                    : `${folded} ${entry}`,
              "",
            )
          : stripped.join("\n"),
      );
    } else if (value === "" && isBlockSequenceItem(frontmatter[i] ?? "")) {
      // `tools:` followed by `- Read` lines reads like `tools: Read, Grep`.
      const items: string[] = [];
      while (i < frontmatter.length && isBlockSequenceItem(frontmatter[i] ?? "")) {
        const item = unquote((frontmatter[i] ?? "").trim().slice(1).trim());
        if (item !== "") {
          items.push(item);
        }
        i += 1;
      }
      metadata.set(key, items.join(", "));
    } else if (value === "") {
      metadata.set(key, "");
      maps.push({ indent, key });
    } else if (value.startsWith("[")) {
      // A flow sequence also becomes one comma-separated value.
      const items = value
        .replace(/^\[|\]$/g, "")
        .split(",")
        .map((item) => unquote(item.trim()))
        .filter((item) => item !== "");
      metadata.set(key, items.join(", "));
    } else {
      let text = unquote(value);
      // A plain scalar continues on deeper-indented lines.
      if (!/^["'[{]/.test(value)) {
        while (i < frontmatter.length) {
          const next = frontmatter[i] ?? "";
          if (next.trim() === "" || indentationOf(next) <= indent) {
            break;
          }
          if (!next.trimStart().startsWith("#")) {
            text = `${text} ${next.trim()}`;
          }
          i += 1;
        }
      }
      metadata.set(key, text);
    }
  }

  return { metadata, body };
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
