import { type AggregatedToolCheckConfig } from "./aggregated-tool-check.js";
import { RootReviewMdCheck, rootReviewMdHandWrittenWarning } from "./root-review-md-check.js";

/**
 * Checks adapter for Claude Code's review-only instructions (root `REVIEW.md`).
 *
 * Both the managed Code Review service and the local `/code-review` command
 * (Claude Code v2.1.333 or later) read the repository-root `REVIEW.md` from the
 * default branch as free-form Markdown, so every `.rulesync/checks/*.md`
 * targeting Claude Code collapses into it, one marked section per check (see
 * `aggregated-check-file.ts`). `severity` and `tools` have no equivalent there,
 * and `description` is written only when the check has no body.
 *
 * Project scope only — the reviewer reads the file from the repository and
 * there is no user-level equivalent. Subdirectory `REVIEW.md` files are not
 * generated, because rulesync checks carry no directory placement.
 *
 * The file is the one the `kilo` target writes too; see
 * {@link RootReviewMdCheck} for how the two share it.
 *
 * @see https://code.claude.com/docs/en/code-review-customize
 * @see https://code.claude.com/docs/en/code-review-local
 */
export class ClaudecodeCheck extends RootReviewMdCheck {
  protected static override getAggregatedCheckConfig(): AggregatedToolCheckConfig {
    return {
      displayName: "Claude Code",
      toolTarget: "claudecode",
      // The name given to a hand-written file with no marked section.
      fallbackCheckName: "review",
      handWrittenPreamble: "skip",
      handWrittenWarning: rootReviewMdHandWrittenWarning,
    };
  }
}
