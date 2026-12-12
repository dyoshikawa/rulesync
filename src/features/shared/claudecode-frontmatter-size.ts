import { quoteForLog } from "../../utils/control-characters.js";
import { stringifyFrontmatter } from "../../utils/frontmatter.js";
import type { Logger } from "../../utils/logger.js";

/**
 * Since v2.1.340, Claude Code does "not load" a skill, command or agent "from a
 * project or plugin" whose frontmatter is over 64 KB. The file is still
 * written, so a user-scope copy keeps loading, but the author hears about it at
 * generate time instead of finding the entry missing from the session.
 *
 * @see https://github.com/anthropics/claude-code/releases/tag/v2.1.340
 */
export const CLAUDECODE_MAX_FRONTMATTER_BYTES = 64 * 1024;

/**
 * The UTF-8 size of the YAML rulesync writes between the `---` fences for this
 * frontmatter, without the fence lines and the newline that ends the block.
 * An empty frontmatter writes no block and measures 0.
 */
export function measureClaudecodeFrontmatterBytes(frontmatter: Record<string, unknown>): number {
  // Serialized the same way the file is written, with an empty body, so the
  // output is exactly `---\n<yaml>\n---\n\n`.
  const match = /^---\n([\s\S]*)\n---\n\n$/.exec(stringifyFrontmatter("", frontmatter));
  return match?.[1] === undefined ? 0 : Buffer.byteLength(match[1], "utf8");
}

/**
 * Warn when the frontmatter rulesync writes for a project or plugin skill,
 * command or agent is over Claude Code's 64 KB load limit. User-scope files
 * (`--global`) are not covered by the limit, so they never warn.
 */
export function warnOnOversizedClaudecodeFrontmatter({
  kind,
  name,
  frontmatter,
  global = false,
  logger,
}: {
  kind: "skill" | "command" | "agent";
  name: string;
  frontmatter: Record<string, unknown>;
  global?: boolean;
  logger?: Logger;
}): void {
  if (global || !logger) return;
  const bytes = measureClaudecodeFrontmatterBytes(frontmatter);
  if (bytes <= CLAUDECODE_MAX_FRONTMATTER_BYTES) return;
  logger.warn(
    `Claude Code ${kind} ${quoteForLog(name)}: its frontmatter is ${bytes} bytes, over the ${CLAUDECODE_MAX_FRONTMATTER_BYTES}-byte limit, ` +
      `so Claude Code (v2.1.340+) does not load it from a project or plugin. It is still written; move the long values into the body to have it load.`,
  );
}
