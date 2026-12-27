import { quoteForLog } from "../../utils/control-characters.js";
import type { Logger } from "../../utils/logger.js";

/**
 * Warn when subagents get one id (or one file named after it) in a tool whose
 * ids allow fewer characters than file names do: `a b.md` and `a_b.md` both
 * become `a_b`. Each shared id gets one warning, however many subagents share it.
 *
 * Only a warning: a suffix on one of them would make its id depend on whether
 * the other subagent exists, and rules, permissions and scripts refer to ids.
 *
 * `describe` gets the quoted file names in the order the tool file is written,
 * as one list (`names`), and the one written last (`last`).
 */
export function warnAboutSharedSubagentIds({
  subagents,
  describe,
  logger,
}: {
  subagents: readonly { id: string; path: string }[];
  describe: (params: { id: string; names: string; last: string }) => string;
  logger: Logger | undefined;
}): void {
  const pathsById = new Map<string, string[]>();
  for (const { id, path } of subagents) {
    const paths = pathsById.get(id) ?? [];
    paths.push(quoteForLog(path));
    pathsById.set(id, paths);
  }
  for (const [id, paths] of pathsById) {
    const last = paths.at(-1);
    if (last === undefined || paths.length < 2) continue;
    logger?.warn(describe({ id, names: `${paths.slice(0, -1).join(", ")} and ${last}`, last }));
  }
}
