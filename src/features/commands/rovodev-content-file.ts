import { basename, dirname, join, posix, relative, resolve } from "node:path";

import {
  fileExists,
  pathEscapesRoot,
  realpathOfNearestExisting,
  toPosixPath,
} from "../../utils/file.js";
import { isRecord } from "../../utils/type-guards.js";

/**
 * `entry` with a `content_file` that names a file under `prompts/` in another
 * way (an absolute path, a `../` detour, `Prompts/` on a case-insensitive file
 * system) spelled relative to `prompts.yml`, as Rulesync writes it, so it is
 * not taken for an external file. Only the folder is resolved: a link outside
 * `prompts/` to a file inside it stays the external entry it is, and so does an
 * entry whose file is there and is not one of `generatedContentFiles`: it still
 * works.
 */
export async function relativizeContentFile({
  entry,
  manifestDir,
  generatedContentFiles,
}: {
  entry: unknown;
  manifestDir: string;
  generatedContentFiles: ReadonlySet<string>;
}): Promise<unknown> {
  if (
    !isRecord(entry) ||
    typeof entry.content_file !== "string" ||
    entry.content_file.trim() === ""
  ) {
    return entry;
  }
  const promptsDir = resolve(manifestDir, "prompts");
  const contentFile = resolve(manifestDir, entry.content_file.trim());
  let contentDirInPrompts = relative(promptsDir, dirname(contentFile));
  const isInsideAsSpelled = !pathEscapesRoot(contentDirInPrompts);
  if (
    isInsideAsSpelled &&
    posix.normalize(toPosixPath(entry.content_file.trim())).startsWith("prompts/")
  ) {
    return entry;
  }
  if (!isInsideAsSpelled) {
    try {
      contentDirInPrompts = relative(
        realpathOfNearestExisting(promptsDir),
        realpathOfNearestExisting(dirname(contentFile)),
      );
    } catch {
      return entry;
    }
  }
  if (pathEscapesRoot(contentDirInPrompts)) {
    return entry;
  }
  const relativeContentFile = toPosixPath(
    join("prompts", contentDirInPrompts, basename(contentFile)),
  );
  return generatedContentFiles.has(relativeContentFile) || !(await fileExists(contentFile))
    ? { ...entry, content_file: relativeContentFile }
    : entry;
}
