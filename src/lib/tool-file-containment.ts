import { resolve } from "node:path";

import { quoteForLog } from "../utils/control-characters.js";
import { displayPath, resolvedPathEscapesRoot } from "../utils/file.js";
import type { Logger } from "../utils/logger.js";

/**
 * Drop, with a warning naming it, every loaded tool file whose real path lies
 * outside its output root, so that `import` does not copy it into `.rulesync/`
 * and `convert` does not write it into another tool's files.
 *
 * Project scope only. A checkout can commit a link at a path a tool reads
 * (`.claude/rules/key.md -> ~/.ssh/id_ed25519`, or a `CLAUDE.md` or `.mcp.json`
 * pointing elsewhere), and following it would turn the target into an ordinary,
 * commit-ready project file that the MCP server's `get` then returns. A link
 * that stays inside the output root is followed as before. Global scope is left
 * alone: its root is the operator's own home directory, where a dotfiles
 * checkout linked in from elsewhere is a common, deliberate setup.
 *
 * A path that cannot be resolved falls back to its spelling, which reads as an
 * escape when anything on the way resolves out of the root.
 */
export async function dropToolFilesResolvingOutsideRoot<
  T extends { getFilePath(): string; getOutputRoot(): string },
>({
  files,
  global,
  operation,
  logger,
}: {
  files: T[];
  global: boolean;
  operation: "import" | "convert";
  logger: Logger;
}): Promise<T[]> {
  if (global) {
    return files;
  }
  const kept: T[] = [];
  for (const file of files) {
    const filePath = resolve(file.getFilePath());
    const rootPath = resolve(file.getOutputRoot());
    if (await resolvedPathEscapesRoot({ rootPath, targetPath: filePath })) {
      logger.warn(
        `Skipping ${quoteForLog(displayPath({ filePath }))} on ${operation}: it resolves outside ${quoteForLog(displayPath({ filePath: rootPath }))} through a symbolic link, so its content is not copied.`,
      );
      continue;
    }
    kept.push(file);
  }
  return kept;
}
