import { lstat, readdir } from "node:fs/promises";
import { basename, join } from "node:path";

import {
  CODEXCLI_OPENAI_YAML_FILE_NAME,
  CODEXCLI_SIDECAR_DIR_NAME,
} from "../../constants/codexcli-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import {
  COMMANDS_FEATURE_SUBDIR,
  CURATED_COMMANDS_FEATURE_SUBDIR,
} from "../../constants/rulesync-paths.js";
import { caseFoldIdentity } from "../../types/feature-processor.js";
import type { FlattenedCommandNaming } from "../../types/features.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import {
  isFileNotFoundError,
  isSameFileOnDisk,
  listDirectoryEntryNames,
  readFileContentOrNull,
} from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { getPreviewWrite } from "../../utils/preview-write-overlay.js";
import { isReadRefused } from "../../utils/read-confinement.js";
import {
  type EffectiveCommand,
  listCommandSources,
  loadCommandSource,
  rememberEffectiveCommands,
} from "./command-source-cache.js";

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
export async function listEffectiveCommands(
  inputRoots: readonly string[],
): Promise<readonly EffectiveCommand[]> {
  return await rememberEffectiveCommands({
    inputRoots,
    load: async () => {
      const commandsByPath = new Map<string, EffectiveCommand>();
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
    },
  });
}

/** A rulesync command an ownership check matched with a skill directory. */
export type MatchingCommand = {
  filePath: string;
  /** What a target writes below the frontmatter, or `undefined` when the command could not be read. */
  bodies: readonly string[] | undefined;
  /**
   * The directory has the name the command would get under the other
   * `flattenedCommandNaming`. The command does not own it for that.
   */
  byOtherNaming?: true;
};

/**
 * Called by the ownership checks for each command that matches the directory.
 * A check may still answer that the directory is a skill, for example because a
 * rulesync skill of the same name takes precedence over the command.
 */
export type OnCommandMatch = (command: MatchingCommand) => void;

/**
 * Whether `dirName` and `skillName`, which differ only in case, are certain to
 * be two directories of `skillsDirPath`: on a case-insensitive file system
 * (macOS, Windows) both names lead to one, the command's own output. Both must
 * be listed, as such a file system may give each name an inode of its own.
 * Without a directory of the exact name, or when that cannot be told, the
 * answer is `false`, which protects `dirName`.
 */
async function isSeparateDirectory({
  skillsDirPath,
  dirName,
  skillName,
}: {
  skillsDirPath: string;
  dirName: string;
  skillName: string;
}): Promise<boolean> {
  const exactDirPath = join(skillsDirPath, skillName);
  const isSameFile = await isSameFileOnDisk({
    existingPath: join(skillsDirPath, dirName),
    otherPath: exactDirPath,
  });
  if (isSameFile !== false) {
    return false;
  }
  const exactStats = await lstat(exactDirPath).catch(() => undefined);
  if (exactStats !== undefined) {
    const listedNames = await listDirectoryEntryNames(skillsDirPath);
    return (
      exactStats.isDirectory() && listedNames.includes(dirName) && listedNames.includes(skillName)
    );
  }
  // Nothing has the exact name, so the file system tells the two apart. A
  // preview that would write the command there would create the directory.
  return typeof getPreviewWrite(join(exactDirPath, SKILL_FILE_NAME)) === "string";
}

/**
 * Whether a rulesync command targeting `toolTarget` has the slug `dirName`,
 * among the commands left after merging the input roots.
 *
 * Used by the skills-surface `isDirOwned` hooks of tools whose commands are
 * emitted as `<slug>/SKILL.md` into the skills tree `skillsDirPath` (Devin,
 * Warp, Kimi Code): a directory matching a current command slug is owned by
 * the commands feature, so the skills feature must neither import it as a
 * skill nor delete it as an orphan skill. It stops matching when no effective
 * command claims the slug, for example when a later root overrides the command
 * with different targets.
 *
 * Only commands whose `targets` include `toolTarget` (or `*`) count: a command
 * aimed at other tools never reaches this tool's skills tree, so it must not
 * shadow a same-named skill there. A command that cannot be read has no known
 * targets and counts for every tool, as `--delete` would otherwise remove what
 * it was generated into. The commands feature reports it.
 *
 * Names are compared case-insensitively: on macOS and Windows, `deploy.md` is
 * written into an existing `Deploy/`. Where `deploy/` is a directory of its
 * own, `Deploy/` is not the command's.
 *
 * A nested command counts under the name `flattenedCommandNaming` gives it. One
 * whose other name is `dirName` is only reported to `onCommandMatch`.
 */
export async function rulesyncCommandSlugExists(params: {
  inputRoots: readonly string[];
  skillsDirPath: string;
  dirName: string;
  toolTarget: ToolTarget;
  flattenedCommandNaming: FlattenedCommandNaming;
  onCommandMatch?: OnCommandMatch;
}): Promise<boolean> {
  return await commandSkillNameExists({
    ...params,
    toSkillName: commandSlug,
    countUnreadable: true,
  });
}

type SkillNames = Record<FlattenedCommandNaming, string>;

const skillNamesByNamer = new WeakMap<
  (relativeFilePath: string) => string,
  WeakMap<EffectiveCommand, SkillNames>
>();

