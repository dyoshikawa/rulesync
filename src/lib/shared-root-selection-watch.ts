import { join, resolve } from "node:path";

import { ToolRule } from "../features/rules/tool-rule.js";
import { AiFile } from "../types/ai-file.js";
import type { RulesyncFile } from "../types/rulesync-file.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { toPosixPath } from "../utils/file.js";
import type { Logger } from "../utils/logger.js";
import { displayPath } from "./fold-root-overwrite-watch.js";

/** One target's rule selection for a root file, in the order the targets were processed. */
type SelectionWrite = {
  target: ToolTarget;
  /** Whether the target sets the `include` rules option. */
  hasInclude: boolean;
  /** The source rules the target resolved. */
  rulesyncFiles: RulesyncFile[];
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
 * `codexcli` and `opencode`, for example) while resolving different rule
 * selections because at least one of them sets the per-target `include` rules
 * option.
 *
 * A shared file holds one selection only: the last target in config order
 * wins, as for any shared file. That is documented, but nothing in the output
 * said so when the targets disagree, so the mismatch went unnoticed. The watch
 * does not change what is written; it names the file, the targets and the
 * winner, once per file. Targets that share a file without any of them setting
 * `include` are not reported: a difference there comes from the rules' own
 * `targets` frontmatter, which has always worked this way.
 *
 * `observe` records what each target resolved; `report` decides once every
 * target has been seen. Files are keyed by their resolved output path, so each
 * output root is compared on its own.
 */
export function createSharedRootSelectionWatch({ logger }: { logger: Logger }): {
  observe: (params: {
    toolTarget: ToolTarget;
    hasInclude: boolean;
    rulesyncFiles: RulesyncFile[];
    toolFiles: AiFile[];
  }) => void;
  report: () => void;
} {
  const writesByPath = new Map<string, SelectionWrite[]>();
  return {
    observe: ({ toolTarget, hasInclude, rulesyncFiles, toolFiles }) => {
      for (const file of toolFiles) {
        if (!(file instanceof ToolRule) || !file.isRoot()) {
          continue;
        }
        const path = resolve(file.getFilePath());
        const writes = writesByPath.get(path) ?? [];
        // A target writes a root file once per run; keep the first entry so a
        // repeated file does not count as a second target.
        if (!writes.some((write) => write.target === toolTarget)) {
          writes.push({ target: toolTarget, hasInclude, rulesyncFiles });
        }
        writesByPath.set(path, writes);
      }
    },
    report: () => {
      for (const [path, writes] of writesByPath) {
        const last = writes.at(-1);
        if (last === undefined || writes.length < 2) {
          continue;
        }
        if (!writes.some((write) => write.hasInclude)) {
          continue;
        }
        // Compared only here, for a shared file a target narrows, so a run
        // without `include` does no extra work.
        const lastKey = selectionKeyOf(last.rulesyncFiles);
        if (writes.every((write) => selectionKeyOf(write.rulesyncFiles) === lastKey)) {
          continue;
        }
        const targets = writes.map((write) => `'${write.target}'`).join(", ");
        logger.warn(
          `Targets ${targets} write ${displayPath({ filePath: path })} but resolve different ` +
            `rule selections through the \`include\` rules option. A shared file holds one ` +
            `selection: '${last.target}' wins as the last target in config order. Give targets ` +
            `that share a file the same \`include\` list (or none); see "Selecting rules per ` +
            `target" in the configuration guide.`,
        );
      }
    },
  };
}
