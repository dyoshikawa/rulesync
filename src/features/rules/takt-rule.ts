import { join } from "node:path";

import {
  TAKT_DIR,
  TAKT_FACETS_SUBDIR,
  TAKT_OUTPUT_CONTRACTS_DIR_PATH,
  TAKT_RULE_OVERVIEW_FILE_NAME,
  TAKT_RULES_DIR_PATH,
  TAKT_WORKFLOW_RULES_DIR_PATH,
} from "../../constants/takt-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import { readFileContent } from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { warnWithFallback } from "../../utils/logger.js";
import { assertSafeTaktName, prependTaktExtends } from "../takt-shared.js";
import { RulesyncRule } from "./rulesync-rule.js";
import {
  ToolRule,
  ToolRuleForDeletionParams,
  ToolRuleFromFileParams,
  ToolRuleFromRulesyncRuleParams,
  ToolRuleParams,
  ToolRuleSettablePaths,
  ToolRuleSettablePathsGlobal,
} from "./tool-rule.js";

/**
 * Default facet directory for TAKT rule files.
 *
 * Rulesync rules map to TAKT's `policies/` facet by default. The source
 * frontmatter may redirect a rule to another writable facet via `takt.facet`
 * (`policies`, `output-contracts` or `workflow-rules`); see
 * {@link TAKT_RULE_FACETS}.
 */
export const DEFAULT_TAKT_RULE_DIR = "policies";

/**
 * Writable Takt destinations a rulesync rule may target via `takt.facet`.
 *
 * `policies` is the default. `output-contracts` lets users author Takt's
 * output-structure / report-template facet (which has no dedicated rulesync
 * feature) through the rules feature. Both are plain-Markdown facets that
 * support `{extends:...}` inheritance. `workflow-rules` is not a facet but
 * Takt's workflow-wide rule directory (`.takt/workflows/rules/`, Takt 0.59.0+):
 * a workflow lists the file under `all_steps.rules` and Takt injects it into
 * every agent step's prompt. Other facets (`personas`, `instructions`,
 * `knowledge`) are owned by the subagents, commands, and skills features
 * respectively and are intentionally not selectable here.
 */
const TAKT_RULE_FACETS = ["policies", "output-contracts", "workflow-rules"] as const;

type TaktRuleFacet = (typeof TAKT_RULE_FACETS)[number];

function resolveTaktRuleFacet(facet: unknown): TaktRuleFacet {
  return TAKT_RULE_FACETS.find((candidate) => candidate === facet) ?? DEFAULT_TAKT_RULE_DIR;
}

const TAKT_RULE_FACET_DIR_PATHS: Record<TaktRuleFacet, string> = {
  policies: TAKT_RULES_DIR_PATH,
  "output-contracts": TAKT_OUTPUT_CONTRACTS_DIR_PATH,
  "workflow-rules": TAKT_WORKFLOW_RULES_DIR_PATH,
};

// Mirrors the content checks Takt runs when a workflow loads a workflow-wide
// rule file (`assertAllowedRuleContent` in
// https://github.com/nrslib/takt/blob/main/src/infra/config/loaders/workflowAllStepsRuleResolver.ts):
// a required-output heading or a `{report:...}` / `{report_history:...}`
// reference makes every workflow that lists the file fail to load.
const TAKT_REQUIRED_OUTPUT_HEADING =
  /(?:必須出力（見出しを含める）|Required Output \(include (?:the )?headings\))/iu;
const TAKT_MARKDOWN_HEADING_LINE = /^\s*#{1,6}\s*(.+)$/u;
const TAKT_REQUIRED_OUTPUT_SECTION_TITLE = /^(?:必須出力|Required Outputs?)(?:\s|$|[（(：:])/iu;
const TAKT_REPORT_REFERENCE = /\{(?:report|report_history):[^}]+\}/u;

