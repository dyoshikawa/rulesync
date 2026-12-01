import { join, resolve } from "node:path";

import { RulesyncRule } from "../features/rules/rulesync-rule.js";
import { ToolRule } from "../features/rules/tool-rule.js";
import { AiFile } from "../types/ai-file.js";
import type { RulesyncFile } from "../types/rulesync-file.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { toPosixPath } from "../utils/file.js";
import type { Logger } from "../utils/logger.js";
import { displayPath } from "./fold-root-overwrite-watch.js";

/** One target's take on a root file, in the order the targets were processed. */
type SelectionWrite = {
  target: ToolTarget;
  /**
   * Whether the target's `include` rules option left a rule out. Read only in
   * `report`, for a shared file whose contents differ.
   */
  includeNarrowed: () => boolean;
  /** The source rules the target resolved. */
  rulesyncFiles: RulesyncFile[];
  /**
   * The `localRoot` body the target appended to the root file
   * (`append-to-root`), if any. Read only in `foldedNothing`.
   */
  appendedLocalRootBody: () => string | undefined;
  /** What the target writes to the root file. */
  content: string;
};

const selectionKeyOf = (rulesyncFiles: RulesyncFile[]): string =>
  [
    ...new Set(
      rulesyncFiles.map((file) =>
        toPosixPath(join(file.getRelativeDirPath(), file.getRelativeFilePath())),
      ),
    ),
  ]
    .toSorted()
    .join("\n");

/**
 * Watches for targets that write the same root rule file (`AGENTS.md` for
 * `codexcli` and `opencode`, for example) with different contents because at
 * least one of them narrows its rules through the per-target `include` rules
 * option.
 *
 * A shared file holds one target's output only: the last target in config
 * order wins, as for any shared file. That is documented, but nothing in the
 * output said so when the targets disagree. The watch does not change what is
 * written; it names the file, the targets and the winner, once per file.
 *
 * It stays quiet when the file would be the same whoever writes it: many
 * targets keep non-root rules in their own directories, so a different
 * selection of non-root rules does not change the shared root file. It also
 * stays quiet when no sharing target's `include` actually leaves a rule out
 * (`["*"]`, a list naming every rule, or no option): a difference there comes
 * from the rules' own `targets` frontmatter, which has always worked this way.
 *
 * When a fold target's content is overwritten and that fold target folded at
 * least one non-root rule into it, the folded rules are lost because of the
 * target order: the fold-root overwrite warning names it with the reordering
 * that fixes it, and this watch skips the file (`skipPaths`), so each file
 * gets one warning. Only a fold target that folded nothing (its `include`
 * left it the root rule alone, and any `localRoot` body it appended is still in
 * the final file) is handed to this watch (`foldedNothing`).
 *
 * `observe` records what each target resolved and writes; `report` decides
 * once every target has been seen. Files are keyed by their resolved output
 * path, so each output root is compared on its own.
 */
export function createSharedRootSelectionWatch({ logger }: { logger: Logger }): {
  observe: (params: {
    toolTarget: ToolTarget;
    includeNarrowed: () => boolean;
    rulesyncFiles: RulesyncFile[];
    toolFiles: AiFile[];
    /** Defaults to none appended. */
    appendedLocalRootBody?: () => string | undefined;
  }) => void;
  /**
   * Whether `target` had nothing beyond the root rule to lose in the root file
   * at `path`, i.e. a fold target had nothing to fold into it: it resolved no
   * non-root rule, and a `localRoot` body it appended is still in the content
   * of the file's last writer.
   */
  foldedNothing: (params: { path: string; target: ToolTarget }) => boolean;
  /** `skipPaths`: resolved paths another warning already explains. */
  report: (params?: { skipPaths?: ReadonlySet<string> }) => void;
} {
  const writesByPath = new Map<string, SelectionWrite[]>();
  return {
    observe: ({
      toolTarget,
      includeNarrowed,
      rulesyncFiles,
      toolFiles,
      appendedLocalRootBody = () => undefined,
    }) => {
      for (const file of toolFiles) {
        if (!(file instanceof ToolRule) || !file.isRoot()) {
          continue;
        }
        const path = resolve(file.getFilePath());
        const writes = writesByPath.get(path) ?? [];
        // A target writes a root file once per run; keep the first entry so a
        // repeated file does not count as a second target.
        if (!writes.some((write) => write.target === toolTarget)) {
          writes.push({
            target: toolTarget,
            includeNarrowed,
            rulesyncFiles,
            appendedLocalRootBody,
            content: file.getFileContent(),
          });
        }
        writesByPath.set(path, writes);
      }
    },
    foldedNothing: ({ path, target }) => {
      const write = writesByPath.get(path)?.find((entry) => entry.target === target);
      // A `localRoot` body appended to this file (`append-to-root`) is folded
      // content, lost when the file's last writer does not carry it too (a
      // writer that keeps it in its own local file). Written to the fold
      // target's own local file, it is not part of this one.
      const localRootBody = write?.appendedLocalRootBody()?.trim();
      const last = writesByPath.get(path)?.at(-1);
      if (localRootBody && last !== undefined && !last.content.includes(localRootBody)) {
        return false;
      }
      return (
        write !== undefined &&
        write.rulesyncFiles.every(
          (file) =>
            file instanceof RulesyncRule &&
            (file.getFrontmatter().root === true || file.getFrontmatter().localRoot === true),
        )
      );
    },
    report: ({ skipPaths } = {}) => {
      for (const [path, writes] of writesByPath) {
        if (skipPaths?.has(path)) {
          continue;
        }
        const last = writes.at(-1);
        if (last === undefined || writes.length < 2) {
          continue;
        }
        // Identical contents mean nothing is lost whoever wins.
        if (writes.every((write) => write.content === last.content)) {
          continue;
        }
        if (!writes.some((write) => write.includeNarrowed())) {
          continue;
        }
        const lastKey = selectionKeyOf(last.rulesyncFiles);
        if (writes.every((write) => selectionKeyOf(write.rulesyncFiles) === lastKey)) {
          continue;
        }
        const targets = writes.map((write) => `'${write.target}'`).join(", ");
        logger.warn(
          `Targets ${targets} write ${displayPath({ filePath: path })} with different contents, ` +
            `and the \`include\` rules option narrows the rule selection of at least one of them. ` +
            `A shared file holds one target's output: '${last.target}' wins as the last target in config ` +
            `order. Give targets that share a file the same \`include\` list (or none); see ` +
            `"Selecting rules per target" in the configuration guide.`,
        );
      }
    },
  };
}
