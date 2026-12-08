import { type AggregatedToolCheckConfig } from "./aggregated-tool-check.js";
import { RootReviewMdCheck, rootReviewMdHandWrittenWarning } from "./root-review-md-check.js";

/**
 * Checks adapter for Kilo Code Reviews' repository guidance (root `REVIEW.md`).
 *
 * The Kilo review agent reads one plain-Markdown file at the repository root
 * (from the PR/MR base branch, once "Use REVIEW.md" is enabled in the Kilo web
 * app), so every `.rulesync/checks/*.md` targeting Kilo collapses into it via
 * the `fromRulesyncChecks` on the aggregated base, with each check
 * written as a marked section (see `aggregated-check-file.ts` for the marker
 * convention).
 *
 * The reviewer reads the file as free prose, so a check's `severity` and
 * `tools` have no equivalent there: they are not written and do not come back
 * on import. Neither does `description` whenever the check also has a body.
 *
 * Project scope only — the reviewer reads the file from the repository and
 * there is no user-level equivalent.
 *
 * A root-level `REVIEW.md` is a generic name other reviewers read too (Claude
 * Code's reviewer shares it; see {@link RootReviewMdCheck}), so unlike Cursor
 * Bugbot's tool-specific `.cursor/BUGBOT.md` a hand-written file here is left
 * untouched (the `skip` policy) rather than replaced.
 *
 * @see https://kilo.ai/docs/automate/code-reviews
 */
export class KiloCheck extends RootReviewMdCheck {
  protected static override getAggregatedCheckConfig(): AggregatedToolCheckConfig {
    return {
      displayName: "Kilo Code",
      toolTarget: "kilo",
      // The name given to a hand-written file with no marked section.
      fallbackCheckName: "review",
      handWrittenPreamble: "skip",
      handWrittenWarning: rootReviewMdHandWrittenWarning,
    };
  }
}
