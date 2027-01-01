import { join } from "node:path";

import { dump } from "js-yaml";

import { LETTACODE_AGENTS_DIR_PATH } from "../../constants/lettacode-paths.js";
import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  quoteFenceLikeKeys,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSubagent, RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";
import {
  ToolSubagent,
  ToolSubagentForDeletionParams,
  ToolSubagentFromFileParams,
  ToolSubagentFromRulesyncSubagentParams,
  ToolSubagentSettablePaths,
} from "./tool-subagent.js";

// Letta Code custom subagent frontmatter. `name` and `description` are
// required; `tools` (a comma-separated list or `all`), `model`, `skills`,
// `fork`, `launchProfile` and `sandbox` (`none` / `read-only` / `memory-write` /
// `cross-agent`, since v0.34.95) are the optional fields Letta Code reads.
// Unknown keys pass through so newer Letta Code releases keep round-tripping.
// @see https://docs.letta.com/configuration/subagents/index.md
const LettacodeSubagentFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.optional(v.string()),
});

type LettacodeSubagentFrontmatter = v.InferOutput<typeof LettacodeSubagentFrontmatterSchema>;

/**
 * Letta Code's own subagent names rule (`isValidName` in
 * `src/agent/subagents/index.ts`): a file whose `name` fails it is skipped.
 */
const LETTACODE_AGENT_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/**
 * Names a custom subagent cannot take: Letta Code skips it when agents are
 * loaded. These are the external-agent launcher names
 * (`RESERVED_EXTERNAL_SUBAGENT_NAMES` in `src/agent/subagents/index.ts`)
 * plus `memory`, which the same loader also skips (as of letta-code v0.34.71).
 */
const LETTACODE_RESERVED_AGENT_NAMES: ReadonlySet<string> = new Set([
  "antigravity",
  "letta",
  "claude-code",
  "codex",
  "opencode",
  "cursor",
  "memory",
]);

/**
 * The subagent is still generated as authored — the name is the user's to
 * change, and a rename here would make it diverge from the other targets —
 * but Letta Code would skip it, so say so now.
 */
function warnAboutRejectedAgentName({
  name,
  relativeFilePath,
  logger,
}: {
  name: string;
  relativeFilePath: string;
  logger: Logger | undefined;
}): void {
  if (!LETTACODE_AGENT_NAME_PATTERN.test(name)) {
    logger?.warn(
      `Letta Code subagent ${quoteForLog(relativeFilePath)}: the name ${quoteValueForWarning(name)} must start ` +
        `with a lowercase letter and contain only lowercase letters, digits and hyphens, so ` +
        `Letta Code skips this subagent. Rename it for it to be available in Letta Code.`,
    );
    return;
  }
  if (LETTACODE_RESERVED_AGENT_NAMES.has(name)) {
    logger?.warn(
      `Letta Code subagent ${quoteForLog(relativeFilePath)}: the name ${quoteValueForWarning(name)} is ` +
        `reserved by Letta Code, which skips a custom subagent by that name. Rename it for it ` +
        `to be available in Letta Code.`,
    );
  }
}

/** Control characters that YAML allows only as escapes, so not in a block scalar. */
// oxlint-disable-next-line no-control-regex
const BLOCK_SCALAR_UNSAFE_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ufffe\uffff]/;

const LETTACODE_DUMP_OPTIONS = { lineWidth: -1, transform: quoteFenceLikeKeys };

/** A key that YAML quotes keeps its quotes in Letta Code. */
function isWrittenAsPlainKey(key: string, frontmatter: Record<string, unknown>): boolean {
  return (
    Object.hasOwn(frontmatter, key) &&
    (frontmatter[key] ?? null) !== null &&
    dump({ [key]: "" }, LETTACODE_DUMP_OPTIONS).startsWith(`${key}:`)
  );
}

