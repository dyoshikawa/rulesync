import { basename, join } from "node:path";

import * as smolToml from "smol-toml";
import { z } from "zod/mini";

import { CODEWHALE_AGENTS_DIR_PATH } from "../../constants/codewhale-paths.js";
import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { formatError } from "../../utils/error.js";
import {
  directoryExists,
  listFileNames,
  readFileContent,
  readFileContentOrNull,
} from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import type { Logger } from "../../utils/logger.js";
import { RulesyncSubagent, RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";
import {
  ToolSubagent,
  ToolSubagentForDeletionParams,
  ToolSubagentFromFileParams,
  ToolSubagentFromRulesyncSubagentParams,
  ToolSubagentSettablePaths,
} from "./tool-subagent.js";

/**
 * Keys of the rulesync `codewhale` section copied into the profile. Codewhale
 * parses agent profiles with `deny_unknown_fields`, so an unknown key would
 * make the whole profile fail to load; anything else in the section is dropped
 * with a warning. The `[tools]` and `[permissions]` tables are handled
 * separately (see `CODEWHALE_NARROWING_TABLES`).
 */
const CODEWHALE_SECTION_KEYS = [
  "role_hint",
  "base_role",
  "loadout",
  "model",
  "provider",
  "reasoning_effort",
] as const;

/**
 * Alternative spellings Codewhale accepts for a section key (serde aliases on
 * `AgentProfileToml`). They are read on import and normalized to the
 * canonical key on generate; a profile may carry only one spelling of each, so
 * the canonical key is checked first.
 */
const CODEWHALE_SECTION_KEY_ALIASES: Partial<
  Record<(typeof CODEWHALE_SECTION_KEYS)[number], readonly string[]>
> = {
  model: ["model_hint", "model_id"],
  reasoning_effort: ["thinking", "reasoning"],
};

const CODEWHALE_SECTION_ALIAS_TO_KEY: ReadonlyMap<string, string> = new Map(
  Object.entries(CODEWHALE_SECTION_KEY_ALIASES).flatMap(([key, aliases]) =>
    (aliases ?? []).map((alias) => [alias, key] as const),
  ),
);

/**
 * The `[tools]` and `[permissions]` tables of an agent profile, with the only
 * values Codewhale accepts in each key. Codewhale rejects a profile that tries
 * to widen access through them (`reject_permission_expansion` in
 * `fleet/profile.rs`), and both tables deny unknown fields, so any other key
 * or value is dropped with a warning.
 */
const CODEWHALE_NARROWING_TABLES: Readonly<
  Record<string, Readonly<Record<string, (value: unknown) => boolean>>>
> = {
  tools: {
    posture: (value) =>
      typeof value === "string" && ["read-only", "readonly", "read_only"].includes(value),
  },
  permissions: {
    allow_shell: (value) => value === false,
    trust: (value) => value === false,
    approval_required: (value) => value === true,
  },
};

/**
 * Keeps the narrowing-only entries of a `[tools]` / `[permissions]` table and
 * reports every other entry by its dotted path. A non-table value is dropped
 * as a whole.
 */
function filterNarrowingTable(
  tableName: string,
  value: unknown,
): { kept: Record<string, unknown> | undefined; dropped: string[] } {
  const allowed = CODEWHALE_NARROWING_TABLES[tableName] ?? {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { kept: undefined, dropped: [tableName] };
  }
  const kept: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [key, entry] of Object.entries(value)) {
    const normalized = typeof entry === "string" ? entry.trim() : entry;
    if (Object.hasOwn(allowed, key) && allowed[key]?.(normalized)) {
      kept[key] = normalized;
    } else {
      dropped.push(`${tableName}.${key}`);
    }
  }
  return { kept: Object.keys(kept).length > 0 ? kept : undefined, dropped };
}

const CodewhaleSubagentTomlSchema = z.looseObject({
  id: z.optional(z.string()),
  name: z.optional(z.string()),
  display_name: z.optional(z.string()),
  description: z.optional(z.string()),
  persona: z.optional(z.string()),
  instructions: z.optional(z.looseObject({ text: z.optional(z.string()) })),
});

type CodewhaleSubagentToml = z.infer<typeof CodewhaleSubagentTomlSchema>;

/**
 * Frontmatter of a Markdown agent profile (`.codewhale/agents/<id>.md`), which
 * Codewhale v0.10.5+ reads next to TOML profiles: `name` (the profile id,
 * falling back to the file stem), `description`, a Claude Code-style `tools`
 * allowlist, `model`, `color`, and, outside the imported Claude Code
 * directory, `provider` and `reasoning_effort`.
 */
