import { CLAUDECODE_REVIEW_FILE_NAME } from "../../constants/claudecode-paths.js";
import { isTargetedByTargets, type ToolTarget } from "../../types/tool-targets.js";
import { AggregatedToolCheck, type AggregatedToolCheckConfig } from "./aggregated-tool-check.js";
import { RulesyncCheck } from "./rulesync-check.js";
import { type ToolCheckSettablePaths } from "./tool-check.js";

/**
 * The targets whose reviewers read the one repository-root `REVIEW.md`: Claude
 * Code (the Code Review service and the local `/code-review`) and Kilo Code
 * Reviews.
 */
const ROOT_REVIEW_MD_CHECK_TARGETS = ["claudecode", "kilo"] as const satisfies ToolTarget[];

/** The one file name every {@link RootReviewMdCheck} target reads and writes. */
export const ROOT_REVIEW_MD_FILE_NAME = CLAUDECODE_REVIEW_FILE_NAME;

/**
 * The warning for a hand-written `REVIEW.md`, which these adapters leave alone
 * (the `skip` policy): the root-level name is generic, so other reviewers may
 * read the file too and rulesync cannot rebuild what it would overwrite.
 */
export function rootReviewMdHandWrittenWarning({
  filePath,
  displayName,
  toolTarget,
}: {
  filePath: string;
  displayName: string;
  toolTarget: ToolTarget;
}): string {
  return (
    `${displayName} checks: ${filePath} holds instructions rulesync did not write, so it is ` +
    `left as it is and no checks were generated for ${displayName}. The file is shared by ` +
    `the claudecode and kilo targets, so importing from either is enough: run ` +
    `\`rulesync import --targets ${toolTarget} --features checks\` to bring them into ` +
    `\`.rulesync/checks/\` and then delete the file, so the next generate writes it back ` +
    `from there. Importing alone leaves this file as it is, so it keeps blocking generation ` +
    `until it is gone.`
  );
}

/**
 * The aggregated-check config every root `REVIEW.md` adapter shares; a
 * subclass supplies only its own name and target.
 */
export function rootReviewMdCheckConfig({
  displayName,
  toolTarget,
}: {
  displayName: string;
  toolTarget: ToolTarget;
}): AggregatedToolCheckConfig {
  return {
    displayName,
    toolTarget,
    // The name given to a hand-written file with no marked section.
    fallbackCheckName: "review",
    handWrittenPreamble: "skip",
    handWrittenWarning: rootReviewMdHandWrittenWarning,
  };
}

/**
 * Shared base for the checks adapters that write the repository-root
 * `REVIEW.md` (Claude Code and Kilo Code). A subclass supplies only
 * `getAggregatedCheckConfig`.
 *
 * A check aimed at any of these targets lands in the one shared file, so every
 * such target writes the same set of checks; otherwise generating `claudecode`
 * and `kilo` in turn would leave whichever ran last. This mirrors the two Kiro
 * targets sharing `REVIEW_RULES.yaml`.
 */
export class RootReviewMdCheck extends AggregatedToolCheck {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolCheckSettablePaths {
    return { relativeDirPath: ".", relativeFilePath: ROOT_REVIEW_MD_FILE_NAME };
  }

  static override isTargetedByRulesyncCheck(rulesyncCheck: RulesyncCheck): boolean {
    const targets = rulesyncCheck.getFrontmatter().targets;
    return ROOT_REVIEW_MD_CHECK_TARGETS.some((toolTarget) =>
      isTargetedByTargets({ targets, toolTarget }),
    );
  }
}