function checkMisreadKeys(
  frontmatter: Record<string, unknown>,
  relativeFilePath: string,
  logger: Logger | undefined,
): void {
  for (const key of Object.keys(frontmatter)) {
    // Letta Code splits at the first colon and skips a line that is indented or starts with it.
    if (key !== key.trimStart() || key.startsWith(":")) continue;
    const lettaKey = key.split(":", 1)[0]?.trimEnd() ?? "";
    if (lettaKey === key || !isWrittenAsPlainKey(key, frontmatter)) continue;

    const clashes = isWrittenAsPlainKey(lettaKey, frontmatter);
    const written = quoteValueForWarning(key);
    const read = quoteValueForWarning(lettaKey);
    warnWithFallback(
      logger,
      `Letta Code subagent ${quoteForLog(relativeFilePath)}: ` +
        (clashes
          ? `omitting frontmatter key ${written} because Letta Code reads it as ${read}.`
          : `Letta Code reads frontmatter key ${written} as ${read}.`),
    );
    if (clashes) delete frontmatter[key];
  }
}

/**
 * Serialize the frontmatter for Letta Code's simplified frontmatter parser
 * (`src/utils/frontmatter.ts`), which takes a scalar verbatim after the first
 * colon and never unquotes it. A string YAML would have to quote is therefore
 * written as a literal block scalar, which Letta Code does parse; every other
 * value is written the way YAML would write it, except a list: Letta Code reads
 * `tools` and `skills` only as comma-separated strings and treats a YAML list
 * as absent (which for `tools` means every tool), so a list is joined with
 * `, ` instead. It trims the key before the first colon. It reads CRLF as LF,
 * so a top-level string is written with LF.
 */
function stringifyLettacodeFrontmatter(body: string, frontmatter: Record<string, unknown>): string {
  const lines: string[] = [];
  let endsWithKeptBlankLines = false;
  // Letta Code takes a line that starts with white space as part of a block scalar
  // above it, so such keys come first. YAML quotes some of them, which ends the indent.
  const entries = Object.entries(frontmatter);
  const isIndented = ([key]: [string, unknown]): boolean =>
    /^\s/.test(dump({ [key]: "" }, LETTACODE_DUMP_OPTIONS));
  const ordered = [...entries.filter(isIndented), ...entries.filter((e) => !isIndented(e))];
  for (const [key, rawValue] of ordered) {
    if (rawValue === undefined || rawValue === null) {
      continue;
    }
    const joined = Array.isArray(rawValue) ? rawValue.map(String).join(", ") : rawValue;
    const value = typeof joined === "string" ? joined.replaceAll("\r\n", "\n") : joined;
    // Each key is dumped alone, so js-yaml closes a dump that ends in a `|+` block
    // with `...`. Left between two keys, it would split the frontmatter into two
    // documents. The blank lines before it belong to the value and are kept.
    const yaml = dump({ [key]: value }, LETTACODE_DUMP_OPTIONS);
    const withoutMarker = yaml.replace(/\n\.\.\.\n$/, "\n");
    endsWithKeptBlankLines = withoutMarker !== yaml;
    const dumped = withoutMarker.replace(/\n$/, "");
    // Keep the dump's escapes for characters a block scalar cannot carry.
    if (
      typeof value === "string" &&
      value.trim() !== "" &&
      value === value.trimStart() &&
      value.isWellFormed() &&
      !BLOCK_SCALAR_UNSAFE_PATTERN.test(value)
    ) {
      // Remove the empty scalar ('') to keep the YAML key and its value separator.
      const keyPrefix = dump({ [key]: "" }, LETTACODE_DUMP_OPTIONS)
        .trimEnd()
        .slice(0, -2);
      if (dumped !== `${keyPrefix}${value}`) {
        endsWithKeptBlankLines = false;
        lines.push(`${keyPrefix}|-`, ...value.split("\n").map((line) => (line ? `  ${line}` : "")));
        continue;
      }
    }
    lines.push(dumped);
  }
  // The line break before the closing fence is not part of the frontmatter, so a
  // `|+` block at the end needs one more to keep its last blank line.
  if (endsWithKeptBlankLines) lines.push("");
  return `---\n${lines.join("\n")}\n---\n${body}${body.endsWith("\n") ? "" : "\n"}`;
}

type LettacodeSubagentParams = {
  frontmatter: LettacodeSubagentFrontmatter;
  body: string;
} & Omit<AiFileParams, "fileContent"> & { fileContent?: string };

