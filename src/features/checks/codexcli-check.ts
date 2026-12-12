import { join } from "node:path";

import { type RemovalOutcome } from "../../types/ai-file.js";
import { stripControlCharacters } from "../../utils/control-characters.js";
import {
  CODEX_REVIEW_SECTION_END,
  CODEX_REVIEW_SECTION_FILE_NAME,
  CODEX_REVIEW_SECTION_START,
  containsCodexReviewSectionMarker,
  extractCodexReviewSectionBody,
  removeCodexReviewSection,
  renderCodexReviewSection,
  spliceCodexReviewSection,
} from "../shared/codex-review-section.js";
import { renderCheckFile, splitCheckFile } from "./aggregated-check-file.js";
import { checkStem } from "./check-slug.js";
import { RulesyncCheck } from "./rulesync-check.js";
import { SingleFileToolCheck } from "./single-file-tool-check.js";
import {
  type ToolCheckFromRulesyncChecksParams,
  type ToolCheckSettablePaths,
} from "./tool-check.js";

/** Name given to a section whose text is not split into marked checks. */
const FALLBACK_CHECK_NAME = "code-review-rules";

/**
 * Checks adapter for Codex cloud GitHub code review, which follows the
 * `## Code Review Rules` section of the repository-root `AGENTS.md`.
 *
 * `AGENTS.md` is the `rules` feature's file, so this adapter owns only a
 * marked section of it (see `codex-review-section.ts`): generating writes the
 * section into whatever the file holds, the `rules` writer keeps it when it
 * rewrites the file, and removing the last check takes out the section alone.
 * Each check becomes one `###` group inside the section, marked the way the
 * aggregated review files are (`aggregated-check-file.ts`), so import splits
 * the section back into checks. `severity` and `tools` have no equivalent, and
 * `description` is written only when the check has no body.
 *
 * Project scope only — Codex review reads the files in the repository. Nested
 * `AGENTS.md` files, which Codex review also reads for their subtree, are not
 * generated, because rulesync checks carry no directory placement.
 *
 * @see https://learn.chatgpt.com/docs/third-party/github.md
 */
export class CodexcliCheck extends SingleFileToolCheck {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolCheckSettablePaths {
    return { relativeDirPath: ".", relativeFilePath: CODEX_REVIEW_SECTION_FILE_NAME };
  }

  protected static override getDisplayName(): string {
    return "Codex CLI";
  }

  static override isTargetedByRulesyncCheck(rulesyncCheck: RulesyncCheck): boolean {
    return this.isTargetedByRulesyncCheckDefault({ rulesyncCheck, toolTarget: "codexcli" });
  }

  static async fromRulesyncChecks({
    outputRoot = process.cwd(),
    rulesyncChecks,
    global = false,
    logger,
  }: ToolCheckFromRulesyncChecksParams): Promise<CodexcliCheck[]> {
    // A check whose text holds one of the section's marker lines would end the
    // section early on the next read, cutting off the checks after it — and
    // the cut-off text would then be left in the rules-owned part of the file.
    const writable = rulesyncChecks.filter((rulesyncCheck) => {
      const text = `${rulesyncCheck.getBody()}\n${rulesyncCheck.getFrontmatter().description ?? ""}`;
      if (!containsCodexReviewSectionMarker(text)) {
        return true;
      }
      logger?.warn(
        `Codex CLI checks: skipped ${stripControlCharacters(checkStem(rulesyncCheck))}, because it ` +
          `holds a line that is one of the markers of the AGENTS.md review section ` +
          `(${CODEX_REVIEW_SECTION_START} / ${CODEX_REVIEW_SECTION_END}).`,
      );
      return false;
    });
    if (writable.length === 0) {
      // No section to write. A stale one from an earlier generate is removed by
      // the processor's deletion pass, which takes out only the section.
      return [];
    }

    const { relativeDirPath, relativeFilePath } = this.getSingleFilePaths({ global });
    return [
      new CodexcliCheck({
        outputRoot,
        relativeDirPath,
        relativeFilePath,
        fileContent: renderCodexReviewSection(renderCheckFile(writable, { headingLevel: 3 })),
        global,
      }),
    ];
  }

  /**
   * The file content is the section alone; the write keeps everything else
   * the file holds — the rules-owned text around it — and puts the section in
   * place of an earlier copy, or at the end. `generate --check` compares the
   * same composed content, so the rest of the file is not reported as drift.
   */
  override composeWrittenContent({
    existingContent,
    generatedContent,
  }: {
    existingContent: string | null;
    generatedContent: string;
  }): string {
    return spliceCodexReviewSection({ existingContent, section: generatedContent });
  }

  override keepsContentOnRemoval(): boolean {
    return true;
  }

  /**
   * Removing the last check takes out the section and nothing else: the rest
   * of `AGENTS.md` is the rules feature's or the user's. A file left with
   * nothing else is deleted, and a file without the section is not touched.
   */
  override composeContentAfterRemoval({
    existingContent,
  }: {
    existingContent: string;
  }): RemovalOutcome {
    const rest = removeCodexReviewSection(existingContent);
    if (rest === undefined) {
      return { action: "keep" };
    }
    if (rest.trim() === "") {
      return { action: "delete" };
    }
    return { action: "rewrite", content: rest };
  }

  toRulesyncCheck(): RulesyncCheck {
    const first = this.toRulesyncChecks()[0];
    if (!first) {
      throw new Error(
        `No Codex review section found in ${join(this.getRelativeDirPath(), this.getRelativeFilePath())}.`,
      );
    }
    return first;
  }

  /**
   * Only the marked section is read: the rest of `AGENTS.md` is rules, and a
   * hand-written `## Code Review Rules` section outside the markers is left to
   * the rules import, which keeps it in the root rule.
   */
  override toRulesyncChecks(): RulesyncCheck[] {
    const body = extractCodexReviewSectionBody(this.getFileContent());
    if (body === undefined || body.length === 0) {
      return [];
    }
    return splitCheckFile({
      fileContent: body,
      fallbackName: FALLBACK_CHECK_NAME,
      headingLevel: 3,
    });
  }
}
