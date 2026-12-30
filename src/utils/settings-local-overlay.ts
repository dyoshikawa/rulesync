import { join } from "node:path";

import { formatError } from "./error.js";
import { readFileContentOrNull } from "./file.js";
import { blankBom } from "./jsonc.js";
import { type Logger, warnOnceWithFallback } from "./logger.js";
import { quoteValueForWarning } from "./quote-value.js";
import { isPlainObject } from "./type-guards.js";

/**
 * Read a tool's base settings file and, when the sibling machine-local
 * overrides file exists, apply it on top before returning the merged JSON
 * string.
 *
 * Several tools layer a personal, uncommitted settings file over the committed
 * one — AugmentCode's `.augment/settings.local.json`, Factory Droid's
 * `.factory/settings.local.json` — and rulesync reads the pair on **import** so
 * it does not model permissions or hooks the tool does not actually enforce.
 * The generate direction is unaffected: rulesync writes the base file alone,
 * because a machine-local override is not the team's to publish.
 *
 * What differs per tool is only how the two tiers combine, so `merge` is the
 * caller's: it receives two plain objects and returns the effective settings.
 * A merge implementation is responsible for skipping prototype-pollution keys
 * coming from the local file.
 *
 * Whatever the local file contributes is named in a warning, because the
 * import's own output — `.rulesync/permissions.jsonc` and friends — is
 * committed: a value personal to one machine becomes the team's on the next
 * generate unless someone takes it out first. Keys the caller lists in
 * `sensitiveKeys` are called out a second time, since those decide what the
 * tool may run rather than how it looks. The warning is emitted once per run,
 * however many features read the same pair of files.
 *
 * Returns `null` when neither file exists and no `baseFallbackContent` is
 * given, so callers can tell "no settings at this scope" apart from empty ones.
 */
export async function readSettingsWithLocalOverlay({
  outputRoot,
  relativeDirPath,
  baseFileName,
  localFileName,
  toolLabel,
  baseFallbackContent,
  sensitiveKeys = [],
  quiet = false,
  parse = JSON.parse,
  prepareLocal = (local) => local,
  merge,
  logger,
}: {
  outputRoot: string;
  relativeDirPath: string;
  baseFileName: string;
  localFileName: string;
  /** Names the tool in parse errors, e.g. `"Factory Droid"`. */
  toolLabel: string;
  /**
   * Top-level keys that govern what the tool is allowed to do — sandboxing,
   * autonomy, hooks it executes. One of these coming from a machine-local file
   * is worth a sentence of its own in the warning; the rest are named anyway.
   */
  sensitiveKeys?: readonly string[];
  /**
   * Read without saying anything. For a caller that may throw the result away —
   * warning about a file whose values were then discarded describes something
   * that did not happen. Omitting `logger` does not do this: the warning falls
   * back to the shared logger, and it would spend the once-per-run token that
   * the caller's own read needs.
   */
  quiet?: boolean;
  /**
   * How the tool parses the pair on disk; strict `JSON.parse` unless the tool
   * documents something else (AugmentCode's files are JSON with Comments). It
   * receives one file's content, without a leading byte order mark, and throws the bare reason on failure — this
   * helper adds the tool label and path — and returns whatever it parsed; a
   * root that is not a plain object is refused here.
   */
  parse?: (content: string) => unknown;
  /**
   * Drops what an import must not take from the machine-local file, before it
   * is merged and before the warning names what it contributed.
   */
  prepareLocal?: (local: Record<string, unknown>) => Record<string, unknown>;
  /** Stands in for a missing base file; omit to get `null` instead. */
  baseFallbackContent?: string;
  /**
   * Receives the warning naming what the machine-local file contributed; the
   * shared fallback logger does when it is omitted.
   */
  logger?: Logger;
  merge: (base: Record<string, unknown>, local: Record<string, unknown>) => Record<string, unknown>;
}): Promise<string | null> {
  const baseContent =
    (await readFileContentOrNull(join(outputRoot, relativeDirPath, baseFileName))) ??
    baseFallbackContent ??
    null;

  const localContent = await readFileContentOrNull(
    join(outputRoot, relativeDirPath, localFileName),
  );
  if (localContent === null) {
    return baseContent;
  }

  const configPath = join(relativeDirPath, localFileName);
  let localParsed: unknown;
  try {
    localParsed = parse(blankBom(localContent));
  } catch (error) {
    throw new Error(
      `Failed to parse ${toolLabel} settings at ${configPath}: ${formatError(error)}`,
      {
        cause: error,
      },
    );
  }
  // `isPlainObject` (not `isRecord`) rejects class instances for
  // prototype-pollution hardening. A `parse` that already refuses a non-object
  // root never reaches this branch; it stays for the strict-JSON default.
  if (!isPlainObject(localParsed)) {
    throw new Error(
      `Failed to parse ${toolLabel} settings at ${configPath}: expected a JSON object`,
    );
  }

  const local = prepareLocal(localParsed);

  let baseParsed: Record<string, unknown> = {};
  if (baseContent !== null) {
    let parsed: unknown;
    try {
      parsed = parse(blankBom(baseContent));
    } catch (error) {
      // Some adapters read a blank file as an empty document, which would drop
      // what the local file states without a word.
      if (baseContent.trim() === "") {
        const basePath = join(relativeDirPath, baseFileName);
        throw new Error(
          `Failed to parse ${toolLabel} settings at ${basePath}: ${formatError(error)}`,
          { cause: error },
        );
      }
      // The base file is malformed. Leave it to the adapter's own (schema-aware)
      // parse to surface a descriptive error; returning the raw base content
      // here preserves the pre-existing error path and message.
      return baseContent;
    }
    // Same reasoning for a base that parses but is not an object: merging onto
    // `{}` would silently discard it and hand the caller a file it never wrote.
    if (!isPlainObject(parsed)) {
      return baseContent;
    }
    baseParsed = parsed;
  }

  if (!quiet) {
    warnAboutLocalKeys({ localParsed: local, configPath, toolLabel, sensitiveKeys, logger });
  }

  return JSON.stringify(merge(baseParsed, local), null, 2);
}

