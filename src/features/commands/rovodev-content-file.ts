import { basename, dirname, join, relative, resolve } from "node:path";

import { pathEscapesRoot, realpathOfNearestExisting, toPosixPath } from "../../utils/file.js";
import { isRecord } from "../../utils/type-guards.js";

/**
 * `entry` with a `content_file` that names a file under `prompts/` in another
 * way (an absolute path, `Prompts/` on a case-insensitive file system) spelled
 * relative to `prompts.yml`, as Rulesync writes it, so it is not taken for an
 * external file. Only the folder is resolved: a link outside `prompts/` to a
 * file inside it stays the external entry it is.
 */
export function relativizeContentFile({
  entry,
  manifestDir,
}: {
  entry: unknown;
  manifestDir: string;
}): unknown {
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
  if (pathEscapesRoot(contentDirInPrompts)) {
    try {
      contentDirInPrompts = relative(
        realpathOfNearestExisting(promptsDir),
        realpathOfNearestExisting(dirname(contentFile)),
      );
    } catch {
      return entry;
    }
  }
  return pathEscapesRoot(contentDirInPrompts)
    ? entry
    : {
        ...entry,
        content_file: toPosixPath(join("prompts", contentDirInPrompts, basename(contentFile))),
      };
}
