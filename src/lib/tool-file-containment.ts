import { join, resolve } from "node:path";

import { RULESYNC_RELATIVE_DIR_PATH } from "../constants/rulesync-paths.js";
import type { Feature } from "../types/features.js";
import { ToolFile } from "../types/tool-file.js";
import { quoteForLog } from "../utils/control-characters.js";
import { displayPath } from "../utils/file.js";
import type { Logger } from "../utils/logger.js";
import { withReadConfinement } from "../utils/read-confinement.js";
import { type RecordedReads, withRecordedReads } from "../utils/read-recorder.js";
import { withLoadedFeature } from "../utils/tool-load-failure.js";

/**
 * Load a tool's files or skill directories for `import` or `convert`, reading
 * nothing that a symbolic link leads out of the tool's output root.
 *
 * Project scope only. A checkout can commit a link at any path a loader reads
 * (`.claude/rules/key.md -> ~/.ssh/id_ed25519`, a `CLAUDE.md` or `.mcp.json`
 * pointing elsewhere, a prompt file beside an agent, a legacy fallback a
 * loader tries when the current file is missing, a skill's supporting file),
 * and following it would turn the target into an ordinary, commit-ready
 * project file that the MCP server's `get` then returns. Every read of the
 * load is therefore confined (see `read-confinement.ts`): such a path is
 * reported and then reads as missing, before anything is read from it. A link
 * that stays inside the output root is followed as before, and the rulesync
 * sources, which some loaders consult to tell their own output apart, are not
 * judged. Global scope is left alone: its root is the
 * operator's own home directory, where a dotfiles checkout linked in from
 * elsewhere is a common, deliberate setup.
 *
 * A loaded file whose own path was refused is dropped as well: a loader that
 * answers a missing file with default content would otherwise have that
 * default replace the rulesync source. So is a blank config file, at every scope.
 */
export async function loadInsideOutputRoot<T>({
  outputRoot,
  global,
  feature,
  operation,
  logger,
  load,
}: {
  outputRoot: string;
  global: boolean;
  /** The feature the files are loaded for, named when one of them would not load. */
  feature: Feature;
  operation: "import" | "convert";
  logger: Logger;
  load: () => Promise<T[]>;
}): Promise<T[]> {
  const loadNonBlank = async (): Promise<T[]> => {
    const { result, reads } = await withRecordedReads(() => withLoadedFeature({ feature, load }));
    const items = result.filter((item) => !isBlankConfig({ item, reads }));
    for (const item of items) {
      // The hooks and permissions adapters parse the content only when they convert it.
      if (
        isToolFile(item) &&
        JSON_FILE_PATTERN.test(item.getFilePath()) &&
        item.getFileContent().trim() === ""
      ) {
        item.setFileContent("{}");
      }
    }
    return items;
  };
  if (global) {
    return await loadNonBlank();
  }
  const { result, refusedPaths } = await withReadConfinement({
    rootPath: outputRoot,
    // The processors `import` and `convert` create are given no input roots,
    // so the sources they consult are the ones in the working directory. An
    // output root inside that tree stays confined (see `withReadConfinement`).
    exemptPaths: [join(process.cwd(), RULESYNC_RELATIVE_DIR_PATH)],
    onRefused: ({ filePath, realPath, rootPath }) => {
      const reason =
        realPath === undefined
          ? "it cannot be resolved to a real path"
          : `it resolves outside ${quoteForLog(displayPath({ filePath: rootPath }))} through a symbolic link`;
      logger.warn(
        `Not reading ${quoteForLog(displayPath({ filePath }))} on ${operation}: ${reason}, so its content is not ${operation === "import" ? "imported" : "converted"}.`,
      );
    },
    operation: loadNonBlank,
  });
  if (refusedPaths.size === 0) {
    return result;
  }
  return result.filter(
    (item) => !(isToolFile(item) && refusedPaths.has(resolve(item.getFilePath()))),
  );
}

/**
 * Whether `item` was loaded from a structured config file that is blank. There is
 * nothing to import from one: some parsers would refuse it, and others read it as an
 * empty document, which would then replace the rulesync source. An item is kept when
 * the loader read anything else, since many adapters hold what a second file states
 * (a provider, a restriction) beside the content of the first.
 */
function isBlankConfig({ item, reads }: { item: unknown; reads: RecordedReads }): boolean {
  return (
    isToolFile(item) &&
    CONFIG_FILE_PATTERN.test(item.getFilePath()) &&
    [...reads.keys()].some((filePath) => resolve(filePath) === resolve(item.getFilePath())) &&
    [...reads.values()].every(({ isBlank }) => isBlank)
  );
}

const JSON_FILE_PATTERN = /\.json[c5]?$/;
const CONFIG_FILE_PATTERN = /\.(?:jsonc?|json5|toml|ya?ml)$/;

function isToolFile(item: unknown): item is ToolFile {
  return item instanceof ToolFile;
}