/** Quotes a name read off disk, the way every other such name is logged. */
function quoteKey(key: string): string {
  // Bounded as well as quoted: the count below caps how many keys are named,
  // but one multi-kilobyte key would otherwise crowd out the sentence that
  // says what to do about them.
  return quoteValueForWarning(key);
}

/**
 * How many keys the warning names before it stops counting.
 *
 * The keys come from a file rulesync did not write, and the warning now travels
 * into `--json` documents and MCP results as well as onto a console. A settings
 * file with hundreds of top-level keys is unusual but not impossible, and the
 * point of the sentence is to make the reader open the file — naming the first
 * few does that as well as naming all of them.
 */
const MAX_LISTED_KEYS = 20;

function listKeys(keys: readonly string[]): string {
  const named = keys.slice(0, MAX_LISTED_KEYS).map(quoteKey).join(", ");
  const rest = keys.length - MAX_LISTED_KEYS;
  return rest > 0 ? `${named} and ${rest} more` : named;
}

/**
 * Name the settings the machine-local file contributed, so nobody publishes one
 * by accident. The keys are the user's own, so they are quoted and stripped of
 * control characters like every other name read off disk.
 *
 * A `sensitiveKeys` hit gets a sentence of its own: relaxing a guardrail for
 * one machine — a sandbox switched off, a hook only that machine should run —
 * reads as an ordinary key in a list, but publishing it hands the relaxed value
 * to everyone on the next generate.
 *
 * Once per run: one `import` reads the same pair of files once per feature —
 * permissions, hooks and MCP all go through here — and the warning describes
 * the file rather than the feature, so it would otherwise repeat verbatim.
 */
function warnAboutLocalKeys({
  localParsed,
  configPath,
  toolLabel,
  sensitiveKeys,
  logger,
}: {
  localParsed: Record<string, unknown>;
  configPath: string;
  toolLabel: string;
  sensitiveKeys: readonly string[];
  logger?: Logger;
}): void {
  const keys = Object.keys(localParsed);
  if (keys.length === 0) {
    return;
  }
  const flagged = keys.filter((key) => sensitiveKeys.includes(key));
  const guardrailSentence =
    flagged.length === 0
      ? ""
      : ` ${listKeys(flagged)} ${flagged.length === 1 ? "decides" : "decide"} what ` +
        `${toolLabel} is allowed to do, so a value meant for one machine would become the ` +
        `team's guardrail.`;
  warnOnceWithFallback(
    logger,
    `${toolLabel}: ${configPath} is a machine-local overrides file, and importing read ` +
      `${listKeys(keys)} from it. Whatever an import takes from there lands in ` +
      `files rulesync commits, so check the imported files and remove anything personal to ` +
      `this machine before sharing them.${guardrailSentence}`,
  );
}