function containsTaktRequiredOutputSection(content: string): boolean {
  return content.split(/\r?\n/u).some((line) => {
    const title = TAKT_MARKDOWN_HEADING_LINE.exec(line)?.[1];
    if (title === undefined) {
      return false;
    }
    const undecoratedTitle = title
      .replace(/\[([^\]]+)\](?:\([^)]*\)|\[[^\]]*\])?/gu, "$1")
      .replace(/<[^>]*>/gu, "")
      .replace(/[*_~`]/gu, "")
      .trim();
    return TAKT_REQUIRED_OUTPUT_SECTION_TITLE.test(undecoratedTitle);
  });
}

function assertValidTaktWorkflowRuleContent({
  body,
  sourceLabel,
}: {
  body: string;
  sourceLabel: string;
}): void {
  if (TAKT_REQUIRED_OUTPUT_HEADING.test(body) || containsTaktRequiredOutputSection(body)) {
    throw new Error(
      `Invalid takt workflow rule in ${sourceLabel}: a workflow-wide rule file must not contain a required-output heading ("Required Output(s)" / "必須出力"); Takt refuses to load any workflow that lists it.`,
    );
  }
  if (TAKT_REPORT_REFERENCE.test(body)) {
    throw new Error(
      `Invalid takt workflow rule in ${sourceLabel}: a workflow-wide rule file must not contain {report:...} or {report_history:...} references; Takt refuses to load any workflow that lists it.`,
    );
  }
}

export type TaktRuleParams = Omit<ToolRuleParams, "fileContent"> & {
  body: string;
};

/**
 * Rule generator for TAKT (https://github.com/nrslib/takt).
 *
 * TAKT organizes prompts into faceted directories under `.takt/facets/`.
 * Rulesync rules map to TAKT's `policies/` facet by default; the source
 * frontmatter may rename the emitted stem via `takt.name` and redirect the rule
 * to another writable facet via `takt.facet` (`policies`, `output-contracts` or
 * `workflow-rules`). `output-contracts` lets users author Takt's
 * output-structure / report-template facet — which has no dedicated rulesync
 * feature — through the rules feature. `workflow-rules` writes the rule to
 * `.takt/workflows/rules/` as a workflow-wide rule file, which a workflow
 * applies to every agent step once it lists the file under `all_steps.rules`.
 *
 * The emitted files are plain Markdown — frontmatter is always dropped, and
 * the body is written verbatim. Like `takt.name` and `takt.extends`, the
 * `takt.facet` selection is a generate-side authoring control and is not
 * reconstructed on import (Takt facet files carry no frontmatter to recover it
 * from). Import only scans the default `.takt/facets/policies/` facet and yields
 * plain rules; files under `.takt/facets/output-contracts/` and
 * `.takt/workflows/rules/` are not imported.
 */
export class TaktRule extends ToolRule {
  static getSettablePaths({
    global,
  }: {
    global?: boolean;
  } = {}): ToolRuleSettablePaths | ToolRuleSettablePathsGlobal {
    if (global) {
      return {
        root: {
          relativeDirPath: join(TAKT_DIR, join(TAKT_FACETS_SUBDIR, DEFAULT_TAKT_RULE_DIR)),
          relativeFilePath: TAKT_RULE_OVERVIEW_FILE_NAME,
        },
      };
    }
    return {
      nonRoot: {
        relativeDirPath: join(TAKT_DIR, join(TAKT_FACETS_SUBDIR, DEFAULT_TAKT_RULE_DIR)),
      },
    };
  }

  constructor({ body, ...rest }: TaktRuleParams) {
    super({
      ...rest,
      fileContent: body,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    relativeDirPath: overrideDirPath,
  }: ToolRuleFromFileParams): Promise<TaktRule> {
    const dirPath = overrideDirPath ?? TAKT_RULES_DIR_PATH;
    const filePath = join(outputRoot, dirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    // Strip frontmatter when present (TAKT files are plain Markdown by spec, but
    // tolerate stray frontmatter on import for forward-compat).
    const { body } = parseFrontmatter(fileContent, filePath);

    return new TaktRule({
      outputRoot,
      relativeDirPath: dirPath,
      relativeFilePath,
      body: body.trim(),
      validate,
      root: false,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolRuleForDeletionParams): TaktRule {
    return new TaktRule({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      body: "",
      validate: false,
      root: false,
    });
  }

  static fromRulesyncRule({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
  }: ToolRuleFromRulesyncRuleParams): TaktRule {
    const rulesyncFrontmatter = rulesyncRule.getFrontmatter();
    const taktSection = rulesyncFrontmatter.takt;
    const sourceLabel = rulesyncRule.getRelativeFilePath();

    const overrideName = typeof taktSection?.name === "string" ? taktSection.name : undefined;
    const sourceStem = rulesyncRule.getRelativeFilePath().replace(/\.md$/u, "");
    const stem = overrideName ?? sourceStem;
    assertSafeTaktName({ name: stem, featureLabel: "rule", sourceLabel });
    const relativeFilePath = `${stem}.md`;

    const facet = resolveTaktRuleFacet(taktSection?.facet);
    const relativeDirPath = TAKT_RULE_FACET_DIR_PATHS[facet];

    let extendsName = typeof taktSection?.extends === "string" ? taktSection.extends : undefined;
    if (facet === "workflow-rules") {
      assertValidTaktWorkflowRuleContent({ body: rulesyncRule.getBody(), sourceLabel });
      if (extendsName !== undefined && extendsName !== "") {
        // Takt reads a workflow-wide rule file verbatim, without resolving facet
        // inheritance, so the directive would reach every step prompt as text.
        warnWithFallback(
          undefined,
          `Ignoring takt.extends "${extendsName}" on ${sourceLabel}: Takt does not resolve {extends:...} in workflow-wide rule files (takt.facet: workflow-rules).`,
        );
        extendsName = undefined;
      }
    }

    const body = prependTaktExtends({
      extendsName,
      body: rulesyncRule.getBody(),
      featureLabel: "rule",
      sourceLabel,
    });

    return new TaktRule({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      body,
      validate,
      root: false,
    });
  }

  toRulesyncRule(): RulesyncRule {
    return this.toRulesyncRuleDefault();
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }

  protected static override readonly toolTarget = "takt";
}
