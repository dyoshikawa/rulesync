import { join } from "node:path";

import { dump } from "js-yaml";
import { z } from "zod/mini";

import { CURSOR_DIR } from "../../constants/cursor-paths.js";
import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import type { RulesyncTargets } from "../../types/tool-targets.js";
import { splitBraceAwareList } from "../../utils/brace-aware-list.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { displayPath, readFileContent } from "../../utils/file.js";
import {
  exceedsFrontmatterSizeLimitAfterQuoting,
  findFrontmatterBlockBounds,
  isFlowListItem,
  isSingleLineStringListValue,
  parseFrontmatter,
  parseSingleLineFlowListValue,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import { warnOnceWithFallback } from "../../utils/logger.js";
import { truncateText } from "../../utils/truncate.js";
import { RulesyncRule, RulesyncRuleFrontmatter } from "./rulesync-rule.js";
import {
  ToolRule,
  ToolRuleForDeletionParams,
  ToolRuleFromFileParams,
  ToolRuleFromRulesyncRuleParams,
  ToolRuleSettablePaths,
} from "./tool-rule.js";

const CursorRuleFrontmatterSchema = z.object({
  description: z.optional(z.string()),
  globs: z.optional(z.string()),
  alwaysApply: z.optional(z.boolean()),
});

export type CursorRuleFrontmatter = z.infer<typeof CursorRuleFrontmatterSchema>;

/**
 * A top-level `description:` / `globs:` line written the way Cursor writes it.
 * Indented lines belong to nested sections and stay with YAML.
 */
const CURSOR_RAW_SCALAR_LINE_PATTERN = /^(description|globs):[ \t]+(\S.*)$/;

/**
 * Values that belong to YAML, not to Cursor's raw-text handling: a null
 * keyword, or an empty value (which the line pattern above does not match in
 * the first place).
 */
const CURSOR_VALUE_LEFT_TO_YAML_PATTERN = /^(?:null|~)$/i;

/**
 * Whether an unquoted `globs` value that YAML does not read as a list looks
 * like a list typed without quotes all the same: `[*.ts, *.md]` (YAML reads
 * `*` as an alias), `[*.ts]` or `[*]`. Such a value starts with `[*`, or one of
 * its comma-separated patterns opens a bracket it never closes or closes one
 * it never opened. Character-class globs such as `[abc]*.ts,src/[x]` do
 * neither. A few rare but valid classes trip it too, such as `[]a]*.ts` (a
 * leading `]` is a literal member) or `[*?]x`; that is acceptable, since the
 * check only adds a warning and the text is still imported as written.
 */
function looksLikeMistypedGlobList(value: string): boolean {
  if (!value.startsWith("[")) {
    return false;
  }
  return value.startsWith("[*") || splitBraceAwareList(value).some(hasUnbalancedBrackets);
}

function hasUnbalancedBrackets(pattern: string): boolean {
  let inBracket = false;
  for (const char of pattern) {
    if (char === "[" && !inBracket) {
      inBracket = true;
    } else if (char === "]") {
      if (!inBracket) {
        return true;
      }
      inBracket = false;
    }
  }
  return inBracket;
}

/**
 * Globs that match the whole project, and so say nothing `alwaysApply: true`
 * does not already say. Same pair the Cline and Qwen Code adapters treat as
 * universal.
 */
const UNIVERSAL_GLOBS = new Set(["**/*", "*"]);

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
 * NEL, LS and PS go with CR and LF: YAML 1.1 defines all five as line breaks,
 * and Cursor's parser is a simplified one whose treatment of them is not
 * something this side gets to know. Coerced to a string first rather than
 * folded only when it already is one -- the schema types this field as a
 * string, but `validate: false` lets a caller hand over an array, and a value
 * that skips the fold is a value that skips the fix.
 *
 * Shared by the writer and the generate-time warnings (Cursor's and Trae's),
 * so the value checked is always the value written.
 */
export function foldCursorGlobs(globs: unknown): string {
  return String(globs)
    .replace(/[\r\n\u0085\u2028\u2029]+/g, " ")
    .trim();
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

export type CursorRuleParams = {
  frontmatter: CursorRuleFrontmatter;
  body: string;
} & Omit<AiFileParams, "fileContent">;

export type CursorRuleSettablePaths = Omit<ToolRuleSettablePaths, "root"> & {
  nonRoot: {
    relativeDirPath: string;
  };
};

export class CursorRule extends ToolRule {
  private readonly frontmatter: CursorRuleFrontmatter;
  private readonly body: string;

  static getSettablePaths(
    _options: {
      global?: boolean;
    } = {},
  ): CursorRuleSettablePaths {
    return {
      nonRoot: {
        relativeDirPath: join(CURSOR_DIR, "rules"),
      },
    };
  }

  constructor({ frontmatter, body, ...rest }: CursorRuleParams) {
    // Set properties before calling super to ensure they're available for validation
    if (rest.validate) {
      const result = CursorRuleFrontmatterSchema.safeParse(frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
      fileContent: CursorRule.stringifyCursorFrontmatter(body, frontmatter),
    });

    this.frontmatter = frontmatter;
    this.body = body;
  }

  /**
   * Custom stringify function for Cursor MDC files. Glob patterns stay
   * unquoted, the way Cursor writes them: whether Cursor matches a quoted glob
   * has not been verified. Also used by Trae, whose `.trae/rules/*.md` files
   * carry the same frontmatter.
   */
  static stringifyCursorFrontmatter(body: string, frontmatter: CursorRuleFrontmatter): string {
    // Build the frontmatter manually so ordinary glob patterns stay unquoted.
    const lines: string[] = ["---"];

    if (frontmatter.alwaysApply !== undefined) {
      lines.push(`alwaysApply: ${frontmatter.alwaysApply}`);
    }
    // Serialize the description as a proper YAML scalar instead of raw interpolation.
    // Raw interpolation corrupts the frontmatter whenever the value contains YAML
    // indicators (e.g. a ": " sequence, a leading "#", or values like "true"/"123"),
    // producing a file that this tool's own parser can no longer read. js-yaml only
    // adds quotes when required, so plain descriptions stay unquoted (matching the
    // MDC "no unnecessary quotes" convention used for globs below).
    //
    // Flatten any newlines into spaces first: a genuinely multi-line value would
    // otherwise serialize to a YAML block scalar (`description: |-`), and Cursor's
    // simplified MDC frontmatter parser does not read block-scalar indicators (this
    // mirrors the `avoidBlockScalars` serializer used by the sibling Cursor
    // features). `lineWidth: -1` then keeps the resulting single-line value from
    // being folded across lines.
    //
    // Guard against non-string values reaching here when validation is skipped
    // (validate: false): only strings can be flattened, others pass through. Guarding
    // on the flattened value also keeps whitespace-only descriptions out of the
    // output, consistent with how an empty-string description is omitted.
    const rawDescription = frontmatter.description;
    const description =
      typeof rawDescription === "string"
        ? rawDescription.replace(/\n+/g, " ").trim()
        : rawDescription;
    if (description) {
      lines.push(dump({ description }, { lineWidth: -1 }).trimEnd());
    }
    if (frontmatter.globs !== undefined) {
      // Cursor reads ordinary patterns such as `*.ts` literally rather than as
      // YAML. See `foldCursorGlobs` for why the value is folded onto one line.
      const globs = foldCursorGlobs(frontmatter.globs);
      lines.push(`globs: ${globs}`);
    }

    lines.push("---");
    lines.push("");

    if (body) {
      lines.push(body);
    }

    return lines.join("\n");
  }

  /**
   * Generate-time warnings about the `globs` written to `filePath`. A one-line
   * YAML flow list of strings such as `[a-z]` is read back as a list on
   * import; one with an item that is not a string (`[12]`) is read back as the
   * glob text written, so it is not warned about. A glob
   * holding a comma outside a brace group, such as `[a,b]*.ts`, does not match
   * as written, since Cursor separates globs with commas, and import splits it
   * the same way. A value that only looks like an unfinished list, such as
   * `[abc`, is not warned about: Cursor's importer quotes it and reads it back
   * unchanged.
   */
  private static warnOnGeneratedGlobs({
    globs,
    filePath,
  }: {
    globs: string[] | undefined;
    filePath: string;
  }): void {
    if (globs === undefined) return;
    warnOnGlobsReadAsYamlList({
      toolName: "Cursor",
      globs: foldCursorGlobs(globs.join(",")),
      filePath,
      keepsNonStringListAsText: true,
    });
    const commaGlobs = globs.filter((glob) => splitBraceAwareList(glob).length > 1);
    if (commaGlobs.length > 0) {
      warnOnceWithFallback(
        undefined,
        `Cursor separates globs with commas, so ${commaGlobs.map(quoteGlobsForLog).join(", ")} in ${quoteForLog(displayPath({ filePath }))} will not match as written, and import splits ${commaGlobs.length === 1 ? "it" : "them"} at the comma.`,
      );
    }
  }

  /**
   * Custom parse function for Cursor MDC files. Cursor reads an unquoted
   * `description` or `globs` as the raw text after the key rather than as YAML,
   * so such a value is quoted before YAML parsing, and patterns like `*.ts`
   * are read the way Cursor shows them.
   */
  static parseCursorFrontmatter(
    fileContent: string,
    filePath?: string,
  ): {
    frontmatter: Record<string, unknown>;
    body: string;
  } {
    // Cursor treats `description` and `globs` as raw text, so quote every
    // unquoted value before YAML reads it: YAML would otherwise misread `#`,
    // `-`, `@`, a leading backtick, `?` and even `true` or `123`. Only the
    // frontmatter block is rewritten, so a `globs: *...` line in the body
    // stays as is.
    const bounds = findFrontmatterBlockBounds(fileContent);
    if (!bounds) {
      return parseFrontmatter(fileContent, filePath);
    }
    const { blockStart, blockEnd } = bounds;
    const rawBlock = fileContent.slice(blockStart, blockEnd);
    // Refused for its size whatever the quoting does; skip the work.
    if (exceedsFrontmatterSizeLimitAfterQuoting(rawBlock)) {
      return parseFrontmatter(fileContent, filePath);
    }
    const lines = rawBlock.split("\n");
    let mistypedGlobs: string | undefined;
    const block = lines
      .map((line, index) => {
        const carriageReturn = line.endsWith("\r") ? "\r" : "";
        const bareLine = carriageReturn === "" ? line : line.slice(0, -1);
        const match = CURSOR_RAW_SCALAR_LINE_PATTERN.exec(bareLine);
        if (!match) {
          return line;
        }
        const [, key = "", rawValue = ""] = match;
        const value = rawValue.trimEnd();
        // A value already quoted, a block scalar, a null keyword, or (for
        // `globs` only) a one-line YAML flow list of strings is read by YAML as
        // its author intended and stays untouched. Cursor shows a
        // `description` such as `[WIP]` as plain text, a character-class glob
        // such as `[a-z]/**/[0-9]` is not a list YAML can read, and a list
        // with an item that is not a string (`[1]`, `[!!binary YQ==]`) is no
        // list of patterns, so all three are quoted below like any other raw
        // value, which is the text Cursor reads. A flow list that goes on over
        // more lines is left to YAML by the continuation check that follows.
        if (
          /^["'|>]/.test(value) ||
          CURSOR_VALUE_LEFT_TO_YAML_PATTERN.test(value) ||
          (key === "globs" && isSingleLineStringListValue(value))
        ) {
          return line;
        }
        // A plain scalar continued on the next indented line belongs to YAML:
        // quoting only this line would leave the continuation at column zero
        // and break the whole import.
        if (/^[ \t]/.test(lines[index + 1] ?? "")) {
          return line;
        }
        if (key === "globs" && looksLikeMistypedGlobList(value)) {
          mistypedGlobs = value;
        }
        // Single quotes are YAML's literal-quote form: only a quote itself has
        // to be doubled, so the text Cursor displays survives unchanged.
        return `${key}: '${value.replaceAll("'", "''")}'${carriageReturn}`;
      })
      .join("\n");
    if (mistypedGlobs !== undefined) {
      // Kept as glob text all the same: only the author can tell whether a
      // list was meant.
      warnOnceWithFallback(
        undefined,
        `The globs value ${quoteGlobsForLog(mistypedGlobs)} in ${filePath === undefined ? "the input" : quoteForLog(displayPath({ filePath }))} starts with "[" but is not a YAML list, so it is read as glob text. To list several patterns, quote each one, for example ["*.ts", "*.md"].`,
      );
    }
    const preprocessedContent =
      fileContent.slice(0, blockStart) + block + fileContent.slice(blockEnd);

    return parseFrontmatter(preprocessedContent, filePath);
  }

  toRulesyncRule(): RulesyncRule {
    const targets: RulesyncTargets = ["*"];

    // Convert Cursor rule types to Rulesync format
    const isAlways = this.frontmatter.alwaysApply === true;

    // Split the globs string on separators, leaving commas inside brace groups
    // alone: `**/*.{ts,tsx}` is one pattern, not two. An empty or omitted
    // `globs:` field parses as null, so an Always Apply rule written from
    // Cursor's own template arrives here with no patterns at all.
    const rawGlobs = this.frontmatter.globs;
    const sourceGlobs = rawGlobs && rawGlobs.trim() !== "" ? splitBraceAwareList(rawGlobs) : [];

    // The canonical field has to describe the rule for every other tool, none
    // of which knows about `alwaysApply`, so an Always Apply rule becomes
    // always-on there through `**/*`.
    const globs = sourceGlobs.length === 0 && isAlways ? ["**/*"] : sourceGlobs;

    // `cursor.globs` mirrors the source `.mdc` instead, so that generating the
    // rule back writes the same file that was imported. Cursor's Always Apply
    // template omits `globs`, and its staff describe `alwaysApply: true`
    // alongside a glob as a semantic conflict that some versions resolve by
    // classifying the rule as a glob rule rather than an Always one. The
    // explicit `[]` is what makes `fromRulesyncRule` omit the field --
    // `undefined` would mean "no Cursor-specific opinion" and fall back to the
    // canonical `**/*`.
    let cursorGlobs: string[] | undefined;
    if (sourceGlobs.length > 0) {
      cursorGlobs = sourceGlobs;
    } else if (isAlways) {
      cursorGlobs = [];
    }

    const rulesyncFrontmatter: RulesyncRuleFrontmatter = {
      targets,
      root: false,
      description: this.frontmatter.description,
      globs,
      cursor: {
        alwaysApply: this.frontmatter.alwaysApply,
        description: this.frontmatter.description,
        globs: cursorGlobs,
      },
    };

    return new RulesyncRule({
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: this.relativeFilePath.replace(/\.mdc$/, ".md"),
      validate: true,
    });
  }

  /**
   * Resolve the Cursor globs, which are written joined with commas, with
   * priority: cursor-specific > parent.
   *
   * The two ways `cursorSpecificGlobs` can be absent are deliberately different
   * and must stay that way: `undefined` means "no Cursor-specific opinion", so
   * the canonical globs are used, while an explicit `[]` means "this rule has
   * no Cursor globs" and wins over them. Collapsing the two -- say, to
   * `cursorSpecificGlobs?.length ? … : parentGlobs` -- would put a universal
   * canonical glob back onto every Always Apply rule.
   *
   * A universal glob (see {@link UNIVERSAL_GLOBS}) is dropped outright when the
   * rule is Always Apply. `alwaysApply: true` already applies the rule
   * everywhere, Cursor's docs say globs are ignored once it is set, and
   * Cursor's own staff describe the two together as a semantic conflict that
   * some versions resolve by classifying the rule as a glob rule instead of an
   * Always one. Dropping it here is what heals, on the next generate, both a
   * `.rulesync` file an older version wrote with the invented universal glob in
   * `cursor.globs` and a rule hand-written with a universal canonical glob
   * beside `cursor.alwaysApply: true`. Specific globs are left alone: they say
   * something a flag cannot, so they are the author's to keep even alongside
   * it.
   */
  private static resolveCursorGlobs({
    cursorSpecificGlobs,
    parentGlobs,
    alwaysApply,
  }: {
    cursorSpecificGlobs: string[] | undefined;
    parentGlobs: string[] | undefined;
    alwaysApply: boolean;
  }): string[] | undefined {
    const targetGlobs = cursorSpecificGlobs !== undefined ? cursorSpecificGlobs : parentGlobs;
    if (!targetGlobs || targetGlobs.length === 0) {
      return undefined;
    }
    if (alwaysApply && targetGlobs.every((glob) => UNIVERSAL_GLOBS.has(glob.trim()))) {
      return undefined;
    }
    return targetGlobs;
  }

  static fromRulesyncRule({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
  }: ToolRuleFromRulesyncRuleParams): CursorRule {
    const rulesyncFrontmatter = rulesyncRule.getFrontmatter();

    const alwaysApply = rulesyncFrontmatter.cursor?.alwaysApply;

    const globs = this.resolveCursorGlobs({
      cursorSpecificGlobs: rulesyncFrontmatter.cursor?.globs,
      parentGlobs: rulesyncFrontmatter.globs,
      alwaysApply: alwaysApply === true,
    });
    const cursorFrontmatter: CursorRuleFrontmatter = {
      description: rulesyncFrontmatter.description,
      globs: globs?.join(","),
      alwaysApply,
    };

    // Generate proper file content with Cursor specific frontmatter
    const body = rulesyncRule.getBody();

    // Generate filename with .mdc extension
    const originalFileName = rulesyncRule.getRelativeFilePath();
    const nameWithoutExt = originalFileName.replace(/\.md$/, "");
    const newFileName = `${nameWithoutExt}.mdc`;

    const rule = new CursorRule({
      outputRoot: outputRoot,
      frontmatter: cursorFrontmatter,
      body,
      relativeDirPath: this.getSettablePaths().nonRoot.relativeDirPath,
      relativeFilePath: newFileName,
      validate,
    });
    CursorRule.warnOnGeneratedGlobs({ globs, filePath: rule.getFilePath() });
    return rule;
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
  }: ToolRuleFromFileParams): Promise<CursorRule> {
    // Read file content
    const filePath = join(
      outputRoot,
      this.getSettablePaths().nonRoot.relativeDirPath,
      relativeFilePath,
    );
    const fileContent = await readFileContent(filePath);

    // Use custom parser for MDC files
    const { frontmatter, body: content } = CursorRule.parseCursorFrontmatter(fileContent, filePath);

    // A `globs:` key followed by `- pattern` lines is a YAML list, which
    // hand-written rules use. Joined, it reads like the comma-separated text
    // Cursor writes, and `splitBraceAwareList` takes it apart again. Keep this
    // Cursor-only: the shared parser must hand other tools their lists intact.
    const sourceGlobs = frontmatter.globs;
    const cursorFrontmatter =
      Array.isArray(sourceGlobs) && sourceGlobs.every((glob) => typeof glob === "string")
        ? { ...frontmatter, globs: sourceGlobs.join(",") }
        : frontmatter;

    // Validate frontmatter using CursorRuleFrontmatterSchema
    const result = CursorRuleFrontmatterSchema.safeParse(cursorFrontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new CursorRule({
      outputRoot,
      relativeDirPath: this.getSettablePaths().nonRoot.relativeDirPath,
      relativeFilePath,
      frontmatter: result.data,
      body: content.trim(),
      validate,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolRuleForDeletionParams): CursorRule {
    return new CursorRule({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: {},
      body: "",
      validate: false,
    });
  }

  validate(): ValidationResult {
    // Check if frontmatter is set (may be undefined during construction)
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: CursorRuleFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  getFrontmatter(): CursorRuleFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  protected static override readonly toolTarget = "cursor";
}