/** The skill names of `command` under either flattening, computed once per command object. */
function skillNamesOf({
  command,
  toSkillName,
}: {
  command: EffectiveCommand;
  toSkillName: (relativeFilePath: string) => string;
}): SkillNames {
  const namesByCommand = skillNamesByNamer.get(toSkillName) ?? new WeakMap();
  skillNamesByNamer.set(toSkillName, namesByCommand);
  const known = namesByCommand.get(command);
  if (known !== undefined) return known;
  const names = {
    basename: toSkillName(basename(command.relativeFilePath)),
    path: toSkillName(command.relativeFilePath.split("/").join("-")),
  };
  namesByCommand.set(command, names);
  return names;
}

/**
 * Whether a rulesync command targeting `toolTarget` is emitted under the skill
 * name `dirName`, where `toSkillName` names a flattened command file for that
 * target. Input roots are merged as in the commands feature. Nested commands
 * are flattened before they are named, either to their basename or to their
 * dash-joined path depending on configuration, so both spellings count unless
 * `flattenedCommandNaming` tells which one is written. A command that cannot be
 * read has no known targets: it counts only with
 * `countUnreadable`, for a caller that would otherwise treat its output as an
 * orphan. Import uses the same checks and can also skip a matching directory.
 *
 * With `skillsDirPath`, the skills tree `dirName` is in, a name that differs
 * only in case counts too, unless it is certain to be another directory than
 * the command's.
 */
export async function commandSkillNameExists({
  inputRoots,
  dirName,
  toolTarget,
  toSkillName,
  countUnreadable = false,
  skillsDirPath,
  flattenedCommandNaming,
  onCommandMatch,
}: {
  inputRoots: readonly string[];
  dirName: string;
  toolTarget: ToolTarget;
  toSkillName: (relativeFilePath: string) => string;
  countUnreadable?: boolean;
  skillsDirPath?: string;
  flattenedCommandNaming?: FlattenedCommandNaming;
  onCommandMatch?: OnCommandMatch;
}): Promise<boolean> {
  // macOS can return a directory name decomposed (NFD).
  const normalizedDirName = dirName.normalize("NFC");
  const dirIdentity = caseFoldIdentity(dirName);
  const isNameOfDir = async (skillName: string): Promise<boolean> =>
    skillName === normalizedDirName ||
    (skillsDirPath !== undefined &&
      caseFoldIdentity(skillName) === dirIdentity &&
      !(await isSeparateDirectory({ skillsDirPath, dirName, skillName })));

  let exists = false;
  for (const command of await listEffectiveCommands(inputRoots)) {
    const { root, relativeDirPath, relativeFilePath } = command;
    const names = skillNamesOf({ command, toSkillName });
    const isOwner =
      flattenedCommandNaming === undefined
        ? (await isNameOfDir(names.basename)) || (await isNameOfDir(names.path))
        : await isNameOfDir(names[flattenedCommandNaming]);
    if (!isOwner) {
      const isOtherName =
        flattenedCommandNaming !== undefined &&
        onCommandMatch !== undefined &&
        (await isNameOfDir(names[flattenedCommandNaming === "path" ? "basename" : "path"]));
      if (!isOtherName) continue;
    }
    // An unreadable command is reported by the commands feature itself.
    const rulesyncCommand = await loadCommandSource({
      outputRoot: root,
      relativeDirPath,
      relativeFilePath,
    }).catch(() => undefined);
    if (rulesyncCommand === undefined) {
      if (!countUnreadable) continue;
    } else {
      const targets = rulesyncCommand.getFrontmatter().targets ?? ["*"];
      if (!targets.includes("*") && !targets.includes(toolTarget)) continue;
    }
    exists ||= isOwner;
    if (onCommandMatch === undefined) break;
    onCommandMatch({
      filePath: join(root, relativeDirPath, relativeFilePath),
      bodies: rulesyncCommand && [rulesyncCommand.getBody()],
      ...(!isOwner && { byOtherNaming: true }),
    });
  }
  return exists;
}

/**
 * Whether the skill directory holds nothing but what one of `commands` is
 * written as: the body of the command in its `SKILL.md`, beside at most the
 * `agents/openai.yaml` of a Codex CLI command. The frontmatter is not compared,
 * as each target writes its own. Hidden entries are left out, and an empty
 * directory counts, since there is nothing in it to lose. What cannot be read
 * may be anything, so it does not count.
 */
export async function holdsOnlyCommandOutput({
  skillDirPath,
  commands,
}: {
  skillDirPath: string;
  commands: readonly MatchingCommand[];
}): Promise<boolean> {
  const listVisible = async (dirPath: string): Promise<string[]> => {
    // The read confinement reports what it refuses.
    if (await isReadRefused(dirPath)) return [];
    let names: string[];
    try {
      names = await readdir(dirPath);
    } catch (error) {
      if (isFileNotFoundError(error)) return [];
      throw error;
    }
    return names.filter((name) => !name.startsWith("."));
  };
  const comparable = (body: string): string => body.replaceAll("\r\n", "\n").trim();

  try {
    const entries = await listVisible(skillDirPath);
    if (entries.length === 0) {
      return true;
    }
    for (const entry of entries) {
      if (entry === SKILL_FILE_NAME) continue;
      if (entry !== CODEXCLI_SIDECAR_DIR_NAME) return false;
      const sidecarEntries = await listVisible(join(skillDirPath, entry));
      if (sidecarEntries.some((name) => name !== CODEXCLI_OPENAI_YAML_FILE_NAME)) return false;
    }
    const content = await readFileContentOrNull(join(skillDirPath, SKILL_FILE_NAME));
    if (content === null) return false;
    const skillBody = comparable(parseFrontmatter(content).body);
    return commands.some(({ bodies }) => bodies?.some((body) => comparable(body) === skillBody));
  } catch {
    // Unreadable, or malformed and so not what a command writes.
    return false;
  }
}
