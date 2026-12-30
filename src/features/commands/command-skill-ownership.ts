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
 * The rulesync commands left after merging the input roots, as in the commands
 * feature: by case-folded relative path, a local command replaces a curated
 * (`sources`) one of the same root, and a later root replaces an earlier one.
 *
 * `inputRoots[i]` is a source tree itself (e.g. `/repo/.rulesync` or
 * `/repo/.rulesync.local`), so commands live directly under
 * `<sourceTree>/commands/`, or under `<sourceTree>/commands/.curated/` when
 * they were installed from a source.
 */
export async function listEffectiveCommands(inputRoots: readonly string[]) {
  const commandsByPath = new Map<
    string,
    { root: string; relativeDirPath: string; relativeFilePath: string }
  >();
  for (const root of inputRoots) {
    // Curated commands come first, so that a local one replaces them.
    for (const relativeDirPath of [CURATED_COMMANDS_FEATURE_SUBDIR, COMMANDS_FEATURE_SUBDIR]) {
      for (const relativeFilePath of await listCommandSources(join(root, relativeDirPath))) {
        commandsByPath.set(caseFoldIdentity(relativeFilePath), {
          root,
          relativeDirPath,
          relativeFilePath,
        });
      }
    }
  }
  return [...commandsByPath.values()];
}

/**
 * Whether a rulesync command exists whose slug matches `dirName`, among the
 * commands left after merging the input roots.
 *
 * Used by the skills-surface `isDirOwned` hooks of tools whose commands are
 * emitted as `<slug>/SKILL.md` into the skills tree: a directory matching a
 * current command slug is owned by the commands feature, so the skills
 * feature must neither import it as a skill nor delete it as an orphan
 * skill. It stops matching when no effective command claims the slug, for
 * example when a later root overrides the command with different targets.
 *
 * When `toolTarget` is given, only commands whose `targets` include it (or
 * `*`) count: a command aimed at other tools never reaches this tool's skills
 * tree, so it must not shadow a same-named skill there. A command that cannot
 * be read has no known targets and counts for every tool, as `--delete` would
 * otherwise remove what it was generated into. The commands feature reports it.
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
  const matching = (await listEffectiveCommands(inputRoots))
    .filter(
      ({ relativeFilePath }) => caseFoldIdentity(commandSlug(relativeFilePath)) === dirIdentity,
    )
    .map((command) => ({
      ...command,
      requiredTarget:
        command.relativeDirPath === CURATED_COMMANDS_FEATURE_SUBDIR
          ? curatedToolTarget
          : toolTarget,
    }));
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
      return true;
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
 * target. Input roots are merged as in the commands feature. Nested commands
 * are flattened before they are named, either to their basename or to their
 * dash-joined path depending on configuration, so both spellings count. A
 * command that cannot be read has no known targets: it counts only with
 * `countUnreadable`, for a caller that would otherwise treat its output as an
 * orphan. Import uses the same checks and can also skip a matching directory.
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

  for (const { root, relativeDirPath, relativeFilePath } of await listEffectiveCommands(
    inputRoots,
  )) {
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
