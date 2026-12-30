import { quoteForLog } from "../../utils/control-characters.js";
import { displayPath } from "../../utils/file.js";
import { warnOnceWithFallback } from "../../utils/logger.js";
import { quoteGlobsForLog } from "./cursor-style-globs.js";

/**
 * Warns when the glob text of an imported rule holds separators but no glob,
 * such as `applyTo: ","`. The rule is imported without globs, which most
 * targets read as "always loaded", so its scope widens. A missing or blank
 * value declares no scope and is not warned about.
 *
 * `globs` are the globs read from `value` itself, not the scope of the imported
 * rule: a mode such as `trigger: manual` imports none however valid the text is.
 */
export function warnOnImportedGlobsWithoutPattern({
  toolName,
  field,
  value,
  globs,
  filePath,
}: {
  toolName: string;
  field: string;
  value: unknown;
  globs: readonly string[];
  filePath: string;
}): void {
  if (typeof value !== "string" || value.trim() === "" || globs.length > 0) {
    return;
  }
  warnOnceWithFallback(
    undefined,
    `The ${field} value ${quoteGlobsForLog(value)} in ${quoteForLog(displayPath({ filePath }))} contains no glob, so the ${toolName} rule is imported without globs and may apply to every file. Add a glob to keep the rule scoped.`,
  );
}
