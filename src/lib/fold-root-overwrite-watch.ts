import { isAbsolute, relative, resolve, sep } from "node:path";

import { RulesProcessor } from "../features/rules/rules-processor.js";
import { ToolRule } from "../features/rules/tool-rule.js";
import { AiFile } from "../types/ai-file.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { fileContentsEquivalent } from "../utils/content-equivalence.js";
import { stripControlCharacters } from "../utils/control-characters.js";
import { toPosixPath } from "../utils/file.js";
import type { Logger } from "../utils/logger.js";
import { isWildcardSelection, normalizeRuleFilterName } from "./sources-artifacts.js";

/** One target's take on a rule file, in the order the targets were processed. */
type RuleWrite = {
  target: ToolTarget;
  root: boolean;
  folds: boolean;
  content: string;
  selection: string | undefined;
};

/**
 * Whether a target folds every non-root rule into its root file, i.e. its tool
 * reads the one root file and nothing else.
 */
function foldsIntoRoot({ toolTarget }: { toolTarget: ToolTarget }): boolean {
  return RulesProcessor.getFactory(toolTarget)?.meta.collisionPolicy === "fold";
}

/**
 * Names the root file the way the rest of the run does: relative to the
 * working directory when it lives under it (so `AGENTS.md`, or
 * `packages/app/AGENTS.md` for a second output root), absolute otherwise.
 */
function displayPath({ filePath }: { filePath: string }): string {
  const rel = relative(process.cwd(), filePath);
  // `relative` hands back an absolute path across Windows drives, and a
  // sibling literally named `..x` must not read as "outside".
  const outside = rel === "" || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`);
  return outside ? filePath : toPosixPath(rel);
}

/**
 * Watches for differing rule selections writing the same file and for a
 * later target overwriting a fold target's root file.
 *
 * Several targets write the same root file (`AGENTS.md` above all), and the
 * documented rule is that the last target in config order wins. For a target
 * that files non-root rules in its own directory that is harmless: it keeps the
 * root body either way. A `collisionPolicy: "fold"` target (codexcli and the
 * others whose tool reads only the one root file) has nowhere else to put its
 * non-root rules, so when a sibling that emits the root body alone comes later
 * in config order — `["codexcli", "zoocode"]` — the fold is overwritten and
 * Codex CLI is left with the root rule only, in a diff that reads as a large
 * deletion of `AGENTS.md`. See issue #3022.
 *
 * The overwrite itself is not prevented (last-wins is what the docs promise);
 * it is named, once per root file, together with the reordering that keeps the
 * folded content. `observe` only records what each target would write; the
 * verdict is `report`'s, once every target has been seen, because only the
 * final writer decides what is on disk: with `["codexcli", "zoocode", "pi"]`
 * the fold target `pi` wins the file with every non-root body in it, so nothing
 * is lost and nothing is reported. Files are keyed by their resolved output
 * path, so a project with several output roots is compared root by root
 * however each root was spelled. In `--check` mode nothing is
 * written, but the sentence describes the same outcome of the same config, so
 * it is worded the same.
 */
export function createFoldRootOverwriteWatch({ logger }: { logger: Logger }): {
  observe: (params: { toolTarget: ToolTarget; toolFiles: AiFile[]; include?: string[] }) => void;
  report: () => void;
} {
  const writesByPath = new Map<string, RuleWrite[]>();
  return {
    observe: ({ toolTarget, toolFiles, include }) => {
      const folds = foldsIntoRoot({ toolTarget });
      const names = [...new Set(include?.map(normalizeRuleFilterName))].toSorted();
      const selection =
        include === undefined || isWildcardSelection(names) ? undefined : JSON.stringify(names);
      for (const file of toolFiles) {
        if (!(file instanceof ToolRule)) {
          continue;
        }
        const path = resolve(file.getFilePath());
        const writes = writesByPath.get(path) ?? [];
        writes.push({
          target: toolTarget,
          root: file.isRoot(),
          folds,
          content: file.getFileContent(),
          selection,
        });
        writesByPath.set(path, writes);
      }
    },
    report: () => {
      for (const [path, writes] of writesByPath) {
        const winner = writes.at(-1);
        if (winner === undefined) continue;
        const other = writes.findLast(
          (write) =>
            write.target !== winner.target &&
            write.selection !== winner.selection &&
            !fileContentsEquivalent({
              filePath: path,
              expected: winner.content,
              existing: write.content,
            }),
        );
        const output = stripControlCharacters(displayPath({ filePath: path }));
        const selectionWarning =
          other === undefined
            ? undefined
            : `Targets '${other.target}' and '${winner.target}' generate different rules for ${output}. ` +
              `Align their rules.include selections or generate to separate output roots.`;
        const last = writes.findLast((write) => write.root);
        // The fold target whose content was on disk right before the final
        // writer replaced it. Identical content means the fold had nothing to
        // add (a root rule with no non-root siblings), so nothing is lost.
        const fold =
          last === undefined || last.folds
            ? undefined
            : writes.findLast(
                (write) => write.root && write.folds && write.content !== last.content,
              );
        if (last !== undefined && fold !== undefined) {
          const foldWarning =
            `Target '${last.target}' overwrites ${output}, the file target ` +
            `'${fold.target}' folds every non-root rule into, so '${fold.target}' is left with ` +
            `the root rule only. To keep the folded content, list '${fold.target}' after ` +
            `'${last.target}' (see "Target Order and File Conflicts" in the configuration guide).`;
          logger.warn(selectionWarning ? `${foldWarning} ${selectionWarning}` : foldWarning);
        } else if (selectionWarning !== undefined) {
          logger.warn(selectionWarning);
        }
      }
    },
  };
}