/**
 * Letta Code custom subagent: a Markdown file with YAML frontmatter under
 * `.letta/agents/` (project) or `~/.letta/agents/` (user); the body is the
 * subagent's system prompt. A project subagent overrides a user one by the
 * same name.
 *
 * @see https://docs.letta.com/configuration/subagents/index.md
 */
export class LettacodeSubagent extends ToolSubagent {
  private readonly frontmatter: LettacodeSubagentFrontmatter;
  private readonly body: string;

  constructor({ frontmatter, body, fileContent, ...rest }: LettacodeSubagentParams) {
    if (rest.validate !== false) {
      const result = v.safeParse(LettacodeSubagentFrontmatterSchema, frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
      fileContent: fileContent ?? stringifyLettacodeFrontmatter(body, frontmatter),
    });

    this.frontmatter = frontmatter;
    this.body = body;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolSubagentSettablePaths {
    // Both scopes share the same relative path; the home-directory root is
    // applied by the generate pipeline in global mode.
    return {
      relativeDirPath: LETTACODE_AGENTS_DIR_PATH,
    };
  }

  getFrontmatter(): LettacodeSubagentFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  toRulesyncSubagent(): RulesyncSubagent {
    const { name, description, ...rest } = this.frontmatter;

    const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
      targets: ["*"] as const,
      name,
      description,
      lettacode: {
        ...rest,
      },
    };

    return new RulesyncSubagent({
      outputRoot: ".",
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: this.getRelativeFilePath(),
      validate: true,
    });
  }

  static fromRulesyncSubagent({
    outputRoot = process.cwd(),
    rulesyncSubagent,
    validate = true,
    global = false,
    logger,
  }: ToolSubagentFromRulesyncSubagentParams): LettacodeSubagent {
    const rulesyncFrontmatter = rulesyncSubagent.getFrontmatter();
    const lettacodeSection = this.getToolSectionForTarget({
      rulesyncSubagent,
      toolTarget: "lettacode",
      logger,
    });

    const lettacodeSubagentFrontmatter: LettacodeSubagentFrontmatter = {
      name: rulesyncFrontmatter.name,
      description: rulesyncFrontmatter.description,
      ...lettacodeSection,
    };
    warnAboutRejectedAgentName({
      name: lettacodeSubagentFrontmatter.name,
      relativeFilePath: rulesyncSubagent.getRelativeFilePath(),
      logger,
    });

    const body = rulesyncSubagent.getBody();
    // A subagent with an empty body only overlays a built-in subagent by the
    // same name, which Letta Code loads without a description.
    if (!lettacodeSubagentFrontmatter.description && body.trim() !== "") {
      logger?.warn(
        `Letta Code subagent ${quoteForLog(rulesyncSubagent.getRelativeFilePath())}: Letta Code requires a ` +
          `description and skips a subagent without one. Add a description for it to be ` +
          `available in Letta Code.`,
      );
    }

    checkMisreadKeys(lettacodeSubagentFrontmatter, rulesyncSubagent.getRelativeFilePath(), logger);
    const paths = this.getSettablePaths({ global });

    return new LettacodeSubagent({
      outputRoot,
      frontmatter: lettacodeSubagentFrontmatter,
      body,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: rulesyncSubagent.getRelativeFilePath(),
      validate,
      global,
    });
  }

  validate(): ValidationResult {
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: LettacodeSubagentFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  static isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean {
    return this.isTargetedByRulesyncSubagentDefault({
      rulesyncSubagent,
      toolTarget: "lettacode",
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolSubagentFromFileParams): Promise<LettacodeSubagent> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body: content } = parseFrontmatter(fileContent, filePath);

    const result = v.safeParse(LettacodeSubagentFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new LettacodeSubagent({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      frontmatter: result.data,
      body: content.trim(),
      fileContent,
      validate,
      global,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolSubagentForDeletionParams): LettacodeSubagent {
    return new LettacodeSubagent({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: { name: "", description: "" },
      body: "",
      fileContent: "",
      validate: false,
    });
  }
}
