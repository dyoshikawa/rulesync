import { basename, join } from "node:path";

import {
  COMMANDS_FEATURE_SUBDIR,
  CURATED_COMMANDS_FEATURE_SUBDIR,
} from "../../constants/rulesync-paths.js";
import { caseFoldIdentity } from "../../types/feature-processor.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { listCommandSources, loadCommandSource } from "./command-source-cache.js";

/**
 * Slug used for the per-command `<slug>/SKILL.md` directory when a tool's
 * commands are emitted onto its skills surface (Devin, Warp, Kimi Code,
 * Codex CLI).
 *
 * Letters of any script are kept: replacing them would give `検証` and `設計`
 * the same slug, so one command would overwrite the other. The slug is NFC,
 * which is how Git on macOS commits the directory.
 */
export function commandSlug(relativeFilePath: string): string {
  return basename(relativeFilePath, ".md")
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N}_-]/gu, "-");
}

/**
 * Whether a rulesync command exists whose slug matches `dirName` in any of
 * the configured input roots.
 *
 * `inputRoots[i]` is a source tree itself (e.g. `/repo/.rulesync` or
 * `/repo/.rulesync.local`), so commands live directly under
 * `<sourceTree>/commands/`, or under `<sourceTree>/commands/.curated/` when
 * they were installed from a source. A local command shadows a curated one of
 * the same relative path in its root, as in the commands feature.
 *
 * Used by the skills-surface `isDirOwned` hooks of tools whose commands are
 * emitted as `<slug>/SKILL.md` into the skills tree: a directory matching a
 * current command slug is owned by the commands feature, so the skills
 * feature must neither import it as a skill nor delete it as an orphan
 * skill. Once the command is removed from every source tree's `commands/`
 * directory, the directory stops matching and the skills feature cleans
 * it up as a regular orphan.
 *
 * When `toolTarget` is given, only commands whose `targets` include it (or
 * `*`) count: a command aimed at other tools never reaches this tool's skills
 * tree, so it must not shadow a same-named skill there. Commands that cannot
 * be parsed are skipped, as the commands feature reports them itself.
 *
 * `curatedToolTarget` asks the same of curated commands only, for a tool whose
 * local commands all count. It defaults to `toolTarget`.
 *
 * Names are compared case-insensitively, as in the orphan sweep: on macOS and
 * Windows, `deploy.md` is written into an existing `Deploy/`.
 */
export async function rulesyncCommandSlugExists({
  inputRoots,
  dirName,
  toolTarget,
  curatedToolTarget = toolTarget,
}: {
  inputRoots: readonly string[];
  dirName: string;
  toolTarget?: ToolTarget;
  curatedToolTarget?: ToolTarget;
}): Promise<boolean> {
  // This also normalizes to NFC, as macOS can return a decomposed name (NFD).
  const dirIdentity = caseFoldIdentity(dirName);
  const perRoot = await Promise.all(
    inputRoots.map(async (root) => {
      const localPaths = await listCommandSources(join(root, COMMANDS_FEATURE_SUBDIR));
      const curatedPaths = await listCommandSources(join(root, CURATED_COMMANDS_FEATURE_SUBDIR));
      const localIdentities = new Set(localPaths.map(caseFoldIdentity));
      return [
        ...localPaths.map((relativeFilePath) => ({
          root,
          relativeDirPath: COMMANDS_FEATURE_SUBDIR,
          relativeFilePath,
          requiredTarget: toolTarget,
        })),
        ...curatedPaths
          .filter((relativeFilePath) => !localIdentities.has(caseFoldIdentity(relativeFilePath)))
          .map((relativeFilePath) => ({
            root,
            relativeDirPath: CURATED_COMMANDS_FEATURE_SUBDIR,
            relativeFilePath,
            requiredTarget: curatedToolTarget,
          })),
      ];
    }),
  );
  const matching = perRoot
    .flat()
    .filter(
      ({ relativeFilePath }) =>
        caseFoldIdentity(commandSlug(basename(relativeFilePath))) === dirIdentity,
    );
  if (matching.some(({ requiredTarget }) => requiredTarget === undefined)) {
    return true;
  }

  for (const { root, relativeDirPath, relativeFilePath, requiredTarget } of matching) {
    let targets: readonly string[];
    try {
      const rulesyncCommand = await loadCommandSource({
        outputRoot: root,
        relativeDirPath,
        relativeFilePath,
      });
      targets = rulesyncCommand.getFrontmatter().targets;
    } catch {
      continue;
    }
    if (targets.some((target) => target === "*" || target === requiredTarget)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a rulesync command targeting `toolTarget` is emitted under the skill
 * name `dirName`, where `toSkillName` names a flattened command file for that
 * target. Commands are merged across input roots by relative path with the
 * last root winning, as in the commands feature. Nested commands are flattened
 * before they are named, either to their basename or to their dash-joined path
 * depending on configuration, so both spellings count. A command that cannot be
 * read has no known targets: it counts only with `countUnreadable`, for a
 * caller that would otherwise treat its output as an orphan.
 */
export async function commandSkillNameExists({
  inputRoots,
  dirName,
  toolTarget,
  toSkillName,
  countUnreadable = false,
}: {
  inputRoots: readonly string[];
  dirName: string;
  toolTarget: ToolTarget;
  toSkillName: (relativeFilePath: string) => string;
  countUnreadable?: boolean;
}): Promise<boolean> {
  // macOS can return a directory name decomposed (NFD).
  const normalizedDirName = dirName.normalize("NFC");
  // Curated (`sources`) commands are read before local ones so a local
  // command of the same relative path shadows them, as in the commands feature.
  // Keyed case-insensitively, as the commands feature merges roots.
  const commandsByPath = new Map<
    string,
    { root: string; relativeDirPath: string; relativeFilePath: string }
  >();
  for (const root of inputRoots) {
    for (const relativeDirPath of [CURATED_COMMANDS_FEATURE_SUBDIR, COMMANDS_FEATURE_SUBDIR]) {
      const commandsDirPath = join(root, relativeDirPath);
      for (const relativeFilePath of await listCommandSources(commandsDirPath)) {
        commandsByPath.set(caseFoldIdentity(relativeFilePath), {
          root,
          relativeDirPath,
          relativeFilePath,
        });
      }
    }
  }

  for (const { root, relativeDirPath, relativeFilePath } of commandsByPath.values()) {
    const spellings = [basename(relativeFilePath), relativeFilePath.split("/").join("-")];
    if (!spellings.some((spelling) => toSkillName(spelling) === normalizedDirName)) {
      continue;
    }
    let targets: readonly string[];
    try {
      const rulesyncCommand = await loadCommandSource({
        outputRoot: root,
        relativeDirPath,
        relativeFilePath,
      });
      targets = rulesyncCommand.getFrontmatter().targets ?? ["*"];
    } catch {
      // An unreadable command is reported by the commands feature itself.
      if (countUnreadable) return true;
      continue;
    }
    if (targets.includes("*") || targets.includes(toolTarget)) {
      return true;
    }
  }
  return false;
}