const CodewhaleMarkdownSubagentFrontmatterSchema = z.looseObject({
  name: z.optional(z.string()),
  description: z.optional(z.string()),
  tools: z.optional(z.union([z.string(), z.array(z.string())])),
  model: z.optional(z.string()),
  provider: z.optional(z.string()),
  reasoning_effort: z.optional(z.string()),
});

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
 * (`claude_tools_role` in `fleet/profile.rs`): no list means `general`, any
 * write tool `implement`, only read tools `explore`, anything else `test`.
 */
function markdownToolsRole(tools: string | string[] | undefined): string {
  const names = (Array.isArray(tools) ? tools.join(",") : (tools ?? ""))
    .split(/[,\s]/)
    .map((tool) =>
      tool
        .trim()
        .replace(/^[[\]"']+|[[\]"']+$/g, "")
        .toLowerCase(),
    )
    .filter((tool) => tool.length > 0);
  if (names.length === 0) {
    return "general";
  }
  if (names.some((tool) => CLAUDE_WRITE_TOOLS.has(tool))) {
    return "implement";
  }
  if (names.every((tool) => CLAUDE_READ_ONLY_TOOLS.has(tool))) {
    return "explore";
  }
  return "test";
}

/**
 * Codewhale skips a `.md` file in an agents directory that does not open with
 * a `---` frontmatter fence (`is_plain_markdown` in `fleet/profile.rs`), so
 * such a file is a note, not a profile.
 */
function isMarkdownProfileContent(content: string): boolean {
  const firstLine = content
    .replace(/^\uFEFF/, "")
    .trimStart()
    .split(/\r?\n/, 1)[0];
  return firstLine?.trimEnd() === "---";
}

function isMarkdownProfilePath(relativeFilePath: string): boolean {
  return relativeFilePath.endsWith(".md");
}

/** The profile id Codewhale gives a Markdown profile: `name`, else the file stem. */
function markdownProfileId({
  relativeFilePath,
  content,
}: {
  relativeFilePath: string;
  content: string;
}): string {
  const { frontmatter } = parseFrontmatter(content, relativeFilePath);
  const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
  return name.length > 0 ? name : basename(relativeFilePath).replace(/\.md$/, "");
}

/**
 * Codewhale validates a profile id as a simple token of ASCII letters, digits,
 * `-`, `_` and `.`; any other character is replaced so the profile loads.
 */
function toProfileId(relativeFilePath: string): string {
  return basename(relativeFilePath)
    .replace(/\.(md|toml)$/, "")
    .replace(/[^A-Za-z0-9._-]/g, "_");
}

function stringifyCodewhaleSubagentToml(
  fields: Record<string, unknown>,
  instructions: string | undefined,
): string {
  const restToml = smolToml.stringify(fields).trimEnd();
  if (instructions === undefined) {
    return restToml;
  }
  // A multi-line body reads better as a TOML literal string, which cannot
  // itself contain `'''`; fall back to the escaped basic string otherwise.
  // A literal string also cannot hold control characters other than tab and
  // newline, and a trailing `'` would merge into the closing delimiter.
  const literalSafe =
    !instructions.includes("'''") &&
    !instructions.endsWith("'") &&
    // oxlint-disable-next-line no-control-regex
    !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(instructions);
  const instructionsToml =
    instructions.includes("\n") && literalSafe
      ? `[instructions]\ntext = '''\n${instructions}'''`
      : smolToml.stringify({ instructions: { text: instructions } }).trimEnd();
  return [restToml, instructionsToml].filter((value) => value.length > 0).join("\n\n");
}

export type CodewhaleSubagentParams = {
  body: string;
} & AiFileParams;

/**
 * Represents a Codewhale agent profile (`.codewhale/agents/<id>.toml`).
 *
 * Generation writes `id` (the file stem), `display_name` (the rulesync name),
 * `description`, and the body as `[instructions] text`, plus the allowlisted
 * keys of the rulesync `codewhale` section and its narrowing-only `[tools]` /
 * `[permissions]` entries. Import also reads the Markdown profiles
 * (`.codewhale/agents/<id>.md`) Codewhale v0.10.5+ accepts beside TOML ones.
 *
 * @see https://github.com/codewhale-hq/Codewhale/blob/v0.10.5/docs/SUBAGENTS.md
 * @see https://github.com/Hmbown/Codewhale/blob/main/crates/tui/src/fleet/profile.rs
 */
export class CodewhaleSubagent extends ToolSubagent {
  private readonly body: string;

  constructor({ body, ...rest }: CodewhaleSubagentParams) {
    if (rest.validate !== false) {
      const filePath = join(rest.relativeDirPath, rest.relativeFilePath);
      try {
        CodewhaleSubagent.parseBody({ relativeFilePath: rest.relativeFilePath, body, filePath });
      } catch (error) {
        throw new Error(
          `Invalid ${isMarkdownProfilePath(rest.relativeFilePath) ? "Markdown profile" : "TOML"} in ${filePath}: ${formatError(error)}`,
          { cause: error },
        );
      }
    }

    super({ ...rest });
    this.body = body;
  }

  /**
   * Parses a profile in either format Codewhale reads: a TOML profile, or a
   * Markdown profile (`.md`, v0.10.5+) with YAML frontmatter and an
   * instruction body.
   */
  private static parseBody({
    relativeFilePath,
    body,
    filePath,
  }: {
    relativeFilePath: string;
    body: string;
    filePath: string;
  }):
    | { format: "toml"; toml: CodewhaleSubagentToml }
    | {
        format: "markdown";
        frontmatter: z.infer<typeof CodewhaleMarkdownSubagentFrontmatterSchema>;
        instructions: string;
      } {
    if (!isMarkdownProfilePath(relativeFilePath)) {
      return { format: "toml", toml: CodewhaleSubagentTomlSchema.parse(smolToml.parse(body)) };
    }
    if (!isMarkdownProfileContent(body)) {
      throw new Error("a Markdown agent profile must start with a `---` frontmatter block");
    }
    const { frontmatter, body: instructions } = parseFrontmatter(body, filePath);
    return {
      format: "markdown",
      frontmatter: CodewhaleMarkdownSubagentFrontmatterSchema.parse(frontmatter),
      instructions: instructions.trim(),
    };
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolSubagentSettablePaths {
    // The same relative path serves both scopes; the processor supplies the
    // home directory as outputRoot in global mode (`~/.codewhale/agents`).
    return {
      relativeDirPath: CODEWHALE_AGENTS_DIR_PATH,
    };
  }

  getBody(): string {
    return this.body;
  }

  toRulesyncSubagent(): RulesyncSubagent {
    const filePath = join(this.getRelativeDirPath(), this.getRelativeFilePath());
    let parsedBody: ReturnType<typeof CodewhaleSubagent.parseBody>;
    try {
      parsedBody = CodewhaleSubagent.parseBody({
        relativeFilePath: this.getRelativeFilePath(),
        body: this.body,
        filePath,
      });
    } catch (error) {
      throw new Error(
        `Failed to parse ${isMarkdownProfilePath(this.getRelativeFilePath()) ? "Markdown profile" : "TOML"} in ${filePath}: ${formatError(error)}`,
        { cause: error },
      );
    }
    if (parsedBody.format === "markdown") {
      return this.markdownToRulesyncSubagent(parsedBody);
    }
    const parsed = parsedBody.toml;

    const record: Record<string, unknown> = parsed;
    const codewhaleSection: Record<string, unknown> = {};
    for (const key of CODEWHALE_SECTION_KEYS) {
      const spelling = [key, ...(CODEWHALE_SECTION_KEY_ALIASES[key] ?? [])].find(
        (candidate) => record[candidate] !== undefined,
      );
      if (spelling !== undefined) {
        codewhaleSection[key] = record[spelling];
      }
    }

    for (const tableName of Object.keys(CODEWHALE_NARROWING_TABLES)) {
      if (record[tableName] !== undefined) {
        const { kept } = filterNarrowingTable(tableName, record[tableName]);
        if (kept !== undefined) {
          codewhaleSection[tableName] = kept;
        }
      }
    }

    const name =
      parsed.display_name ??
      parsed.name ??
      parsed.id ??
      basename(this.getRelativeFilePath()).replace(/\.toml$/, "");

    const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
      targets: ["*"],
      name,
      ...(parsed.description !== undefined && { description: parsed.description }),
      ...(Object.keys(codewhaleSection).length > 0 && { codewhale: codewhaleSection }),
    };

    return new RulesyncSubagent({
      outputRoot: ".",
      frontmatter: rulesyncFrontmatter,
      // Codewhale resolves the instructions as `[instructions] text`, falling
      // back to the legacy `persona` key.
      body: parsed.instructions?.text ?? parsed.persona ?? "",
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: this.getRelativeFilePath().replace(/\.toml$/, ".md"),
      validate: true,
    });
  }

  /**
   * Imports a Markdown profile the way Codewhale reads it: `name` (else the
   * file stem) and `description` as is, the body as the instructions, and the
   * Claude Code-style `tools` allowlist as the `base_role` Codewhale derives
   * from it, since rulesync writes TOML profiles, which have no `tools` list.
   * `model` is kept unless Codewhale ignores it (`inherit`, or a bare Claude
   * alias without a `provider`); `provider` and `reasoning_effort` are kept;
   * `color` has no TOML counterpart and is dropped.
   */
  private markdownToRulesyncSubagent({
    frontmatter,
    instructions,
  }: {
    frontmatter: z.infer<typeof CodewhaleMarkdownSubagentFrontmatterSchema>;
    instructions: string;
  }): RulesyncSubagent {
    const relativeFilePath = this.getRelativeFilePath();
    const name = frontmatter.name?.trim() || basename(relativeFilePath).replace(/\.md$/, "");
    const model = frontmatter.model?.trim();
    const modelHonored =
      model !== undefined &&
      model.length > 0 &&
      model.toLowerCase() !== "inherit" &&
      (frontmatter.provider !== undefined ||
        !["sonnet", "opus", "haiku"].includes(model.toLowerCase()));
    const codewhaleSection: Record<string, unknown> = {
      ...(frontmatter.tools !== undefined && { base_role: markdownToolsRole(frontmatter.tools) }),
      ...(modelHonored && { model }),
      ...(frontmatter.provider !== undefined && { provider: frontmatter.provider }),
      ...(frontmatter.reasoning_effort !== undefined && {
        reasoning_effort: frontmatter.reasoning_effort,
      }),
    };
    const description = frontmatter.description?.trim();

    return new RulesyncSubagent({
      outputRoot: ".",
      frontmatter: {
        targets: ["*"],
        name,
        ...(description ? { description } : {}),
        ...(Object.keys(codewhaleSection).length > 0 && { codewhale: codewhaleSection }),
      },
      body: instructions,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath,
      validate: true,
    });
  }

  /**
   * Codewhale v0.10.5+ also reads Markdown profiles from the agents directory
   * and refuses to select either of two profiles (TOML or Markdown) whose ids
   * match case-insensitively. Rulesync writes only TOML, so it warns when a
   * generated profile's id is already taken by a Markdown profile beside it.
   */
  static async warnAboutConflictingFiles({
    toolSubagents,
    logger,
  }: {
    toolSubagents: readonly ToolSubagent[];
    logger?: Logger;
  }): Promise<void> {
    const first = toolSubagents[0];
    if (first === undefined || logger === undefined) {
      return;
    }
    const dirPath = join(first.getOutputRoot(), first.getRelativeDirPath());
    if (!(await directoryExists(dirPath))) {
      return;
    }
    const markdownNames = await listFileNames(dirPath, {
      nameFilter: (name) => name.endsWith(".md"),
    });
    const markdownById = new Map<string, string>();
    for (const fileName of markdownNames) {
      const content = await readFileContentOrNull(join(dirPath, fileName));
      if (content === null || !isMarkdownProfileContent(content)) {
        continue;
      }
      let id: string;
      try {
        id = markdownProfileId({ relativeFilePath: fileName, content });
      } catch {
        // Codewhale reports an unparseable profile itself; it claims no id.
        continue;
      }
      markdownById.set(id.toLowerCase(), fileName);
    }
    for (const toolSubagent of toolSubagents) {
      const id = toProfileId(toolSubagent.getRelativeFilePath());
      const markdownFile = markdownById.get(id.toLowerCase());
      if (markdownFile !== undefined) {
        logger.warn(
          `Codewhale agent profile id "${id}" of ${join(toolSubagent.getRelativeDirPath(), toolSubagent.getRelativeFilePath())} is also declared by the Markdown profile ${join(toolSubagent.getRelativeDirPath(), markdownFile)}; Codewhale refuses to select either of two profiles with the same id, so rename or remove one of them.`,
        );
      }
    }
  }

  static fromRulesyncSubagent({
    outputRoot = process.cwd(),
    rulesyncSubagent,
    validate = true,
    global = false,
    logger,
  }: ToolSubagentFromRulesyncSubagentParams): ToolSubagent {
    const frontmatter = rulesyncSubagent.getFrontmatter();
    const rawSection: Record<string, unknown> = this.getToolSectionForTarget({
      rulesyncSubagent,
      toolTarget: "codewhale",
      logger,
    });
    const relativeFilePath = rulesyncSubagent.getRelativeFilePath().replace(/\.md$/, ".toml");

    const sectionFields: Record<string, unknown> = {};
    const droppedKeys: string[] = [];
    // Which spelling each written key came from, to name a superseded alias.
    const sectionSpellings = new Map<string, string>();
    for (const [rawKey, value] of Object.entries(rawSection)) {
      // An alias spelling is written under its canonical key, which is never
      // overridden by an alias of the same key.
      if (Object.hasOwn(CODEWHALE_NARROWING_TABLES, rawKey)) {
        const { kept, dropped } = filterNarrowingTable(rawKey, value);
        if (kept !== undefined) {
          sectionFields[rawKey] = kept;
        }
        droppedKeys.push(...dropped);
        continue;
      }
      const key = CODEWHALE_SECTION_ALIAS_TO_KEY.get(rawKey) ?? rawKey;
      // Every allowlisted key is a string upstream; any other value type would
      // make Codewhale reject the whole profile.
      if (
        (CODEWHALE_SECTION_KEYS as readonly string[]).includes(key) &&
        typeof value === "string"
      ) {
        if (key === rawKey || sectionFields[key] === undefined) {
          if (sectionFields[key] !== undefined) {
            droppedKeys.push(sectionSpellings.get(key) ?? key);
          }
          sectionFields[key] = value;
          sectionSpellings.set(key, rawKey);
        } else {
          droppedKeys.push(rawKey);
        }
      } else {
        droppedKeys.push(rawKey);
      }
    }
    if (droppedKeys.length > 0) {
      logger?.warn(
        `Dropping unsupported or duplicate codewhale subagent keys in ${rulesyncSubagent.getRelativeFilePath()}: ${droppedKeys.join(", ")}. Codewhale rejects agent profiles with unknown fields, non-string values there, [tools] / [permissions] values that would widen access, or two spellings of one key; supported keys are ${CODEWHALE_SECTION_KEYS.join(", ")}, each a string (the canonical spelling wins over an alias), plus the narrowing-only tools.posture = "read-only" and permissions.allow_shell = false, permissions.trust = false, permissions.approval_required = true.`,
      );
    }

    const fields: Record<string, unknown> = {
      id: toProfileId(relativeFilePath),
      display_name: frontmatter.name,
      ...(frontmatter.description ? { description: frontmatter.description } : {}),
      ...sectionFields,
    };
    const instructions = rulesyncSubagent.getBody() || undefined;
    const body = stringifyCodewhaleSubagentToml(fields, instructions);
    const paths = this.getSettablePaths({ global });

    return new CodewhaleSubagent({
      outputRoot,
      body,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      fileContent: body,
      validate,
      global,
    });
  }

  validate(): ValidationResult {
    try {
      CodewhaleSubagent.parseBody({
        relativeFilePath: this.getRelativeFilePath(),
        body: this.body,
        filePath: join(this.getRelativeDirPath(), this.getRelativeFilePath()),
      });
      return { success: true, error: null };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  }

  static isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean {
    return this.isTargetedByRulesyncSubagentDefault({
      rulesyncSubagent,
      toolTarget: "codewhale",
    });
  }

  /**
   * Import reads Markdown profiles too, but Codewhale skips a `.md` file that
   * does not open with frontmatter, so such a note is left out. TOML files
   * (the only ones the orphan sweep enumerates) are always owned.
   */
  static async isFileOwned({
    outputRoot,
    relativeDirPath,
    relativeFilePath,
  }: {
    outputRoot: string;
    relativeDirPath: string;
    relativeFilePath: string;
  }): Promise<boolean> {
    if (!isMarkdownProfilePath(relativeFilePath)) {
      return true;
    }
    const content = await readFileContentOrNull(
      join(outputRoot, relativeDirPath, relativeFilePath),
    );
    return content !== null && isMarkdownProfileContent(content);
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolSubagentFromFileParams): Promise<CodewhaleSubagent> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);

    return new CodewhaleSubagent({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      body: fileContent.trim(),
      fileContent,
      validate,
      global,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolSubagentForDeletionParams): CodewhaleSubagent {
    return new CodewhaleSubagent({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      body: "",
      fileContent: "",
      validate: false,
    });
  }
}
