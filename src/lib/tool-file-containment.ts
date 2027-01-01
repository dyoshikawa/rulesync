import { basename, extname, join, resolve } from "node:path";

import { createScanner } from "jsonc-parser";

import { OPENCLAW_CONFIG_FILE_NAME } from "../constants/openclaw-paths.js";
import { RULESYNC_RELATIVE_DIR_PATH } from "../constants/rulesync-paths.js";
import type { Feature } from "../types/features.js";
import { ToolFile } from "../types/tool-file.js";
import { quoteForLog } from "../utils/control-characters.js";
import { displayPath, readFileContentOrNull } from "../utils/file.js";
import { blankBom } from "../utils/jsonc.js";
import type { Logger } from "../utils/logger.js";
import { withReadConfinement } from "../utils/read-confinement.js";
import {
  getRecordedReads,
  holdsOnlyBlankConfigs,
  withRecordedReads,
} from "../utils/read-recorder.js";
import {
  reportToolLoadError,
  withLoadedFeature,
  withReportedLoadError,
} from "../utils/tool-load-failure.js";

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
 * default replace the rulesync source. At every scope, a load that reads only
 * blank config files gives nothing, and one that throws gives nothing and is
 * reported as a load failure of the run.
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
    const message = `Failed to ${operation} ${feature}`;
    const { result, reads, passedOver } = await withRecordedReads(() =>
      withLoadedFeature({
        feature,
        load: () =>
          withReportedLoadError({
            feature,
            message,
            logger,
            operation: async () => {
              const items = await load();
              if (feature !== "mcp") return items;

              const kept: T[] = [];
              for (const item of items) {
                if (isToolFile(item)) {
                  const filePath = item.getFilePath();
                  if (hasNonObjectMcpRoot(filePath)) {
                    reportToolLoadError({
                      logger,
                      message,
                      reason: "Expected a JSON object",
                      filePath,
                    });
                    continue;
                  }
                }
                kept.push(item);
              }
              return kept;
            },
          }),
      }),
    );
    // Some adapters read a blank file as an empty document, which would then
    // replace the rulesync source.
    if (!holdsOnlyBlankConfigs(reads)) return result;
    const blank = listPaths([...reads.keys()]);
    const unread = await keepNonBlank([...passedOver].filter((filePath) => !reads.has(filePath)));
    logger.warn(
      `Nothing to ${operation} for ${feature}: ${blank} ${reads.size === 1 ? "is" : "are"} blank.` +
        (unread.length > 0
          ? ` ${listPaths(unread)} ${unread.length === 1 ? "was" : "were"} not read, because ${blank} takes precedence; remove the blank file to ${operation} the other one.`
          : ""),
    );
    return [];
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
 * Whether the JSON or JSONC file an MCP reader has loaded holds something else
 * than an object. Its content is taken from the record of the load, because a
 * reader may turn such a file into one without servers. The first token decides,
 * so this does not depend on how deep the document goes. An empty or
 * comment-only file has none and is left to the reader.
 */
function hasNonObjectMcpRoot(filePath: string): boolean {
  // JSON5, whose reader refuses another root itself.
  if (basename(filePath) === OPENCLAW_CONFIG_FILE_NAME) return false;
  const extension = extname(filePath).toLowerCase();
  if (extension !== ".json" && extension !== ".jsonc") return false;
  const read = [...getRecordedReads()].find(([path]) => resolve(path) === resolve(filePath));
  const content = blankBom(read?.[1].content ?? "");
  const scanner = createScanner(content, true);
  scanner.scan();
  const start = scanner.getTokenOffset();
  const token = content.slice(start, start + scanner.getTokenLength());
  return token !== "" && token !== "{";
}

const listPaths = (filePaths: readonly string[]): string =>
  filePaths.map((filePath) => quoteForLog(displayPath({ filePath }))).join(", ");

/** The files among `filePaths` that are there and hold something, or cannot be read. */
async function keepNonBlank(filePaths: readonly string[]): Promise<string[]> {
  const contents = await Promise.all(
    filePaths.map(async (filePath) => ({
      filePath,
      content: await readFileContentOrNull(filePath).catch(() => "unreadable"),
    })),
  );
  return contents.flatMap(({ filePath, content }) =>
    content === null || content.trim() === "" ? [] : [filePath],
  );
}

function isToolFile(item: unknown): item is ToolFile {
  return item instanceof ToolFile;
}
