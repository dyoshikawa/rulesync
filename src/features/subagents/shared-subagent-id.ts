import { quoteForLog } from "../../utils/control-characters.js";
import type { Logger } from "../../utils/logger.js";

/**
 * Warn when two subagents get one id (or one file named after it) in a tool
 * whose ids allow fewer characters than file names do: `a b.md` and `a_b.md`
 * both become `a_b`.
 *
 * Only a warning: a suffix on one of them would make its id depend on whether
 * the other subagent exists, and rules, permissions and scripts refer to ids.
 *
 * `describe` gets both file names quoted, in the order the tool file is written.
 */
export function warnAboutSharedSubagentIds({
  subagents,
  describe,
  logger,
}: {
  subagents: readonly { id: string; path: string }[];
  describe: (params: { id: string; earlier: string; later: string }) => string;
  logger: Logger | undefined;
}): void {
  const pathById = new Map<string, string>();
  for (const { id, path } of subagents) {
    const earlier = pathById.get(id);
    pathById.set(id, path);
    if (earlier === undefined) continue;
    logger?.warn(describe({ id, earlier: quoteForLog(earlier), later: quoteForLog(path) }));
  }
}
