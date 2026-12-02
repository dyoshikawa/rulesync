import { quoteForLog } from "../../utils/control-characters.js";
import type { Logger } from "../../utils/logger.js";

/**
 * Skill and command names Claude Code reserves for itself in some setups. Since
 * v2.1.332, `computer-use` is "a reserved skill name on Macs with computer use
 * on: your own skill or command of that name stops loading, and a start-up
 * notice says to rename it". The file is still written, since it loads
 * everywhere else, but the author hears about it at generate time.
 *
 * Plugin skills and commands are namespaced (`plugin:name`), so the
 * `claudecode-plugin` target does not warn.
 *
 * @see https://github.com/anthropics/claude-code/releases/tag/v2.1.332
 */
const CLAUDECODE_RESERVED_NAMES: ReadonlyMap<string, string> = new Map([
  ["computer-use", "on Macs with computer use turned on (Claude Code v2.1.332+)"],
]);

export function warnOnClaudecodeReservedName({
  kind,
  names,
  logger,
}: {
  kind: "skill" | "command";
  /** Every name the skill or command is known by (directory, file or frontmatter name). */
  names: ReadonlyArray<string | undefined>;
  logger?: Logger;
}): void {
  const reserved = new Set(
    names.filter(
      (name): name is string => name !== undefined && CLAUDECODE_RESERVED_NAMES.has(name),
    ),
  );
  for (const name of reserved) {
    logger?.warn(
      `Claude Code ${kind} ${quoteForLog(name)}: Claude Code reserves this name ${CLAUDECODE_RESERVED_NAMES.get(name)}, ` +
        `so your own ${kind} of that name stops loading there. It is still written; rename it to have it load everywhere.`,
    );
  }
}
