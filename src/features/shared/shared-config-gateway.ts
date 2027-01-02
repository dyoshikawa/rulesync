import { dump } from "js-yaml";
import {
  getNodeValue,
  parse as parseJsonc,
  type ParseError as JsoncParseError,
  parseTree,
  printParseErrorCode,
} from "jsonc-parser";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { CLAUDECODE_SETTINGS_SCHEMA_URL } from "../../constants/claudecode-paths.js";
import { CODEXCLI_OVERRIDE_KEYS } from "../../constants/codexcli-paths.js";
import { PI_MODELS_SCHEMA_URL } from "../../constants/pi-paths.js";
import {
  TAKT_WORKFLOW_MCP_SERVERS_KEY,
  TAKT_WORKFLOW_OVERRIDES_KEY,
} from "../../constants/takt-paths.js";
import { THEIA_MCP_SERVERS_KEY } from "../../constants/theia-paths.js";
import type { ClaudeSettingsJson } from "../../types/claude-settings.js";
import type { Feature } from "../../types/features.js";
import { uniq } from "../../utils/array.js";
import { type BoundedWalk, createBoundedWalk } from "../../utils/bounded-walk.js";
import { structuredValuesEquivalent } from "../../utils/content-equivalence.js";
import { quoteForLog, stripControlCharacters } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { parseJson5 } from "../../utils/json5.js";
import { blankBom, isBlankJsonc } from "../../utils/jsonc.js";
import { type Logger, warnOnceWithFallback } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject } from "../../utils/type-guards.js";
import { loadYaml } from "../../utils/yaml.js";
import {
  applyJsoncObjectEdits,
  countJsoncEdits,
  detectJsoncFormattingOptions,
  JSONC_EDIT_BUDGET_BYTES,
  JSONC_EDIT_WRITTEN_BYTES,
  uneditableKeyOf,
} from "./jsonc-object-edit.js";

/**
 * Single gateway for the shared config files that several rulesync features
 * read-modify-write (`.claude/settings.json`, `.hermes/config.yaml`,
 * `.takt/config.yaml`, `opencode.json`, ...). It unifies the three concerns
 * that used to be scattered across per-file helper modules
 * (claudecode-settings-gateway / hermes-config / takt-config / opencode-config):
 *
 * 1. **Format codecs** — parsing and serializing YAML/JSON/JSONC with one
 *    empty-file rule and one prototype-pollution hardening pass.
 * 2. **Conflict policies** — the named merge semantics a feature can declare
 *    (`replace-owned-keys`, `deep-merge`), implemented once instead of being
 *    re-spelled per tool (the takt `provider_options` sibling-clobber and the
 *    hermes-class merge bugs were re-implementations going subtly wrong).
 * 3. **Ownership declarations** — {@link SHARED_CONFIG_OWNERSHIP} states, per
 *    file and per feature, which keys the feature owns and which policy
 *    resolves conflicts. {@link applySharedConfigPatch} executes the declared
 *    policy, and rejects writes outside the declared ownership.
 *
 * The cross-feature *order* in which these writers run is derived from the
 * registry in `src/lib/shared-file-derive.ts` (`SHARED_WRITE_FEATURE_ORDER`),
 * and the no-data-loss contract is enforced end-to-end by
 * `src/lib/shared-file-contract.test.ts`.
 */

// ---------------------------------------------------------------------------
// Format codecs
// ---------------------------------------------------------------------------

// `json5` reads JSON5 (unquoted keys, single quotes, comments, ...). A new
// file is written as JSON, which is valid JSON5; an existing file that is also
// valid JSONC is edited in place like a `jsonc` one, so its comments survive,
// and any other existing file is refused (`Json5EditRefusedError`) rather than
// rewritten whole.
type SharedConfigFormat = "yaml" | "json" | "jsonc" | "json5" | "toml";

export type SharedConfigDocument = Record<string, unknown>;

/**
 * How {@link parseSharedConfig} treats a syntactically valid document whose
 * root is not a mapping: coerce it to `{}` (tolerant readers) or throw
 * (writers that would otherwise silently discard the user's file).
 */
type SharedConfigInvalidRootPolicy = "coerce-empty" | "error";

/**
 * How {@link parseSharedConfig} treats JSONC syntax errors: `tolerate` keeps
 * jsonc-parser's best-effort recovery,
 * `error` refuses to read-modify-write a file it could not fully parse
 * (fail-closed, so a partial parse can't silently drop user content on the
 * write-back).
 */
type SharedConfigJsoncParseErrorsPolicy = "tolerate" | "error";

/**
 * Upper bound on the number of values a shared config document may expand
 * to once every YAML alias is written out. Real config files hold a few
 * hundred values at most; even a large MCP server catalog stays orders of
 * magnitude below the limit.
 */
export const MAX_SHARED_CONFIG_VALUES = 100_000;

/**
 * Upper bound on the total character count of the string leaves and keys a
 * shared config document may expand to. The value budget bounds how many
 * values are visited, but one long string aliased thousands of times fits
 * that budget while the duplicated output balloons; charging every visited
 * string's length separately bounds the output regardless of alias count.
 */
export const MAX_SHARED_CONFIG_STRING_CHARS = 4_000_000;

/**
 * Upper bound on how many containers deep a shared config document may nest.
 * A chain of aliases that each wrap the previous one is deep rather than
 * wide, so it overflows the call stack long before either budget above
 * trips; capping depth well below that point keeps the failure a clear error.
 * The same bounds apply to JSON, JSONC and TOML files, which have no aliases
 * to amplify them but share the walk.
 */
export const MAX_SHARED_CONFIG_DEPTH = 64;

/**
 * Rebuild a parsed document without its prototype-pollution keys.
 *
 * Every object is rebuilt, not just the ones that are already plain: a literal
 * `"__proto__"` is assigned with `obj[key] = value` by `jsonc-parser`, which
 * *replaces the containing object's prototype* instead of adding a key. Such
 * an object is no longer a plain object, and the injected value is reachable
 * through it by plain property access while `Object.keys` and `JSON.stringify`
 * show nothing — so leaving it as it came out of the parser would both hide a
 * server or permission the file does not state and, at the root, cost the
 * whole document (see {@link parseSharedConfig}). Rebuilding gives every
 * object `Object.prototype` back and drops the injected value with the key.
 *
 * Dates are the one object the YAML and TOML parsers produce that is not a
 * mapping, so they are passed through rather than flattened into `{}`.
 *
 * The rebuild is bounded, because a YAML alias makes one parsed container
 * reachable from many keys and every alias is copied out independently (the
 * writers dump with `noRefs: true`, so memoizing here would only move the
 * blowup into serialization). A small "alias bomb" of nested anchors would
 * otherwise cost exponential time and memory, and a self-referencing anchor
 * would recurse until the stack overflowed — both reachable from a config
 * file committed to a cloned repository. The walk therefore charges every
 * value against {@link MAX_SHARED_CONFIG_VALUES}, every string and key
 * against {@link MAX_SHARED_CONFIG_STRING_CHARS}, caps nesting at
 * {@link MAX_SHARED_CONFIG_DEPTH}, and refuses a reference back to an
 * ancestor outright, each with a clear error instead of a hang or a crash.
 */
function sanitizeSharedConfigValue(value: unknown): unknown {
  return sanitizeSharedConfigValueBounded(
    value,
    createBoundedWalk({
      subject: "Shared config",
      limits: {
        maxValues: MAX_SHARED_CONFIG_VALUES,
        maxStringChars: MAX_SHARED_CONFIG_STRING_CHARS,
        maxDepth: MAX_SHARED_CONFIG_DEPTH,
      },
    }),
  );
}

/**
 * Refuse a container that is already on the descent path. Unlike the
 * frontmatter cleaner, which drops such a cycle and keeps the rest of the
 * document, a shared config file is refused outright: silently dropping part
 * of a user's settings file would let a later write-back persist the loss.
 */
function enterSharedConfigContainer(walk: BoundedWalk, container: object): void {
  if (walk.isAncestor(container)) {
    throw new Error(
      "Shared config contains a value that refers back to itself (a circular YAML alias); refusing to process it",
    );
  }
  walk.enter(container);
}

function sanitizeSharedConfigValueBounded(value: unknown, walk: BoundedWalk): unknown {
  if (typeof value === "string") {
    walk.chargeValue(value.length);
    return value;
  }
  walk.chargeValue();
  if (Array.isArray(value)) {
    enterSharedConfigContainer(walk, value);
    const items = value.map((item) => sanitizeSharedConfigValueBounded(item, walk));
    walk.leave(value);
    return items;
  }
  if (value === null || typeof value !== "object" || value instanceof Date) {
    return value;
  }
  enterSharedConfigContainer(walk, value);
  const result: SharedConfigDocument = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    // A mapping key can itself be an alias, so it is charged like a string
    // leaf; the value under a dropped pollution key is still walked so the
    // key cannot hide an unbudgeted alias chain.
    walk.chargeChars(key.length);
    const sanitized = sanitizeSharedConfigValueBounded(nested, walk);
    if (isPrototypePollutionKey(key)) continue;
    result[key] = sanitized;
  }
  walk.leave(value);
  return result;
}

/**
 * Parse a shared config file into a plain document: an empty/whitespace file
 * (or a JSONC one with only comments, or a YAML one with an empty document) is `{}`, prototype-pollution keys are dropped recursively, and a non-mapping
 * root follows `invalidRootPolicy`. Syntax errors are wrapped with the file
 * path when one is given. A leading byte order mark is accepted in every format;
 * whether it stays in the file is up to {@link serializeSharedConfig}.
 */
export function parseSharedConfig({
  format,
  fileContent,
  filePath,
  invalidRootPolicy = "coerce-empty",
  jsoncParseErrors = "tolerate",
}: {
  format: SharedConfigFormat;
  fileContent: string;
  filePath?: string | undefined;
  invalidRootPolicy?: SharedConfigInvalidRootPolicy;
  jsoncParseErrors?: SharedConfigJsoncParseErrorsPolicy;
}): SharedConfigDocument {
  if (fileContent.trim() === "") {
    return {};
  }

  const at = filePath === undefined ? "" : ` at ${filePath}`;
  let parsed: unknown;
  try {
    if (format === "yaml") {
      parsed = loadYaml(fileContent);
    } else if (format === "toml") {
      parsed = parseToml(fileContent);
    } else if (format === "json") {
      parsed = JSON.parse(blankBom(fileContent));
    } else if (format === "json5") {
      parsed = parseJson5(fileContent);
    } else if (jsoncParseErrors === "error") {
      const errors: JsoncParseError[] = [];
      parsed = parseJsonc(blankBom(fileContent), errors, {
        allowTrailingComma: true,
        // Only comments: as empty as a whitespace-only file.
        allowEmptyContent: true,
      });
      if (errors.length > 0) {
        const details = errors
          .map((error) => `${printParseErrorCode(error.error)} at offset ${error.offset}`)
          .join(", ");
        throw new Error(details);
      }
    } else {
      parsed = parseJsonc(blankBom(fileContent));
    }
  } catch (error) {
    throw new Error(`Failed to parse shared config${at}: ${formatError(error)}`, { cause: error });
  }

  // YAML reads a document with no content, such as a lone `---`, as null, so
  // there null is an empty file rather than a wrong root.
  if (
    parsed === undefined ||
    (parsed === null && (format === "yaml" || invalidRootPolicy !== "error"))
  ) {
    return {};
  }
  // Sanitized before the root is judged, not after: a root-level `__proto__`
  // leaves the parser holding an object whose prototype is the injected value,
  // which `isPlainObject` rejects — and coercing that to `{}` would throw away
  // every setting the file visibly states next to it.
  let sanitized: unknown;
  try {
    sanitized = sanitizeSharedConfigValue(parsed);
  } catch (error) {
    // An alias bomb or circular alias is refused by the sanitizer rather than
    // the parser, but it is still the file that is at fault, so it carries the
    // same path prefix as a syntax error.
    throw new Error(`Failed to parse shared config${at}: ${formatError(error)}`, { cause: error });
  }
  if (!isPlainObject(sanitized)) {
    if (invalidRootPolicy === "error") {
      // Carries the bare reason as `cause` like the syntax-error path above, so
      // a caller that re-prefixes the message with its own file label can
      // report the reason alone instead of nesting two prefixes.
      const reason = new Error("expected a mapping at the root");
      throw new Error(`Failed to parse shared config${at}: ${reason.message}`, { cause: reason });
    }
    return {};
  }
  return sanitized;
}

/**
 * Serialize a shared config document. YAML output always ends with exactly one
 * newline; JSON output matches the 2-space `JSON.stringify` shape the JSON
 * writers have always emitted (no trailing newline); TOML output matches the
 * `smol-toml` `stringify` shape the TOML writers have always emitted.
 */
export function stringifySharedConfig({
  format,
  document,
}: {
  format: SharedConfigFormat;
  document: SharedConfigDocument;
}): string {
  if (format === "yaml") {
    return dump(document, { noRefs: true, sortKeys: false }).trimEnd() + "\n";
  }
  if (format === "toml") {
    return stringifyToml(document);
  }
  return JSON.stringify(document, null, 2);
}

/**
 * Serialize a document back over the file it was parsed from.
 *
 * For every format but JSONC this is {@link stringifySharedConfig}: those
 * files carry no comments, so re-serializing loses nothing. A JSONC file does
 * carry comments — `.vscode/settings.json` and `opencode.json` are hand-edited
 * far more often than they are generated — and re-serializing would delete
 * every one of them, along with the author's blank lines and key order. So a
 * JSONC document is written back as a set of edits against the existing text:
 * regions the merge did not change stay byte-identical, and a regeneration
 * that changes nothing leaves the file untouched. That includes a leading byte
 * order mark, which stays in a file edited in place; a file written whole is
 * written without one.
 *
 * The whole-document writer is still used when there is nothing to preserve or
 * nothing to edit against:
 *
 * - an empty (or whitespace-only) file, which has no comments to keep, or one
 *   with only comments, which stay above the document;
 * - a file that does not parse, or whose root is not an object — editing it
 *   would mean guessing at the author's intent, and the callers that reach
 *   here have already decided (via `invalidRootPolicy`) that such a file is
 *   replaced;
 * - a file stating the same key twice, or using `__proto__`, `constructor` or
 *   `prototype` as a key (see {@link uneditableKeyOf});
 * - a file so large, with so much of it changing, that editing it key by key
 *   would take longer than a user would wait (see
 *   {@link JSONC_EDIT_BUDGET_BYTES}), or changed keys that write more new text
 *   between them than re-indenting can afford (see
 *   {@link JSONC_EDIT_WRITTEN_BYTES});
 * - a file the editor itself refuses, which it answers with an exception
 *   rather than a result.
 *
 * Every one of those fallbacks except the empty file is reported once per run
 * through `logger` (or the fallback logger when none is given): the author's
 * comments are what the edit path exists to keep, and a `generate` that drops
 * them should say so rather than let the loss show up in the next diff.
 * `filePath` names the file in that warning; callers that know it should pass
 * it, since the once-per-run token is the message itself and two nameless
 * files would share one.
 *
 * `leadingKeys` names the root keys that go in front of every other property
 * when the edit path inserts them (the whole-document writer keeps the order
 * `document` states, so the caller places them there itself). A key the file
 * already has stays where the file put it.
 *
 * `orderedKeys` names the root keys whose objects' key order carries meaning
 * (see {@link SharedConfigFileDeclaration.orderedKeys}): the edit path writes
 * them in `document`'s order rather than the file's.
 */
export function serializeSharedConfig({
  format,
  document,
  existingContent,
  leadingKeys = [],
  orderedKeys = [],
  filePath,
  logger,
}: {
  format: SharedConfigFormat;
  document: SharedConfigDocument;
  existingContent: string;
  leadingKeys?: readonly string[];
  orderedKeys?: readonly string[];
  filePath?: string | undefined;
  logger?: Logger | undefined;
}): string {
  const whole = stringifySharedConfig({ format, document });
  if ((format !== "jsonc" && format !== "json5") || existingContent.trim() === "") {
    return whole;
  }
  if (format === "jsonc" && isBlankJsonc(existingContent)) {
    // Only comments: no object to edit, but the comments can stay above it.
    return `${existingContent.trimEnd()}\n${whole}`;
  }

  const wholeBecause = (reason: string): string => {
    if (format === "json5") {
      // A JSON5 file is never rewritten whole: JSON output would drop its
      // comments and turn JSON5-only values (`Infinity`, `NaN`, hex numbers)
      // into something else, in a file — OpenClaw's Gateway config — that
      // also holds credentials and every other setting. Refuse instead.
      throw new Json5EditRefusedError({ filePath, reason });
    }
    warnAboutWholeJsoncRewrite({ filePath, reason, logger });
    return whole;
  };

  // Everything the edit path can refuse answers with `whole`, exceptions
  // included: jsonc-parser has edges of its own — an indentation width landing
  // exactly on the last slot of its formatting cache throws a `TypeError`, a
  // document nested deeper than its recursive parser throws a `RangeError` —
  // and a file rulesync cannot edit is written whole, the same as a file it
  // cannot parse. The comments are lost, the settings the caller means to
  // write are not, and `generate` does not stop on a file it was only asked
  // to update.
  try {
    // One parse, as a syntax tree: it answers everything this path asks of
    // the file — whether it is well-formed, what it says, where its
    // indentation is, and whether it states a key an edit cannot be trusted
    // with. Parsing the text again for the value would mean a second parser
    // and a second sanitizer deciding what the document says, and the two
    // silently drifting apart would make the diff below miss a change
    // rulesync means to write.
    // A leading byte order mark is read as a space, which keeps every offset, so
    // the edits below still apply to the original text and leave the mark in it.
    const errors: JsoncParseError[] = [];
    const root = parseTree(blankBom(existingContent), errors, { allowTrailingComma: true });
    if (root === undefined || errors.length > 0) {
      // A JSON5 file that parsed (the caller read it) but not as JSONC uses
      // JSON5-only syntax — unquoted keys, single quotes, hex numbers, ...
      return wholeBecause(
        format === "json5"
          ? "it uses JSON5-only syntax (such as unquoted keys, single quotes, hex numbers, Infinity or NaN)"
          : "it could not be parsed",
      );
    }
    if (root.type !== "object") {
      return wholeBecause("its root is not an object");
    }
    const uneditable = uneditableKeyOf(root);
    if (uneditable !== undefined) {
      // Truncated: a key can be as long as the file that states it, and the
      // warning should not be.
      const key = quoteValueForWarning(uneditable.key);
      return wholeBecause(
        uneditable.kind === "duplicate"
          ? `it states the key ${key} twice`
          : `it uses the key ${key}, which rulesync drops from every document it parses`,
      );
    }

    const base = sanitizeSharedConfigValue(getNodeValue(root));
    if (!isPlainObject(base)) {
      return wholeBecause("its root is not an object");
    }

    // Measured against whichever of the two documents is larger: an edit costs
    // a parse of the text *at the time it is applied*, so a small file taking
    // a large patch grows into the same quadratic cost that a large file
    // taking a small patch starts in.
    const span = Math.max(existingContent.length, whole.length);
    const cost = countJsoncEdits({ base, next: document, depth: 0, orderedKeys });
    if (cost.written > JSONC_EDIT_WRITTEN_BYTES) {
      return wholeBecause("its changed keys write more new text than editing in place can afford");
    }
    if (cost.edits * span > JSONC_EDIT_BUDGET_BYTES) {
      return wholeBecause("it is too large, with too much of it changing, to edit key by key");
    }

    const lostCommentPaths: string[][] = [];
    const edited = applyJsoncObjectEdits({
      text: existingContent,
      base,
      next: document,
      path: [],
      options: { formattingOptions: detectJsoncFormattingOptions({ text: existingContent, root }) },
      leadingKeys,
      orderedKeys,
      onCommentsLost: (path) => lostCommentPaths.push([...path]),
    });
    warnAboutLostJsoncComments({ filePath, paths: lostCommentPaths, logger });
    return edited;
  } catch (error) {
    if (error instanceof Json5EditRefusedError) throw error;
    return wholeBecause(`the editor refused it (${stripControlCharacters(formatError(error))})`);
  }
}

/**
 * Thrown instead of rewriting a `json5` file whole (see
 * {@link serializeSharedConfig}); nothing is written.
 */
export class Json5EditRefusedError extends Error {
  constructor({ filePath, reason }: { filePath: string | undefined; reason: string }) {
    const subject = filePath === undefined ? "a shared JSON5 config file" : quoteForLog(filePath);
    super(
      `Refusing to update ${subject}: rulesync cannot edit it in place because ${reason}, ` +
        "and rewriting it whole would drop its comments and could change its values. " +
        "Convert it to JSONC-compatible syntax (double-quoted keys and strings, decimal numbers; " +
        "comments and trailing commas are fine), or add the entries by hand.",
    );
    this.name = "Json5EditRefusedError";
  }
}

/**
 * Report, once per run and file, that a JSONC file is being written whole
 * instead of edited in place. Named by `filePath` when the caller knows it;
 * a caller serializing text it never read from disk has no name to give.
 */
function warnAboutWholeJsoncRewrite({
  filePath,
  reason,
  logger,
}: {
  filePath: string | undefined;
  reason: string;
  logger: Logger | undefined;
}): void {
  const subject = filePath === undefined ? "A shared JSONC config file" : quoteForLog(filePath);
  // A logger that throws must not turn a fallback into a failed write: the
  // caller has already settled on the whole document, and a warning is the
  // one thing here that is allowed to go missing.
  try {
    warnOnceWithFallback(
      logger,
      `${subject} is rewritten whole rather than edited in place because ${reason}; ` +
        "comments, blank lines and key order in the existing file are not preserved.",
    );
  } catch {
    // Swallowed on purpose; see above.
  }
}

/** The most keys {@link warnAboutLostJsoncComments} names. */
const MAX_LOST_COMMENT_PATHS_NAMED = 5;

/**
 * Report, once per run, the keys of a JSONC file edited in place whose value
 * had comments inside and was removed or replaced whole: a key Rulesync drops, a
 * list that changed, or a map whose key order carries meaning and had to change.
 */
function warnAboutLostJsoncComments({
  filePath,
  paths,
  logger,
}: {
  filePath: string | undefined;
  paths: readonly (readonly string[])[];
  logger: Logger | undefined;
}): void {
  if (paths.length === 0) return;
  const subject = filePath === undefined ? "a shared JSONC config file" : quoteForLog(filePath);
  const named = paths
    .slice(0, MAX_LOST_COMMENT_PATHS_NAMED)
    .map((path) => path.map(quoteValueForWarning).join(" > "));
  const others = paths.length - named.length;
  // As for a whole rewrite, a logger that throws must not fail the write.
  try {
    warnOnceWithFallback(
      logger,
      `Comments inside ${named.join(", ")}${others > 0 ? ` and ${others} more` : ""} in ` +
        `${subject} are not preserved, because the value was removed, or it or its key order changed.`,
    );
  } catch {
    // Swallowed on purpose; see above.
  }
}

// ---------------------------------------------------------------------------
// Conflict policies
// ---------------------------------------------------------------------------

/**
 * Shallow merge: every top-level key in `patch` replaces the base key
 * wholesale; all other base keys are preserved. The policy for a feature that
 * owns a fixed set of top-level keys.
 */
export function mergeSharedConfigShallow({
  base,
  patch,
}: {
  base: SharedConfigDocument;
  patch: SharedConfigDocument;
}): SharedConfigDocument {
  return { ...base, ...(sanitizeSharedConfigValue(patch) as SharedConfigDocument) };
}

/**
 * Deep merge (`patch` wins): nested plain objects are merged key-by-key; every
 * other value (arrays, scalars) is replaced wholesale. The policy for a
 * feature whose contribution interleaves with user-authored siblings at any
 * depth (e.g. permissions overlays onto `approvals`/`security` structures, or
 * per-provider option tables) — nested sibling keys are preserved by
 * construction instead of by per-tool re-implementation. Prototype-pollution
 * keys are dropped.
 */
export function mergeSharedConfigDeep({
  base,
  patch,
}: {
  base: SharedConfigDocument;
  patch: SharedConfigDocument;
}): SharedConfigDocument {
  const result: SharedConfigDocument = { ...base };
  for (const [key, patchValue] of Object.entries(patch)) {
    if (isPrototypePollutionKey(key)) continue;
    if (patchValue === undefined) {
      // Retraction, spelled the same way `replace-owned-keys` spells it. Leaving
      // the key with an `undefined` value happens to disappear from YAML and
      // JSON output, but `smol-toml` throws on it.
      delete result[key];
      continue;
    }
    const baseValue = result[key];
    if (isPlainObject(baseValue) && isPlainObject(patchValue)) {
      result[key] = mergeSharedConfigDeep({ base: baseValue, patch: patchValue });
    } else {
      result[key] = sanitizeSharedConfigValue(patchValue);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Ownership declarations
// ---------------------------------------------------------------------------

type SharedConfigConflictPolicy =
  | {
      /** The feature owns `ownedKeys` outright; a patch may only set those. */
      readonly kind: "replace-owned-keys";
      readonly ownedKeys: readonly string[];
    }
  | {
      /**
       * The feature's patch deep-merges into the document; `replaceKeys` are
       * authoritative snapshots replaced wholesale (a deep merge would
       * resurrect entries the user deleted from the rulesync source).
       */
      readonly kind: "deep-merge";
      readonly replaceKeys?: readonly string[];
    }
  | {
      /**
       * The merge needs entry-level ownership rules that the generic policies
       * cannot express; `policyFunction` names the exported function in this
       * module that implements it.
       */
      readonly kind: "custom";
      readonly policyFunction: string;
    };

type SharedConfigFileDeclaration = {
  readonly format: SharedConfigFormat;
  readonly invalidRootPolicy?: SharedConfigInvalidRootPolicy;
  readonly jsoncParseErrors?: SharedConfigJsoncParseErrorsPolicy;
  /**
   * Top-level keys the gateway itself owns, with the value each is written
   * with: every write of the file through the gateway — whichever feature
   * makes it — adds a key the document lacks, placed in front of every other
   * key, and leaves a key the document already states untouched, whatever its
   * value. For `$schema`, which is an editor pointer rather than a setting: a
   * file rulesync generates gets one, and a pinned or mirrored one the user
   * wrote is theirs to keep.
   */
  readonly ensuredKeys?: Readonly<Record<string, unknown>>;
  /**
   * Top-level keys whose objects' key order carries meaning at every depth,
   * such as a permission block the tool reads last-match-wins. Editing a JSONC
   * file in place keeps the order the file already has, so where the written
   * order differs, the object that differs is replaced whole instead.
   */
  readonly orderedKeys?: readonly string[];
  readonly features: Partial<Record<Feature, SharedConfigConflictPolicy>>;
};

// `dir/file` tokens matching `deriveSharedFileWriters()` — always POSIX
// separators, independent of the platform-specific path constants.
export const CLAUDE_SETTINGS_SHARED_FILE_KEY = ".claude/settings.json";
export const CLAUDE_SETTINGS_LOCAL_SHARED_FILE_KEY = ".claude/settings.local.json";
export const HERMES_CONFIG_SHARED_FILE_KEY = ".hermes/config.yaml";
const HERMES_WIN32_CONFIG_SHARED_FILE_KEY = "AppData/Local/hermes/config.yaml";
const HERMES_HOME_CONFIG_SHARED_FILE_KEY = "config.yaml";
export const TAKT_CONFIG_SHARED_FILE_KEY = ".takt/config.yaml";
export const CODEXCLI_CONFIG_SHARED_FILE_KEY = ".codex/config.toml";
export const CODEWHALE_CONFIG_SHARED_FILE_KEY = ".codewhale/config.toml";
const GROKBUILD_CONFIG_SHARED_FILE_KEY = ".grok/config.toml";
export const VIBE_CONFIG_SHARED_FILE_KEY = ".vibe/config.toml";
export const KIMI_CODE_CONFIG_SHARED_FILE_KEY = ".kimi-code/config.toml";
const KIMI_CODE_HOME_CONFIG_SHARED_FILE_KEY = "config.toml";
export const KIMI_CODE_LOCAL_CONFIG_SHARED_FILE_KEY = ".kimi-code/local.toml";
const REASONIX_PROJECT_CONFIG_SHARED_FILE_KEY = "reasonix.toml";
const REASONIX_GLOBAL_CONFIG_SHARED_FILE_KEY = ".reasonix/config.toml";
const DEEPCODE_PROJECT_CONFIG_SHARED_FILE_KEY = "deepcode_config.json";
const DEEPCODE_GLOBAL_CONFIG_SHARED_FILE_KEY = ".deepcode/deepcode_config.json";
export const ROVODEV_CONFIG_SHARED_FILE_KEY = ".rovodev/config.yml";
/** Rovo CLI's user config (`~/.rovo/config.yml`), the same layout. */
export const ROVO_CONFIG_SHARED_FILE_KEY = ".rovo/config.yml";
const OPENCLAW_CONFIG_SHARED_FILE_KEY = ".openclaw/openclaw.json";
const POOL_PROJECT_SETTINGS_SHARED_FILE_KEY = ".poolside/settings.yaml";
const POOL_GLOBAL_SETTINGS_SHARED_FILE_KEY = ".config/poolside/settings.yaml";

/**
 * Build the `SHARED_CONFIG_OWNERSHIP` lookup key from a tool's settable paths.
 * `src/lib/shared-file-derive.ts` keys the registry-derived writers with this
 * same function, so the ownership lock-step test compares like with like. It
 * lives here rather than there so feature classes don't pull the processor
 * registry through this module and create an import cycle.
 * Lets a tool whose file lives at a scope-dependent path (`.zed/settings.json`
 * vs `.config/zed/settings.json`) resolve its declaration from the settable
 * paths it already holds.
 */
export const sharedConfigFileKey = ({
  relativeDirPath,
  relativeFilePath,
}: {
  relativeDirPath: string;
  relativeFilePath: string;
}): string => {
  const dir = relativeDirPath.replace(/\\/g, "/").replace(/\/$/, "");
  const file = relativeFilePath.replace(/\\/g, "/");
  return dir === "" || dir === "." ? file : `${dir}/${file}`;
};

/**
 * Who owns what in each gateway-managed shared config file, and which policy
 * resolves conflicts. Keys are `dir/file` tokens matching
 * `deriveSharedFileWriters()`; a test keeps each entry's feature set in
 * lock-step with the writers derived from the processor registry, so an
 * undeclared writer fails CI instead of merging by accident.
 */
/**
 * Hermes writes one `config.yaml`, but its global profile root has three
 * spellings (`~/.hermes`, the win32 `%LOCALAPPDATA%\hermes`, and `HERMES_HOME`
 * itself). They are the same file with the same owners, so the declaration is
 * written once and shared — a policy edit cannot land on one spelling only.
 */
const HERMES_CONFIG_DECLARATION: SharedConfigFileDeclaration = {
  format: "yaml",
  // The user's primary Hermes config (model, providers, terminal, ...): refuse
  // to read-modify-write a file that does not parse to a mapping rather than
  // replacing it with generated output.
  invalidRootPolicy: "error",
  features: {
    // The plugins block is recomputed from the existing file (enabled list
    // appended) before being applied, so the whole key is owned here.
    commands: { kind: "replace-owned-keys", ownedKeys: ["plugins"] },
    subagents: { kind: "replace-owned-keys", ownedKeys: ["plugins"] },
    mcp: { kind: "replace-owned-keys", ownedKeys: ["mcp_servers"] },
    // rulesync owns the native event keys inside `hooks`, not the whole
    // mapping — v0.20.0 nests the `outbound:` webhook registry there too. The
    // hooks writer recomputes the mapping from the existing file (sibling keys
    // carried over, event keys replaced) before patching, the same way the
    // `plugins` writers above recompute their key.
    hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    // Deep-merged so `approvals.mode`-style user keys coexist with generated
    // `approvals.deny`; the `permissions` round-trip blob is an authoritative
    // snapshot and must not resurrect deleted rules.
    permissions: { kind: "deep-merge", replaceKeys: ["permissions"] },
    // Named custom providers live in the `providers:` dict next to entries the
    // user adds and blocks that tune built-in providers, and the default in the
    // `model` block next to its other settings. Both are recomputed from the
    // existing file (generated entries replaced, everything else carried over)
    // before being applied, so the whole keys are owned here.
    models: { kind: "replace-owned-keys", ownedKeys: ["providers", "model"] },
  },
};

/** Kimchi's `mcp.json`, in both scopes. Kimchi reads `mcp-servers` when `mcpServers` is absent. */
const KIMCHI_MCP_DECLARATION: SharedConfigFileDeclaration = {
  format: "jsonc",
  invalidRootPolicy: "error",
  jsoncParseErrors: "error",
  features: {
    mcp: { kind: "replace-owned-keys", ownedKeys: ["mcpServers", "mcp-servers"] },
  },
};

/** Kimchi's `permissions.json`, in both scopes: strict JSON, no comments. */
const KIMCHI_PERMISSIONS_DECLARATION: SharedConfigFileDeclaration = {
  format: "json",
  invalidRootPolicy: "error",
  features: {
    permissions: { kind: "replace-owned-keys", ownedKeys: ["allow", "deny"] },
  },
};

/**
 * Freehand's user `config.json`. `FREEHAND_HOME` names the home itself, so the
 * file has two spellings that share one declaration.
 */
const FREEHAND_CONFIG_DECLARATION: SharedConfigFileDeclaration = {
  format: "json",
  invalidRootPolicy: "error",
  features: {
    mcp: { kind: "replace-owned-keys", ownedKeys: ["mcp_servers"] },
    hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
  },
};

/**
 * Kimi Code's user config: hooks owns the flat `hooks` array; mcp owns the
 * `[mcp]` defaults; permissions owns the ordered rule list, the optional coarse
 * default mode, the `[tools]` allow/deny lists and the `[skills]` table.
 * `KIMI_CODE_HOME` can name the profile directory itself, so the file has two
 * spellings that share one declaration — a policy edit cannot land on only one
 * of them.
 */
const KIMI_CODE_CONFIG_DECLARATION: SharedConfigFileDeclaration = {
  format: "toml",
  invalidRootPolicy: "error",
  features: {
    hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    // `mcp` holds the global default MCP timeouts; the servers themselves
    // live in `mcp.json`, so this feature reaches the file as an auxiliary
    // writer (same shape as vibe hooks above).
    mcp: { kind: "replace-owned-keys", ownedKeys: ["mcp"] },
    permissions: {
      kind: "replace-owned-keys",
      // `tools` is Kimi's global tool allow/deny switch, a second enforcement
      // layer alongside `permission.rules`; `skills` holds the
      // `[[skills.config]]` entries that turn a skill off by name or path.
      ownedKeys: ["permission", "default_permission_mode", "tools", "skills"],
    },
  },
};

/**
 * Kimi Code's project-local config (`.kimi-code/local.toml`, Kimi Code 2.6.0+):
 * permissions owns the `permission` table, whose `rules` list Kimi reads as
 * project permission rules. The rest of the file (the legacy `[workspace]`
 * table) is kept as written.
 */
const KIMI_CODE_LOCAL_CONFIG_DECLARATION: SharedConfigFileDeclaration = {
  format: "toml",
  invalidRootPolicy: "error",
  features: {
    permissions: { kind: "replace-owned-keys", ownedKeys: ["permission"] },
  },
};

/**
 * A Kimi Code plugin manifest (`kimi.plugin.json`, or `.kimi-plugin/plugin.json`)
 * written by the `kimi-code-plugin` target: mcp owns the inline `mcpServers`
 * map and hooks owns the inline `hooks` list. Every other manifest key
 * (`name`, `skills`, `systemPromptPath`, ...) is the plugin author's.
 */
const KIMI_CODE_PLUGIN_MANIFEST_DECLARATION: SharedConfigFileDeclaration = {
  format: "json",
  invalidRootPolicy: "error",
  features: {
    mcp: { kind: "replace-owned-keys", ownedKeys: ["mcpServers"] },
    hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
  },
};

/**
 * Qoder settings: the project file (`.qoder/settings.json`) and the user file
 * (`~/.qoder/settings.json`) share one layout and carry every other Qoder
 * setting (model, theme, trust, ...), so both are edited in place and an
 * unparseable root is refused rather than replaced with generated output.
 * MCP owns `mcpServers` (user scope only; project servers go to `.mcp.json`),
 * hooks own `hooks`, and permissions own `permissions` (the adapter
 * re-spreads the sibling keys of that object: `additionalDirectories`,
 * `trustDirectories`, ...) plus the top-level keys the `qoder` override
 * authors (`outputStyle`, `autoMode`, `agentsMdExcludes`, and the `general`,
 * `tools`, `mcp`, `agents` and `security` groups, re-spread by the adapter so their other
 * keys are kept). Each is only in the patch when authored, so a value the
 * user set by hand survives an unrelated regeneration.
 * Qoder CN keeps the same file at `~/.qoder-cn/settings.json`.
 */
const QODER_SETTINGS_DECLARATION: SharedConfigFileDeclaration = {
  format: "json",
  invalidRootPolicy: "error",
  features: {
    mcp: { kind: "replace-owned-keys", ownedKeys: ["mcpServers"] },
    hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    permissions: {
      kind: "replace-owned-keys",
      ownedKeys: [
        "permissions",
        "outputStyle",
        "general",
        "tools",
        "mcp",
        "agents",
        "security",
        "autoMode",
        "agentsMdExcludes",
      ],
    },
  },
};

/**
 * Pool settings (`.poolside/settings.yaml` / `~/.config/poolside/settings.yaml`):
 * the user's primary Pool settings file, so an unparseable root fails closed
 * rather than being replaced with generated output. `mcp_servers` is owned as
 * a whole key because the MCP writer emits the complete server map. The
 * permissions writer deep-merges: it rewrites the `allow`/`deny` lists of the
 * `tools.<name>` blocks it manages and the `paths` lists, leaving each tool's
 * `disabled` flag, unmanaged tools and every other key in place. `hooks` is
 * owned as a whole key because the hooks writer emits every event list.
 * `subagents` is owned as a whole key too: its writer recomputes the block
 * from the existing file (`default` and the built-in `general` agent carried
 * over, every other agent replaced) before applying the patch.
 */
const POOL_SETTINGS_DECLARATION: SharedConfigFileDeclaration = {
  format: "yaml",
  invalidRootPolicy: "error",
  features: {
    mcp: { kind: "replace-owned-keys", ownedKeys: ["mcp_servers"] },
    permissions: { kind: "deep-merge" },
    // The hooks writer recomputes the whole `hooks` block, carrying over its
    // non-event siblings (`stop_hook_max_continuations`) itself.
    hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    subagents: { kind: "replace-owned-keys", ownedKeys: ["subagents"] },
  },
};

/**
 * The Kilo MCP writer's policy at both scopes; see the `kilo.json` entry in
 * {@link SHARED_CONFIG_OWNERSHIP}.
 */
const KILO_MCP_POLICY: SharedConfigConflictPolicy = {
  kind: "deep-merge",
  replaceKeys: ["mcp", "tools"],
};

/**
 * ZCode's settings file, which also carries model/theme/permission keys
 * rulesync does not own. Both copies (`<project>/.zcode/config.json` and
 * `~/.zcode/cli/config.json`) are the user's primary ZCode config, so every
 * writer refuses to read-modify-write a file it could not parse rather than
 * replacing it with generated output. `mcp`, `hooks` and `permission` are owned
 * as whole keys because their writers recompute each from the existing file (non-owned
 * siblings carried over) before applying the patch.
 */
const ZCODE_CONFIG_DECLARATION: SharedConfigFileDeclaration = {
  format: "json",
  invalidRootPolicy: "error",
  features: {
    mcp: { kind: "replace-owned-keys", ownedKeys: ["mcp"] },
    hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    // The permissions writer recomputes the whole `permission` block, carrying
    // over the keys it does not set (`mode`, `autoApproveHighRisk`, ...).
    permissions: { kind: "replace-owned-keys", ownedKeys: ["permission"] },
  },
};

/**
 * Zero's JSON config (`.zero/config.json` project, `<user config dir>/zero/config.json`
 * global — `~/.config/zero/` on Linux and macOS, `%AppData%\zero\` on Windows),
 * which also carries provider, model and sandbox settings, so the writer
 * refuses to read-modify-write a file it could not parse. `mcp` is owned as a
 * whole key; the writer carries its non-`servers` siblings over itself.
 * https://github.com/Twigpine/zero/blob/main/docs/EXTENDING.md
 */
const ZERO_CONFIG_DECLARATION: SharedConfigFileDeclaration = {
  format: "json",
  invalidRootPolicy: "error",
  features: {
    mcp: { kind: "replace-owned-keys", ownedKeys: ["mcp"] },
  },
};

/**
 * Crush's JSON config, shared by the project (`crush.json` / `.crush.json`)
 * and global (`~/.config/crush/crush.json`) spellings so a policy edit lands
 * on both. See the `SHARED_CONFIG_OWNERSHIP` entries for the key rationale.
 */
const CRUSH_CONFIG_DECLARATION: SharedConfigFileDeclaration = {
  format: "json",
  invalidRootPolicy: "error",
  features: {
    mcp: { kind: "replace-owned-keys", ownedKeys: ["mcp"] },
    hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    permissions: { kind: "deep-merge" },
  },
};

/**
 * Zed settings, shared by the project (`.zed/settings.json`), global
 * (`.config/zed/settings.json`) and win32 global (`%APPDATA%\Zed`, which
 * `getZedGlobalDir()` resolves to) spellings so a policy edit lands on all
 * three. Each feature holds an exclusive top-level key. `private_files` is
 * recomputed from `.rulesync/.aiignore` alone, so a pattern deleted there is
 * retracted here; it is a worktree setting, so Zed reads it from the user
 * settings file too. Blocks whose final value depends on existing entries
 * (`agent.tool_permissions.tools` keeps user entries for unmanaged tools, and
 * `agent` siblings are carried over) are recomputed from the existing file
 * before being applied, so the whole key is owned here either way.
 */
const ZED_SETTINGS_DECLARATION: SharedConfigFileDeclaration = {
  format: "jsonc",
  invalidRootPolicy: "error",
  jsoncParseErrors: "error",
  features: {
    ignore: { kind: "replace-owned-keys", ownedKeys: ["private_files"] },
    mcp: { kind: "replace-owned-keys", ownedKeys: ["context_servers"] },
    permissions: { kind: "replace-owned-keys", ownedKeys: ["agent"] },
  },
};

/**
 * oh-my-pi `config.yml` (`.omp/config.yml` / `.omp/agent/config.yml`) carries
 * every omp setting. The permissions writer recomputes `tools` and `bash` from
 * the existing file (sibling keys such as `tools.approvalMode` and
 * `bash.enabled` carried over, `tools.approval` and `bash.patterns` replaced)
 * before patching, so both whole keys are owned. It also owns
 * `toolInterceptor`, which it writes only from the `omp.toolInterceptor`
 * override and otherwise leaves out of the patch.
 */
const OMP_CONFIG_DECLARATION: SharedConfigFileDeclaration = {
  format: "yaml",
  invalidRootPolicy: "error",
  features: {
    permissions: {
      kind: "replace-owned-keys",
      ownedKeys: ["tools", "bash", "toolInterceptor"],
    },
  },
};

/**
 * Pi Coding Agent settings (`.pi/settings.json` project /
 * `~/.pi/agent/settings.json` global): a hand-edited file carrying `theme`,
 * `defaultModel`, `packages`, `sessionDir` and more. Permissions owns the one
 * repository-syncable tool gate, `defaultTools`.
 */
const PI_SETTINGS_DECLARATION: SharedConfigFileDeclaration = {
  format: "json",
  invalidRootPolicy: "error",
  features: {
    permissions: { kind: "replace-owned-keys", ownedKeys: ["defaultTools"] },
  },
};

/**
 * Pi's global settings (`~/.pi/agent/settings.json`): the project declaration
 * plus the `models` feature, which owns the startup default
 * (`defaultProvider` / `defaultModel`). Models is global-only for Pi, because
 * Pi reads custom providers from the agent directory's `models.json` only.
 */
const PI_AGENT_SETTINGS_DECLARATION: SharedConfigFileDeclaration = {
  ...PI_SETTINGS_DECLARATION,
  features: {
    ...PI_SETTINGS_DECLARATION.features,
    models: { kind: "replace-owned-keys", ownedKeys: ["defaultProvider", "defaultModel"] },
  },
};

/**
 * Pi's custom providers and models (`~/.pi/agent/models.json`). Pi strips
 * comments before parsing it, so it is edited as JSONC and kept in place; an
 * unparseable file is refused rather than replaced. Models owns `providers`
 * outright (Pi requires the key, so it is written even when empty), and a
 * file without a `$schema` pointer gets Pi's.
 */
const PI_MODELS_DECLARATION: SharedConfigFileDeclaration = {
  format: "jsonc",
  invalidRootPolicy: "error",
  jsoncParseErrors: "error",
  ensuredKeys: { $schema: PI_MODELS_SCHEMA_URL },
  features: {
    models: { kind: "replace-owned-keys", ownedKeys: ["providers"] },
  },
};

/**
 * Theia workspace preferences (`.theia/settings.json`): every Theia workspace
 * setting lives here, so an unparseable file fails closed rather than being
 * replaced. Theia reads it as JSONC, so comments are kept by editing in place.
 * MCP owns the literal dotted `ai-features.mcp.mcpServers` key; its writer
 * recomputes the map from the existing file (Theia-managed keys of kept
 * servers carried over) before applying the patch.
 */
const THEIA_SETTINGS_DECLARATION: SharedConfigFileDeclaration = {
  format: "jsonc",
  invalidRootPolicy: "error",
  jsoncParseErrors: "error",
  features: {
    mcp: { kind: "replace-owned-keys", ownedKeys: [THEIA_MCP_SERVERS_KEY] },
  },
};

/**
 * Amp settings (`settings.json`, or a hand-authored `settings.jsonc` twin the
 * writers probe for — both resolve to this declaration via the settable
 * paths), shared by the project and global spellings. Keys are Amp's literal
 * dotted names. `amp.permissions`, which Amp removed on 2026-12-04, stays an
 * owned key only so the permissions writer can retract it; its rules are now
 * written to the generated `rulesync-permissions.ts` plugin instead.
 * Amp's writers have always refused to write over a file they could not fully
 * parse, hence the strict policies.
 */
const AMP_SETTINGS_DECLARATION: SharedConfigFileDeclaration = {
  format: "jsonc",
  invalidRootPolicy: "error",
  jsoncParseErrors: "error",
  features: {
    mcp: { kind: "replace-owned-keys", ownedKeys: ["amp.mcpServers"] },
    permissions: {
      kind: "replace-owned-keys",
      ownedKeys: [
        "amp.tools.disable",
        "amp.permissions",
        "amp.guardedFiles.allowlist",
        "amp.dangerouslyAllowAll",
        "amp.mcpPermissions",
      ],
    },
  },
};

/**
 * The `permission` map OpenCode 1.x and its forks (MiMo Code, Kilo) and fx
 * apply last-match-wins, in key order across keys and within each key: the
 * `orderedKeys` of their config files, and the ordered paths their permission
 * files compare.
 */
export const PERMISSION_MAP_ORDERED_KEYS: readonly string[] = ["permission"];

/**
 * The Copilot auto-approve maps VS Code reads in order: the first matching
 * URL pattern wins, and the last matching edits glob. The `orderedKeys` of
 * `.vscode/settings.json`, and the ordered paths Copilot permissions compare.
 */
export const VSCODE_SETTINGS_ORDERED_KEYS: readonly string[] = [
  "chat.tools.urls.autoApprove",
  "chat.tools.edits.autoApprove",
];

/**
 * OpenCode config (`opencode.json`, or the preferred `opencode.jsonc` twin —
 * both resolve here via the settable paths), shared by the project and global
 * spellings. `tools` is retracted when the generated MCP servers yield no tool
 * filters; `permission` and `instructions` are recomputed from source/existing
 * content before being applied. OpenCode reads `instructions` from the global
 * config too, so rules are registered at both scopes.
 */
const OPENCODE_CONFIG_DECLARATION: SharedConfigFileDeclaration = {
  format: "jsonc",
  // Refused rather than rewritten from the part of it that could be read.
  jsoncParseErrors: "error",
  orderedKeys: PERMISSION_MAP_ORDERED_KEYS,
  features: {
    mcp: { kind: "replace-owned-keys", ownedKeys: ["mcp", "tools"] },
    // `provider` (OpenCode V1) and `providers` (OpenCode V2), plus the shared
    // top-level default `model`.
    models: { kind: "replace-owned-keys", ownedKeys: ["provider", "providers", "model"] },
    // `permission` (OpenCode V1) and `permissions` (OpenCode V2).
    permissions: { kind: "replace-owned-keys", ownedKeys: ["permission", "permissions"] },
    rules: { kind: "replace-owned-keys", ownedKeys: ["instructions"] },
  },
};

/**
 * MiMo Code config (an OpenCode fork; `.mimocode/mimocode.json` or the
 * preferred `mimocode.jsonc` twin) — same ownership as OpenCode at both scopes.
 */
const MIMOCODE_CONFIG_DECLARATION: SharedConfigFileDeclaration = {
  format: "jsonc",
  // Refused rather than rewritten from the part of it that could be read.
  jsoncParseErrors: "error",
  orderedKeys: PERMISSION_MAP_ORDERED_KEYS,
  features: {
    mcp: { kind: "replace-owned-keys", ownedKeys: ["mcp", "tools"] },
    permissions: { kind: "replace-owned-keys", ownedKeys: ["permission"] },
    rules: { kind: "replace-owned-keys", ownedKeys: ["instructions"] },
  },
};

/**
 * Reasonix config, shared by the project (`./reasonix.toml`) and global
 * (`~/.reasonix/config.toml`) spellings: mcp owns `plugins`; permissions owns
 * `permissions`/`sandbox`/`agent`/`tools`. All are recomputed from the
 * existing file (unmanaged entries and sibling override keys preserved) before
 * being applied. `ignore` writes `Read(...)` entries into `permissions.deny`
 * under the same entry-level rule as `.claude/settings.json` — Reasonix's
 * `[permissions]` table is documented as Claude-Code-style.
 */
const REASONIX_CONFIG_DECLARATION: SharedConfigFileDeclaration = {
  format: "toml",
  invalidRootPolicy: "error",
  features: {
    ignore: { kind: "custom", policyFunction: "applyIgnoreReadDenies" },
    mcp: { kind: "replace-owned-keys", ownedKeys: ["plugins"] },
    permissions: {
      kind: "replace-owned-keys",
      ownedKeys: ["permissions", "sandbox", "agent", "tools"],
    },
  },
};

/**
 * DeepCode's `deepcode_config.json`, shared by the project
 * (`./deepcode_config.json`) and user (`~/.deepcode/deepcode_config.json`)
 * spellings. It is the user's primary DeepCode config (access preset, model
 * defaults, egress, skills, dictation, ...), so an unparseable root fails
 * closed. mcp owns `mcpServers`; permissions owns `security`. Both writers
 * recompute their key from the existing file before applying it: the MCP
 * writer keeps the native-only keys of a server it rewrites, and the
 * permissions writer replaces only `security.permissions`, carrying
 * `accessPreset`, `sandbox` and every other `security` key over.
 */
const DEEPCODE_CONFIG_DECLARATION: SharedConfigFileDeclaration = {
  format: "json",
  invalidRootPolicy: "error",
  // DeepCode breaks a tie between equally specific `security.permissions`
  // rules by their order.
  orderedKeys: ["security"],
  features: {
    mcp: { kind: "replace-owned-keys", ownedKeys: ["mcpServers"] },
    permissions: { kind: "replace-owned-keys", ownedKeys: ["security"] },
  },
};

/**
 * The Markdown files several features write. The gateway does not parse them:
 * each feature owns a part of the file named here, and the writers keep each
 * other's parts through their own `composeWrittenContent` and
 * `composeContentAfterRemoval`. Declared next to {@link SHARED_CONFIG_OWNERSHIP}
 * so a test keeps the feature sets in lock-step with the processor registry
 * the same way, and a new shared Markdown file needs an ownership decision too.
 */
export const SHARED_MARKDOWN_OWNERSHIP: Readonly<
  Record<string, { readonly features: Partial<Record<Feature, string>> }>
> = {
  // The repository-root AGENTS.md, written whole by the rules feature for
  // about 35 targets; the codexcli checks target owns the marked
  // `## Code Review Rules` section Codex review reads
  // (`codex-review-section.ts`), which the rules writer keeps.
  "AGENTS.md": {
    features: {
      checks: "the marked Codex `## Code Review Rules` section",
      rules: "everything outside that section",
    },
  },
};

const DSH_CORDIS_PATCH_DECLARATION = {
  features: {
    mcp:
      "the `@deepseek-ai/dsh-mcp-client` rows, and the `@deepseek-ai/dsh-mcp-manager/server` " +
      "rows whose id is `rulesync-mcp-<server name>`",
    hooks: "the row that mounts the generated hooks plugin",
  },
} as const;

/**
 * The files several features write whose root is a list rather than a mapping.
 * The gateway merges keys, so it does not write them: each feature owns the
 * list entries named here, and the shared module of the file keeps every other
 * one. Declared next to {@link SHARED_CONFIG_OWNERSHIP} for the same reason as
 * {@link SHARED_MARKDOWN_OWNERSHIP}.
 */
export const SHARED_LIST_OWNERSHIP: Readonly<
  Record<string, { readonly features: Partial<Record<Feature, string>> }>
> = {
  // DeepSeek Harness's home patch layer (`dsh-cordis-patch.ts`). `DSH_HOME` can
  // name the harness home itself, so the file has two spellings.
  ".dsh/cordis.patch.yml": DSH_CORDIS_PATCH_DECLARATION,
  "cordis.patch.yml": DSH_CORDIS_PATCH_DECLARATION,
};

/**
 * What the two Claude Code settings files have in common: both are plain JSON,
 * and both validate against the one published schema, which the gateway
 * points every file it writes at. `.claude/settings.local.json` is the same
 * file with fewer writers — the ignore feature's `fileMode: "local"` and the
 * project-scope `language` setting go there — so the shape is declared once
 * and the feature sets separately.
 *
 * `language` is the rules feature's: the root `language` key of
 * `rulesync.jsonc` is written natively for Claude Code instead of as a prompt
 * block in CLAUDE.md. At project scope it lands in the local file (a
 * per-developer preference, not a team commitment); at global scope it lands
 * in `~/.claude/settings.json`, because Claude Code reads no
 * `~/.claude/settings.local.json`.
 */
const CLAUDE_SETTINGS_FILE_SHAPE = {
  format: "json",
  ensuredKeys: { $schema: CLAUDECODE_SETTINGS_SCHEMA_URL },
} as const satisfies Omit<SharedConfigFileDeclaration, "features">;

export const SHARED_CONFIG_OWNERSHIP: Readonly<Record<string, SharedConfigFileDeclaration>> = {
  [CLAUDE_SETTINGS_SHARED_FILE_KEY]: {
    ...CLAUDE_SETTINGS_FILE_SHAPE,
    features: {
      // `Read(...)` deny entries inside `permissions.deny` are owned by ignore;
      // the permissions feature's explicit rules win over them (with a warning).
      // That entry-level rule lives in applyIgnoreReadDenies/applyPermissions.
      ignore: { kind: "custom", policyFunction: "applyIgnoreReadDenies" },
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
      permissions: { kind: "custom", policyFunction: "applyPermissions" },
      rules: { kind: "replace-owned-keys", ownedKeys: ["language"] },
    },
  },
  [CLAUDE_SETTINGS_LOCAL_SHARED_FILE_KEY]: {
    ...CLAUDE_SETTINGS_FILE_SHAPE,
    features: {
      ignore: { kind: "custom", policyFunction: "applyIgnoreReadDenies" },
      rules: { kind: "replace-owned-keys", ownedKeys: ["language"] },
    },
  },
  [HERMES_CONFIG_SHARED_FILE_KEY]: HERMES_CONFIG_DECLARATION,
  [HERMES_WIN32_CONFIG_SHARED_FILE_KEY]: HERMES_CONFIG_DECLARATION,
  [HERMES_HOME_CONFIG_SHARED_FILE_KEY]: HERMES_CONFIG_DECLARATION,
  // Pool settings: the project file (`.poolside/settings.yaml`, committed and
  // shared with the team) and the user one under `~/.config/poolside/`. Both
  // carry the user's own Pool settings (`pool`, `tools`, `sandbox`, ...) beside
  // the `mcp_servers` and `subagents` blocks rulesync owns.
  [POOL_PROJECT_SETTINGS_SHARED_FILE_KEY]: POOL_SETTINGS_DECLARATION,
  [POOL_GLOBAL_SETTINGS_SHARED_FILE_KEY]: POOL_SETTINGS_DECLARATION,
  [TAKT_CONFIG_SHARED_FILE_KEY]: {
    format: "yaml",
    // config.yaml is the user's primary Takt config; refusing to parse a
    // non-mapping beats silently replacing their file with generated output.
    invalidRootPolicy: "error",
    features: {
      // Ignore owns the `Read(<pattern>)` entries of
      // `provider_options.claude.permissions.deny`, which it shares with the
      // permissions feature (see takt-ignore.ts / takt-permissions.ts for the
      // split); both write full replacement patches for that table, and the
      // deep merge keeps every sibling key.
      ignore: { kind: "deep-merge" },
      mcp: { kind: "replace-owned-keys", ownedKeys: [TAKT_WORKFLOW_MCP_SERVERS_KEY] },
      // The whole `workflow_overrides` block is derived from `.rulesync/checks/`,
      // so it is replaced rather than merged: a gate deleted there must not
      // survive in config.yaml.
      checks: { kind: "replace-owned-keys", ownedKeys: [TAKT_WORKFLOW_OVERRIDES_KEY] },
      // `assistant.init_files` registers the generated policy facets for the
      // interactive assistant. The writer rebuilds `assistant` from the
      // existing file, so `assistant.formal_spec` and user-written entries
      // outside the policies facet survive.
      rules: { kind: "replace-owned-keys", ownedKeys: ["assistant"] },
      // provider_profiles.<provider>.default_permission_mode plus the takt
      // override's step/provider tables merge into user config at depth;
      // deep-merge preserves nested sibling keys by construction.
      // The workflow security policies are authoritative snapshots of what the
      // rulesync source states: deep-merging them would keep a default-deny
      // capability switched on after the user revoked it.
      permissions: {
        kind: "deep-merge",
        replaceKeys: [
          "workflow_arpeggio",
          "workflow_runtime_prepare",
          "workflow_command_gates",
          "workflow_system_commands",
          "workflow_machine_checks",
          "sync_conflict_resolver",
          "allow_git_hooks",
          "allow_git_filters",
        ],
      },
    },
  },
  ".zed/settings.json": ZED_SETTINGS_DECLARATION,
  ".config/zed/settings.json": ZED_SETTINGS_DECLARATION,
  "AppData/Roaming/Zed/settings.json": ZED_SETTINGS_DECLARATION,
  ".omp/config.yml": OMP_CONFIG_DECLARATION,
  ".omp/agent/config.yml": OMP_CONFIG_DECLARATION,
  // The global file at the root of an agent directory relocated by
  // `OMP_PROFILE` / `PI_CODING_AGENT_DIR` / `PI_CONFIG_DIR`.
  "config.yml": OMP_CONFIG_DECLARATION,
  // Junie CLI config (`.junie/config.json` in a trusted project,
  // `~/.junie/config.json` for the user): the user's own Junie settings sit
  // beside the keys rulesync writes. Models owns the default `model`, which it
  // writes only when the source declares a default; hooks owns the `hooks`
  // block of the user file (Junie ignores project hooks).
  ".junie/config.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
      models: { kind: "replace-owned-keys", ownedKeys: ["model"] },
    },
  },
  ".pi/settings.json": PI_SETTINGS_DECLARATION,
  ".pi/agent/settings.json": PI_AGENT_SETTINGS_DECLARATION,
  ".pi/agent/models.json": PI_MODELS_DECLARATION,
  ".theia/settings.json": THEIA_SETTINGS_DECLARATION,
  // Copilot CLI repository settings (`.github/copilot/settings.json`, CLI
  // v1.0.60+): a committed, hand-edited file that also carries `model`,
  // `effortLevel`, `hooks` and other repository-scope keys rulesync does not
  // own. Permissions owns only `deniedUrls` — `allowedUrls` is not accepted at
  // repository scope upstream, so a hand-written one here is left alone rather
  // than retracted. Hooks owns only the `disableAllHooks` switch (hook
  // definitions go to `.github/hooks/*.json`), and only patches it when the
  // `copilotcli` override authors it, so a hand-set value otherwise survives.
  // MCP owns only `disabledMcpServers` (server definitions go to
  // `.github/mcp.json`), recomputed for the servers it writes while names it
  // does not manage keep their state.
  ".github/copilot/settings.json": {
    format: "json",
    // The user's committed Copilot CLI config: refuse to read-modify-write a
    // file we could not parse rather than replacing it with generated output.
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["disableAllHooks"] },
      mcp: { kind: "replace-owned-keys", ownedKeys: ["disabledMcpServers"] },
      // `disabledSkills` is patched only when the `copilotcli` override
      // authors it, so a hand-maintained list otherwise survives.
      permissions: { kind: "replace-owned-keys", ownedKeys: ["deniedUrls", "disabledSkills"] },
    },
  },
  // Copilot CLI user settings (`~/.copilot/settings.json`): the same file the
  // CLI writes its own preferences into, so only the two URL lists, the
  // `defaultPermissionMode` startup mode (patched only when the `copilotcli`
  // override authors it), the `disableAllHooks` switch and
  // `disabledMcpServers` are owned. Permissions also patches `sandbox`,
  // `disabledSkills` and `subagents` only when the `copilotcli` override
  // authors them; `sandbox` and `subagents` are rewritten as the file's own
  // object with only the authored leaves merged in, so `/sandbox` edits and
  // sibling keys survive.
  ".copilot/settings.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["disableAllHooks"] },
      mcp: { kind: "replace-owned-keys", ownedKeys: ["disabledMcpServers"] },
      permissions: {
        kind: "replace-owned-keys",
        ownedKeys: [
          "allowedUrls",
          "deniedUrls",
          "defaultPermissionMode",
          "sandbox",
          "disabledSkills",
          "subagents",
        ],
      },
    },
  },
  // VS Code workspace settings (`.vscode/settings.json`): a general-purpose
  // user/project settings file. Copilot permissions owns only the flat dotted
  // keys listed below (the `chat.tools.*.autoApprove` maps, `chat.permissions.default`,
  // `chat.defaultConfiguration` and the `chat.agent.sandbox.*` leaves; VS Code stores dotted setting keys
  // flat at the top level); every unrelated editor setting is preserved by the
  // shallow merge. The Copilot MCP feature writes a SEPARATE file (the
  // workspace-root `.mcp.json`).
  //
  // Three targets reach this file through the same `permissions` feature —
  // `copilot` (the `chat.tools.*` keys, `chat.permissions.default`,
  // `chat.defaultConfiguration` and the `chat.agent.sandbox.*` keys), `zoocode`
  // (the `zoo-code.*` command lists) and `roo` (the same lists under the
  // archived lineage's `roo-cline.*` spelling) — so `ownedKeys` is their union. They stay independent because a
  // patch only ever names the keys its own adapter builds: generating for one
  // target never mentions the other's keys, and a key is dropped only when its
  // own adapter explicitly retracts it (patch value `undefined`).
  ".vscode/settings.json": {
    format: "jsonc",
    orderedKeys: VSCODE_SETTINGS_ORDERED_KEYS,
    // A general-purpose user file we promise to preserve untouched apart from
    // the managed keys. Refuse to read-modify-write a file we could not
    // fully parse (fail-closed), so a partial JSONC parse can never silently
    // drop unrelated user settings on the write-back — mirroring `.amp/`.
    invalidRootPolicy: "error",
    jsoncParseErrors: "error",
    features: {
      permissions: {
        kind: "replace-owned-keys",
        ownedKeys: [
          "chat.tools.terminal.autoApprove",
          "chat.tools.edits.autoApprove",
          "chat.tools.urls.autoApprove",
          "chat.permissions.default",
          "chat.defaultConfiguration",
          "chat.agent.sandbox.enabled",
          "chat.agent.sandbox.network.allowNetwork",
          "chat.agent.sandbox.network.allowLocalNetwork",
          "chat.agent.sandbox.allowUnsandboxedCommands",
          "chat.agent.sandbox.mcpServers",
          "chat.agent.sandbox.lspServers",
          "chat.agent.sandbox.credentials.authenticategit",
          "chat.agent.sandbox.credentials.authenticategh",
          "chat.agent.sandbox.credentials.envVars",
          "chat.agent.sandbox.fileSystem.allowDevToolAccess",
          "chat.agent.sandbox.fileSystem.userConfiguredPaths",
          "zoo-code.allowedCommands",
          "zoo-code.deniedCommands",
          "roo-cline.allowedCommands",
          "roo-cline.deniedCommands",
        ],
      },
    },
  },
  // Xum MCP config (`.xum/mcp.jsonc` in a repo, `~/.xum/mcp.jsonc` for the
  // user): a JSONC document whose `servers` map rulesync owns. Xum's own
  // Settings → MCP screen writes `enabledPluginServers` (Agent Plugin consent)
  // into the user file, so every other top-level key is preserved and a file
  // that does not fully parse is refused rather than rewritten.
  // https://xum.cdr.dev/config/mcp-servers
  ".xum/mcp.jsonc": {
    format: "jsonc",
    invalidRootPolicy: "error",
    jsoncParseErrors: "error",
    features: {
      mcp: { kind: "replace-owned-keys", ownedKeys: ["servers"] },
    },
  },
  // Factory Droid settings (`.factory/settings.json` in a project and
  // `~/.factory/settings.json` for the user), which `/settings` and `/model`
  // also write. Models owns `customModels`, recomputed from the existing array
  // so only the entries whose ID is Rulesync's change, and `model`, only when
  // the source declares a default. Permissions owns the two command lists and
  // merges the loose `factorydroid` override, whose `hooksDisabled` belongs
  // inside the `hooks` object, so it has a function of its own.
  ".factory/settings.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      models: { kind: "replace-owned-keys", ownedKeys: ["customModels", "model"] },
      permissions: { kind: "custom", policyFunction: "applyFactorydroidPermissions" },
    },
  },
  // Qwen Code settings: `permissions` is recomputed from the existing file
  // (unmanaged-tool entries preserved, managed ones replaced) before being
  // applied, and so are the `tools`/`security`/`skills`/`general` override groups and the MCP
  // feature's `mcp` object (server allow/deny lists). Keys like
  // `disableAllHooks` are only present in the patch when authored, so an
  // existing user value survives an unrelated regeneration.
  ".qwen/settings.json": {
    format: "json",
    features: {
      mcp: { kind: "replace-owned-keys", ownedKeys: ["mcpServers", "mcp"] },
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks", "disableAllHooks"] },
      permissions: {
        kind: "replace-owned-keys",
        ownedKeys: ["permissions", "tools", "security", "skills", "general"],
      },
      // Models owns the `modelProviders` catalog and `providerProtocol`
      // (merged by provider ID, so buckets the source does not declare
      // survive), and, only when the source declares a default, `model` and
      // `security`, both recomputed from the existing file so only
      // `model.name` / `model.baseUrl` and `security.auth.selectedType` change.
      models: {
        kind: "replace-owned-keys",
        ownedKeys: ["modelProviders", "providerProtocol", "model", "security"],
      },
    },
  },
  // AugmentCode settings: `toolPermissions` is recomputed from the existing
  // file (special entries and fail-closed denies preserved) before being
  // applied. Auggie documents the file as JSON with Comments
  // (https://docs.augmentcode.com/cli/config), so it is edited in place the
  // way `.vscode/settings.json` is, with the same fail-closed policies: a
  // file that only partially parses is refused rather than rewritten from a
  // fragment.
  ".augment/settings.json": {
    format: "jsonc",
    invalidRootPolicy: "error",
    jsoncParseErrors: "error",
    features: {
      mcp: { kind: "replace-owned-keys", ownedKeys: ["mcpServers"] },
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
      // `recommendedMarketplaces` / `enabledPlugins` are patched only when the
      // `augmentcode` override authors them, so a hand-set value survives.
      permissions: {
        kind: "replace-owned-keys",
        ownedKeys: ["toolPermissions", "recommendedMarketplaces", "enabledPlugins"],
      },
    },
  },
  // Devin config: `permissions` is recomputed from the existing file
  // (unmanaged-scope entries preserved) before being applied. Hooks are
  // global-scope-only, so they appear only under `.config/devin/`. MCP left
  // this file in v3000.3 for the dedicated (rulesync-owned) mcp_config.json.
  ".devin/config.json": {
    format: "json",
    features: {
      // The repo-level plugin governance lists are patched only when the
      // `devin` override authors them, so a hand-set value survives.
      permissions: {
        kind: "replace-owned-keys",
        ownedKeys: ["permissions", "requiredPlugins", "optionalPlugins", "forbiddenPlugins"],
      },
    },
  },
  ".config/devin/config.json": {
    format: "json",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
      // `sandbox` and `permission_mode` are User Config Only keys upstream, so
      // the permissions feature owns them here and nowhere else; the project
      // file above must not list them.
      permissions: {
        kind: "replace-owned-keys",
        ownedKeys: ["permissions", "sandbox", "permission_mode"],
      },
    },
  },
  // Muse Code user settings (`~/.config/muse/settings.json`): mcp is its only
  // writer (Muse Code documents no project-scoped MCP location; hooks live in
  // `.muse/hooks.json`, which is not emitted). Declared anyway so the write
  // goes through the same codec and ownership enforcement, like the global
  // kilo config. `schema_version` is co-owned because the file is unusable
  // without it — Muse Code fails startup with `malformed settings file` — so
  // the mcp writer bootstraps it on file creation (an existing value is
  // carried over before the patch is applied, so the whole key is owned here).
  ".config/muse/settings.json": {
    format: "json",
    // The user's primary Muse Code config: refuse to read-modify-write a file
    // we could not parse rather than replacing it with generated output.
    invalidRootPolicy: "error",
    features: {
      // `mcpServers` is the alias Muse Code accepts since 0.2.1; the writer
      // patches whichever one spelling the file already uses, never both.
      mcp: {
        kind: "replace-owned-keys",
        ownedKeys: ["mcp_servers", "mcpServers", "schema_version"],
      },
    },
  },
  ".zcode/config.json": ZCODE_CONFIG_DECLARATION,
  ".zcode/cli/config.json": ZCODE_CONFIG_DECLARATION,
  ".zero/config.json": ZERO_CONFIG_DECLARATION,
  ".config/zero/config.json": ZERO_CONFIG_DECLARATION,
  "AppData/Roaming/zero/config.json": ZERO_CONFIG_DECLARATION,
  // Crush's JSON config: `<project>/crush.json` (or its `.crush.json` twin,
  // which the writers resolve to this same declaration) and
  // `~/.config/crush/crush.json`. Both carry the user's providers, models and
  // options beside the rulesync-owned sections, so they are edited in place
  // and an unparseable root is refused rather than replaced. `mcp` and `hooks`
  // are owned outright. Permissions author `permissions.allowed_tools` and
  // `options.disabled_tools` next to the user's other `permissions.*` /
  // `options.*` keys, so that patch deep-merges; both lists are rebuilt in
  // full by the writer and retracted with an explicit `undefined`.
  "crush.json": CRUSH_CONFIG_DECLARATION,
  ".config/crush/crush.json": CRUSH_CONFIG_DECLARATION,
  // IBM Bob settings: the hooks feature owns `hooks` in both the project file
  // (`.bob/settings.json`) and the user file (`~/.bob/settings/settings.json`);
  // the permissions feature owns `approval` and `autoApprove` in the user file
  // only, and the adapter re-spreads the parts of them rulesync does not
  // author. Both files
  // carry unrelated Bob settings, so they are edited in place and an
  // unparseable root is refused rather than replaced with generated output.
  ".bob/settings.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    },
  },
  ".bob/settings/settings.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
      permissions: { kind: "replace-owned-keys", ownedKeys: ["approval", "autoApprove"] },
    },
  },
  // Continue CLI settings: `hooks` is the only rulesync-owned key of
  // `.continue/settings.json` (project) and `~/.continue/settings.json`
  // (user). Both files carry the user's other Continue settings, so they are
  // edited in place and an unparseable root is refused rather than replaced
  // with generated output.
  ".continue/settings.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    },
  },
  // CodeBuddy Code settings: the project file (`.codebuddy/settings.json`) and
  // the user file (`~/.codebuddy/settings.json`) share one layout and carry
  // unrelated CodeBuddy settings (`model`, `env`, ...), so both are edited in
  // place and an unparseable root is refused rather than replaced. Hooks own
  // the `hooks` key; permissions own the `permissions` key, and the adapter
  // re-spreads the sibling keys of that object (`defaultMode`,
  // `additionalDirectories`, ...), plus the top-level groups the `codebuddy`
  // override authors (`autoReview`, `autoMode`, `memory`), re-spread by the
  // adapter so their other keys are kept. Each is only in the patch when
  // authored, so a value the user set by hand survives an unrelated
  // regeneration.
  ".codebuddy/settings.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
      permissions: {
        kind: "replace-owned-keys",
        ownedKeys: ["permissions", "autoReview", "autoMode", "memory"],
      },
    },
  },
  // Freehand's user settings (`~/.freehand/config.json`, or `config.json` at
  // the root of `FREEHAND_HOME`): the model, provider, interface settings and
  // folder trust live beside the two keys rulesync writes, and Freehand's own
  // slash commands and `freehand mcp add` write the file too, so it is edited
  // in place and an unparseable root is refused rather than replaced (Freehand
  // itself refuses to start on one). mcp owns `mcp_servers`, hooks owns
  // `hooks`. There is no project counterpart: a repository cannot change
  // Freehand's settings.
  // https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/config.md
  ".freehand/config.json": FREEHAND_CONFIG_DECLARATION,
  "config.json": FREEHAND_CONFIG_DECLARATION,
  // Warp Factories settings (`factory/factory.yaml`, schema v1alpha1): the
  // team's factory definition root. rulesync owns only the `mcpServers` map
  // (the writer carries Warp-managed `warpId` entries over itself); every other
  // key (`schemaVersion`, `name`, `repositories`, `workerDefaults`, ...) is the
  // team's, and an unparseable root is refused rather than replaced.
  // https://docs.warp.dev/factories/factory-as-code/
  "factory/factory.yaml": {
    format: "yaml",
    invalidRootPolicy: "error",
    features: {
      mcp: { kind: "replace-owned-keys", ownedKeys: ["mcpServers"] },
    },
  },
  // Kimchi keeps one file per feature, and each holds something of the user's
  // too: `settings` and `imports` in `mcp.json` (JSONC), `defaultMode` and the
  // rules Kimchi saves itself in `permissions.json`, `disableAllHooks` in
  // `hooks.json` (project only). A file that does not parse is refused.
  // https://github.com/getkimchi/kimchi/blob/v1.70.1/docs/project-trust.md
  ".kimchi/mcp.json": KIMCHI_MCP_DECLARATION,
  ".config/kimchi/harness/mcp.json": KIMCHI_MCP_DECLARATION,
  ".kimchi/permissions.json": KIMCHI_PERMISSIONS_DECLARATION,
  ".config/kimchi/harness/permissions.json": KIMCHI_PERMISSIONS_DECLARATION,
  ".kimchi/hooks.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    },
  },
  // fx hooks: the project file (`.fx/hooks.json`) and the user file
  // (`~/.fx/hooks.json`) share one layout. The user file may also hold
  // per-workspace hooks (`workspaces`) and the `claude_settings` switch, so
  // both are edited in place, the `hooks` key is the only one rulesync owns,
  // and an unparseable root is refused rather than replaced.
  // https://github.com/vercel-labs/fx/blob/v0.0.20/src/hooks/config.zig
  ".fx/hooks.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    },
  },
  // fx user settings (`~/.fx/settings.json`): fx keeps every user preference
  // there (`permission_mode`, `providers`, `tool_placement`, ...) and the
  // per-workspace entries under `workspaces`, so the file is edited in place,
  // the global `permission` object is the only key rulesync owns (never
  // `workspaces[*].permission`), and an unparseable root is refused rather
  // than replaced.
  // https://github.com/vercel-labs/fx/blob/v0.0.21/src/core/config/config_runtime.zig
  ".fx/settings.json": {
    format: "json",
    invalidRootPolicy: "error",
    orderedKeys: PERMISSION_MAP_ORDERED_KEYS,
    features: {
      permissions: { kind: "replace-owned-keys", ownedKeys: ["permission"] },
    },
  },
  // Command Code settings: the project file (`.commandcode/settings.json`) and
  // the user file (`~/.commandcode/settings.json`) share one layout and carry
  // unrelated Command Code settings (`model`, `env`, ...), so both are edited
  // in place and an unparseable root is refused rather than replaced. Hooks
  // own the `hooks` key outright; permissions own the `permissions` key, and
  // the adapter itself re-spreads the user's `defaultMode` and the other
  // sibling keys of that object into the regenerated value.
  ".commandcode/settings.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
      permissions: { kind: "replace-owned-keys", ownedKeys: ["permissions"] },
    },
  },
  // Codewhale config: global hooks live in the `[hooks]` table of the user
  // config beside every other Codewhale setting. The hooks writer owns that
  // table, carrying its own settings (`enabled`, `default_timeout_secs`,
  // `working_dir`) over from the existing file. Project permissions own the
  // top-level `allow_shell` key of the per-project overlay, which they only
  // ever set to `false`, and global permissions own the `[auto_review]` table
  // of the user config, replaced only when the `codewhale.auto_review`
  // override is set. In both scopes permissions also own the top-level
  // `approval_policy` and `sandbox_mode` keys, set only when the matching
  // `codewhale.*` override is. An unparseable root is refused rather than
  // replaced.
  // jcode user config (`~/.jcode/config.toml`): hooks own the `[hooks]` table,
  // and the adapter re-spreads that table's settings and the command keys it
  // does not author. Every other jcode setting lives in the same file, so an
  // unparseable root is refused rather than replaced.
  // https://github.com/1jehuang/jcode/blob/master/docs/HOOKS.md
  ".jcode/config.toml": {
    format: "toml",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    },
  },
  // jcode MCP config (`.jcode/mcp.json` in a repo, `~/.jcode/mcp.json` for the
  // user): the server map lives under `mcpServers` or jcode's historical
  // `servers` key (one of the two; jcode rejects a file with both), and jcode's
  // own `jcode mcp` commands rewrite the file, so every other key is kept and a
  // file that does not parse is refused rather than replaced.
  // https://github.com/1jehuang/jcode/blob/master/docs/MCP_REMOTE.md
  ".jcode/mcp.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      mcp: { kind: "replace-owned-keys", ownedKeys: ["mcpServers", "servers"] },
    },
  },
  [CODEWHALE_CONFIG_SHARED_FILE_KEY]: {
    format: "toml",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
      permissions: {
        kind: "replace-owned-keys",
        ownedKeys: ["allow_shell", "approval_policy", "sandbox_mode", "auto_review"],
      },
    },
  },
  // Cursor IDE (Agents Window) allowlists, the same relative path in both
  // scopes (`<workspace>/.cursor/permissions.json`, `~/.cursor/permissions.json`).
  // Written only under the `cursor.ideAllowlists` opt-in. Permissions owns the
  // two allowlists; `autoRun` (Auto-review steering) and any other key stay
  // the user's. Cursor reads the file as JSONC, so comments are kept by editing
  // in place, and an unparseable file fails closed rather than being replaced.
  // https://docs.grok.com/build/agents-window/reference/permissions
  ".cursor/permissions.json": {
    format: "jsonc",
    invalidRootPolicy: "error",
    jsoncParseErrors: "error",
    features: {
      permissions: {
        kind: "replace-owned-keys",
        ownedKeys: ["terminalAllowlist", "mcpAllowlist"],
      },
    },
  },
  // Letta Code settings: the project file (`.letta/settings.json`) and the
  // user file (`~/.letta/settings.json`) share one layout and carry unrelated
  // Letta Code settings (model, UI preferences, ...), so both are edited in
  // place and an unparseable root is refused rather than replaced. Hooks own
  // the `hooks` key (the adapter carries its `disabled` switch over);
  // permissions own the `permissions` key, and the adapter re-spreads the
  // sibling keys of that object (`mode`, `additionalDirectories`, ...).
  ".letta/settings.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
      permissions: { kind: "replace-owned-keys", ownedKeys: ["permissions"] },
    },
  },
  // Snowflake Cortex Code hooks: `hooks` is the only rulesync-owned key. The
  // project file (`.cortex/settings.json`) carries unrelated Cortex settings,
  // and the user file (`~/.snowflake/cortex/hooks.json`) lives in the
  // CLI-owned config tree, so both are edited in place and an unparseable root
  // is refused rather than replaced with generated output.
  ".cortex/settings.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    },
  },
  ".snowflake/cortex/hooks.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    },
  },
  // Qoder settings (project and user); see {@link QODER_SETTINGS_DECLARATION}.
  ".qoder/settings.json": QODER_SETTINGS_DECLARATION,
  // Qoder CN user settings (`~/.qoder-cn/settings.json`), the same layout.
  ".qoder-cn/settings.json": QODER_SETTINGS_DECLARATION,
  // Codebuff (Freebuff) user hooks (`~/.agents/hooks.json`): `hooks` is the
  // only rulesync-owned key. Freebuff Desktop's Settings and the CLI's
  // `/import` write hooks into the same file, so any other top-level key
  // survives and an unparseable root is refused rather than replaced.
  ".agents/hooks.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    },
  },
  // DeepCode user hooks (`~/.deepcode/hooks.json`): `hooks` is the only key
  // DeepCode reads, but the file is the user's own, so any other top-level key
  // survives and an unparseable root is refused rather than replaced.
  ".deepcode/hooks.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    },
  },
  // TRAE hooks (`.trae/hooks.json`, project and user scope): `hooks` is the
  // only rulesync-owned key, so `version` and any other top-level key the IDE
  // writes survive, and an unparseable root is refused rather than replaced.
  ".trae/hooks.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
    },
  },
  // TRAE's global permission file (`~/.trae/permission/global.json`) also holds
  // the user's custom permission mode (`shellSandbox`, `approval.reviewer`,
  // `sceneRules`, ...) and `resourceAuthorization.filesystem`, so it is edited
  // in place and an unparseable root is refused. The permissions adapter
  // re-spreads both owned objects and only rewrites `approval.commandRules`,
  // `approval.mcpRules` and `resourceAuthorization.network.allow` / `deny`.
  ".trae/permission/global.json": {
    format: "json",
    invalidRootPolicy: "error",
    features: {
      permissions: {
        kind: "replace-owned-keys",
        ownedKeys: ["customProfiles", "resourceAuthorization"],
      },
    },
  },
  // Kiro agent config: `allowedTools`/`toolsSettings` (and, for `kiro-cli` /
  // `kiro-ide`, the V3 `permissions` block) are recomputed from the existing
  // file (existing tools, settings and unmanaged rules folded in) before being
  // applied.
  ".kiro/agents/default.json": {
    format: "json",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["hooks"] },
      permissions: {
        kind: "replace-owned-keys",
        ownedKeys: ["allowedTools", "toolsSettings", "permissions"],
      },
    },
  },
  ".amp/settings.json": AMP_SETTINGS_DECLARATION,
  ".config/amp/settings.json": AMP_SETTINGS_DECLARATION,
  "opencode.json": OPENCODE_CONFIG_DECLARATION,
  ".config/opencode/opencode.json": OPENCODE_CONFIG_DECLARATION,
  ".mimocode/mimocode.json": MIMOCODE_CONFIG_DECLARATION,
  ".config/mimocode/mimocode.json": MIMOCODE_CONFIG_DECLARATION,
  // Kilo config (`kilo.json` / preferred `kilo.jsonc` twin): `instructions` is
  // recomputed from the existing list before being applied. MCP replaces `mcp`
  // and the legacy `tools` map wholesale, but deep-merges its `{server}_{tool}`
  // tool filters into `permission`, the block the permissions feature writes
  // too — each key it retracts is spelled out as `undefined`.
  "kilo.json": {
    format: "jsonc",
    jsoncParseErrors: "error",
    orderedKeys: PERMISSION_MAP_ORDERED_KEYS,
    features: {
      mcp: KILO_MCP_POLICY,
      rules: { kind: "replace-owned-keys", ownedKeys: ["instructions"] },
    },
  },
  // Global Kilo config: mcp is its only gateway writer (rules registers
  // instructions in project scope only) — it is declared anyway so the write
  // goes through the same codec and ownership enforcement.
  ".config/kilo/kilo.json": {
    format: "jsonc",
    jsoncParseErrors: "error",
    orderedKeys: PERMISSION_MAP_ORDERED_KEYS,
    features: {
      mcp: KILO_MCP_POLICY,
    },
  },
  // Goose user config (`~/.config/goose/config.yaml`): the file holds the
  // user's model/provider settings alongside `extensions:`, and `extensions:`
  // itself is co-owned — Goose's `builtin`/`platform` extensions (`developer`,
  // `memory`, ...) live there next to the MCP servers rulesync manages. The
  // block is recomputed from the existing file (non-MCP extensions carried
  // over) before being applied, so the whole key is owned here.
  ".config/goose/config.yaml": {
    format: "yaml",
    // The user's primary Goose config: refuse to read-modify-write a file we
    // could not parse rather than replacing it with generated output.
    invalidRootPolicy: "error",
    features: {
      mcp: { kind: "replace-owned-keys", ownedKeys: ["extensions"] },
      // `slash_commands` registers generated recipes as `/name` commands. It is
      // co-owned the same way: the list is recomputed from the existing file
      // (entries pointing outside the rulesync-managed recipes directory carried
      // over) before being applied, so the whole key is owned here.
      commands: { kind: "replace-owned-keys", ownedKeys: ["slash_commands"] },
      // The default model: `active_provider` plus that provider's entry in the
      // `providers` map, which also holds the entries Goose writes for every
      // other provider it has configured. The map is recomputed from the
      // existing file (other entries, and other fields of this one, carried
      // over) before being applied, so the whole key is owned here.
      models: { kind: "replace-owned-keys", ownedKeys: ["active_provider", "providers"] },
    },
  },
  // Codex CLI config: hooks/mcp/permissions each own an exclusive top-level
  // key. `features` (hooks' legacy `codex_hooks` cleanup) and `mcp_servers`
  // (per-server approval-state preservation) are recomputed from the existing
  // file before being applied, so the whole key is owned here.
  [CODEXCLI_CONFIG_SHARED_FILE_KEY]: {
    format: "toml",
    features: {
      hooks: { kind: "replace-owned-keys", ownedKeys: ["features"] },
      mcp: { kind: "replace-owned-keys", ownedKeys: ["mcp_servers"] },
      permissions: {
        kind: "replace-owned-keys",
        ownedKeys: ["permissions", "default_permissions", ...CODEXCLI_OVERRIDE_KEYS],
      },
    },
  },
  // Grok Build CLI config: mcp owns `mcp_servers` and the global-only
  // `disabled_mcp_tools`; permissions owns the
  // fine-grained `permission` allow/ask/deny arrays, the coarse `ui`
  // fallback and the global-only `toolset` domain lists. They are recomputed from the existing file (unmanaged entries
  // preserved) before being applied.
  [GROKBUILD_CONFIG_SHARED_FILE_KEY]: {
    format: "toml",
    features: {
      // `disabled_mcp_tools` is recomputed per server: entries for servers
      // Rulesync does not declare (e.g. written by Grok's `/mcps` UI) survive.
      mcp: { kind: "replace-owned-keys", ownedKeys: ["mcp_servers", "disabled_mcp_tools"] },
      // `ui` and `toolset` are recomputed from the existing file, so only
      // `[ui] permission_mode` and the `[toolset]` domain lists change.
      permissions: { kind: "replace-owned-keys", ownedKeys: ["permission", "ui", "toolset"] },
    },
  },
  // Mistral Vibe config: mcp
  // owns `mcp_servers`; permissions owns `tools`/`enabled_tools`/`disabled_tools`/`enable_subagents`/`outside_workdir`.
  // `tools` is recomputed from the existing file (unmanaged tool entries and
  // sensitive-pattern overrides preserved) before being applied.
  [VIBE_CONFIG_SHARED_FILE_KEY]: {
    format: "toml",
    features: {
      mcp: { kind: "replace-owned-keys", ownedKeys: ["mcp_servers"] },
      permissions: {
        kind: "replace-owned-keys",
        ownedKeys: [
          "tools",
          "enabled_tools",
          "disabled_tools",
          "enable_subagents",
          "outside_workdir",
        ],
      },
    },
  },
  [KIMI_CODE_CONFIG_SHARED_FILE_KEY]: KIMI_CODE_CONFIG_DECLARATION,
  [KIMI_CODE_HOME_CONFIG_SHARED_FILE_KEY]: KIMI_CODE_CONFIG_DECLARATION,
  [KIMI_CODE_LOCAL_CONFIG_SHARED_FILE_KEY]: KIMI_CODE_LOCAL_CONFIG_DECLARATION,
  "kimi.plugin.json": KIMI_CODE_PLUGIN_MANIFEST_DECLARATION,
  ".kimi-plugin/plugin.json": KIMI_CODE_PLUGIN_MANIFEST_DECLARATION,
  [REASONIX_PROJECT_CONFIG_SHARED_FILE_KEY]: REASONIX_CONFIG_DECLARATION,
  [REASONIX_GLOBAL_CONFIG_SHARED_FILE_KEY]: REASONIX_CONFIG_DECLARATION,
  [DEEPCODE_PROJECT_CONFIG_SHARED_FILE_KEY]: DEEPCODE_CONFIG_DECLARATION,
  [DEEPCODE_GLOBAL_CONFIG_SHARED_FILE_KEY]: DEEPCODE_CONFIG_DECLARATION,
  [ROVODEV_CONFIG_SHARED_FILE_KEY]: {
    format: "yaml",
    features: {
      // The `mcp` block is recomputed from the existing file before being
      // applied (`disabledMcpServers` is rulesync-managed, and `mcpConfigPath`
      // is authored in project scope when it is absent; user keys like
      // `allowedMcpServers` — and a `mcpConfigPath` the user set — are carried
      // over), so the whole key is owned here — same shape as the Hermes
      // plugins writer. The servers themselves live in `mcp.json`; this
      // feature reaches the file as an auxiliary writer.
      mcp: { kind: "replace-owned-keys", ownedKeys: ["mcp"] },
      // Likewise recomputed: the generated levels are merged over the existing
      // `toolPermissions` block before the patch is applied.
      permissions: { kind: "replace-owned-keys", ownedKeys: ["toolPermissions"] },
    },
  },
  // Rovo CLI's user config (`~/.rovo/config.yml`, global scope only): the same
  // `mcp` and `toolPermissions` blocks as Rovo Dev's, recomputed the same way.
  [ROVO_CONFIG_SHARED_FILE_KEY]: {
    format: "yaml",
    features: {
      mcp: { kind: "replace-owned-keys", ownedKeys: ["mcp"] },
      permissions: { kind: "replace-owned-keys", ownedKeys: ["toolPermissions"] },
    },
  },
  // OpenClaw's Gateway config (`~/.openclaw/openclaw.json`, JSON5): it also
  // holds credentials, channels, agents and every other Gateway setting, and
  // the Gateway refuses to start on a config it cannot validate, so a file
  // rulesync cannot parse is refused instead of being replaced. The `mcp`
  // block is recomputed from the existing file before being applied — servers
  // rulesync does not own and siblings such as `mcp.sessionIdleTtlMs` are
  // carried over — so the whole key is owned here.
  [OPENCLAW_CONFIG_SHARED_FILE_KEY]: {
    format: "json5",
    invalidRootPolicy: "error",
    features: {
      mcp: { kind: "replace-owned-keys", ownedKeys: ["mcp"] },
    },
  },
};

/**
 * The declaration of a gateway-managed shared file, or an error naming the
 * undeclared file.
 */
function getDeclarationOrThrow(fileKey: string): SharedConfigFileDeclaration {
  const declaration = SHARED_CONFIG_OWNERSHIP[fileKey];
  if (!declaration) {
    throw new Error(
      `Shared config file '${fileKey}' has no SHARED_CONFIG_OWNERSHIP declaration; ` +
        `declare its writers and policies before writing it through the gateway.`,
    );
  }
  return declaration;
}

/** {@link parseSharedConfig} under a declaration's codec and policies. */
function parseWithDeclaration({
  declaration,
  fileContent,
  filePath,
}: {
  declaration: SharedConfigFileDeclaration;
  fileContent: string;
  filePath?: string | undefined;
}): SharedConfigDocument {
  return parseSharedConfig({
    format: declaration.format,
    fileContent,
    filePath,
    ...(declaration.invalidRootPolicy !== undefined && {
      invalidRootPolicy: declaration.invalidRootPolicy,
    }),
    ...(declaration.jsoncParseErrors !== undefined && {
      jsoncParseErrors: declaration.jsoncParseErrors,
    }),
  });
}

/**
 * Parse a gateway-managed shared file under its `SHARED_CONFIG_OWNERSHIP`
 * declaration — its format and its invalid-root and JSONC-error policies — so
 * a reader never re-spells what the declaration already states. Throws when
 * the file is undeclared, and otherwise as {@link parseSharedConfig} does.
 */
export function parseSharedConfigFile({
  fileKey,
  fileContent,
  filePath,
}: {
  fileKey: string;
  fileContent: string;
  filePath?: string | undefined;
}): SharedConfigDocument {
  return parseWithDeclaration({
    declaration: getDeclarationOrThrow(fileKey),
    fileContent,
    filePath,
  });
}

/**
 * The keys a declaration ensures, added to `document` when it lacks them and
 * placed in front of every key it has. A document that states all of them —
 * with whatever value — comes back as it is, and no key of the document
 * moves: the whole-document writer emits keys in this order, and the JSONC
 * edit path is told which keys lead (see {@link serializeSharedConfig}).
 */
function withEnsuredKeys({
  document,
  ensuredKeys,
}: {
  document: SharedConfigDocument;
  ensuredKeys: Readonly<Record<string, unknown>>;
}): SharedConfigDocument {
  const missing = Object.entries(ensuredKeys).filter(
    ([key]) => !isPrototypePollutionKey(key) && !Object.hasOwn(document, key),
  );
  if (missing.length === 0) return document;
  return { ...Object.fromEntries(missing), ...document };
}

function serializeDeclaredSharedConfig({
  declaration,
  document,
  existingContent,
  filePath,
  logger,
}: {
  declaration: SharedConfigFileDeclaration;
  document: SharedConfigDocument;
  existingContent: string;
  filePath: string;
  logger: Logger | undefined;
}): string {
  const ensuredKeys = declaration.ensuredKeys ?? {};
  return serializeSharedConfig({
    format: declaration.format,
    document: withEnsuredKeys({ document, ensuredKeys }),
    existingContent,
    leadingKeys: Object.keys(ensuredKeys),
    orderedKeys: declaration.orderedKeys,
    filePath,
    logger,
  });
}

/**
 * Serialize a merged document back over a gateway-managed shared file, under
 * that file's declaration: its format, and the keys the gateway ensures on it
 * (see {@link SharedConfigFileDeclaration.ensuredKeys}). This is the one
 * write path of the gateway — {@link applySharedConfigPatch} ends in it, and a
 * feature whose policy is `custom` serializes its own merge through it — so a
 * key the gateway ensures is emitted whichever feature writes the file.
 * Throws when the file is undeclared. A JSONC file that had to be written
 * whole is warned about through `logger`, named by `filePath` when given and
 * by `fileKey` otherwise (see {@link serializeSharedConfig}).
 */
export function serializeSharedConfigFile({
  fileKey,
  document,
  existingContent,
  filePath,
  logger,
}: {
  fileKey: string;
  document: SharedConfigDocument;
  existingContent: string;
  filePath?: string | undefined;
  logger?: Logger | undefined;
}): string {
  const declaration = getDeclarationOrThrow(fileKey);
  return serializeDeclaredSharedConfig({
    declaration,
    document,
    existingContent,
    filePath: filePath ?? fileKey,
    logger,
  });
}

/**
 * A patch value for an owned key that holds a map of managed entries: the map
 * itself, or `undefined` when it is empty, which retracts the key instead of
 * leaving an empty object behind (`applySharedConfigPatch` deletes a key whose patch value is `undefined`).
 */
export function undefinedWhenEmpty<T extends Record<string, unknown>>(entries: T): T | undefined {
  return Object.keys(entries).length > 0 ? entries : undefined;
}

/**
 * Execute a feature's declared write to a gateway-managed shared file: parse
 * the existing content, merge the patch under the feature's declared policy,
 * and serialize it back over the existing content (see
 * {@link serializeSharedConfigFile}, which adds the keys the file's declaration
 * ensures and keeps a JSONC file's comments and formatting outside the spans
 * the merge actually changed). Throws when the
 * file or feature is undeclared, when a
 * `replace-owned-keys` patch strays outside its owned keys, or when the
 * feature's policy is `custom` (those calls go to the named policy function
 * instead).
 */
export function applySharedConfigPatch({
  fileKey,
  feature,
  existingContent,
  patch,
  filePath,
  logger,
}: {
  fileKey: string;
  feature: Feature;
  existingContent: string;
  patch: SharedConfigDocument;
  filePath?: string | undefined;
  logger?: Logger | undefined;
}): string {
  const declaration = getDeclarationOrThrow(fileKey);
  const policy = declaration.features[feature];
  if (!policy) {
    throw new Error(
      `Feature '${feature}' declares no ownership of '${fileKey}'; ` +
        `add it to SHARED_CONFIG_OWNERSHIP before writing.`,
    );
  }
  if (policy.kind === "custom") {
    throw new Error(
      `Feature '${feature}' writes '${fileKey}' through its dedicated policy function ` +
        `'${policy.policyFunction}' in shared-config-gateway.ts, not applySharedConfigPatch.`,
    );
  }

  const base = parseWithDeclaration({ declaration, fileContent: existingContent, filePath });

  if (policy.kind === "replace-owned-keys") {
    const unowned = Object.keys(patch).filter((key) => !policy.ownedKeys.includes(key));
    if (unowned.length > 0) {
      throw new Error(
        `Feature '${feature}' tried to write undeclared keys [${unowned.join(", ")}] to ` +
          `'${fileKey}'; extend its ownedKeys declaration if that ownership is intended.`,
      );
    }
    // An owned key set to `undefined` is removed from the document — the way a
    // feature retracts a key it owns (e.g. a regeneration that yields no
    // entries) without ever being able to touch keys it doesn't own.
    const document = mergeSharedConfigShallow({ base, patch });
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) {
        delete document[key];
      }
    }
    return serializeDeclaredSharedConfig({
      declaration,
      document,
      existingContent,
      filePath: filePath ?? fileKey,
      logger,
    });
  }

  const merged = mergeSharedConfigDeep({ base, patch });
  for (const key of policy.replaceKeys ?? []) {
    if (patch[key] !== undefined) {
      merged[key] = sanitizeSharedConfigValue(patch[key]);
    }
  }
  return serializeDeclaredSharedConfig({
    declaration,
    document: merged,
    existingContent,
    filePath: filePath ?? fileKey,
    logger,
  });
}

type SharedConfigKeyOperation = {
  action: "write" | "delete";
  /** The top-level key the operation falls under: `keyPath[0]`. */
  key: string;
  /**
   * The key the operation adds, changes or removes, as segments from the
   * document root: `[key]` for a whole top-level key, longer for a key Rulesync
   * merges into below the top level.
   */
  keyPath: string[];
};

/**
 * The top-level keys a feature owns outright in a declared shared file: every
 * `replace-owned-keys` key and every `deep-merge` `replaceKeys` entry. A
 * `deep-merge` or `custom` policy otherwise shares its keys with the user at
 * entry depth, so those keys are compared below the top level instead.
 */
function whollyOwnedKeys(declaration: SharedConfigFileDeclaration): Set<string> {
  return new Set(
    Object.values(declaration.features).flatMap((policy) => {
      if (policy.kind === "replace-owned-keys") return policy.ownedKeys;
      if (policy.kind === "deep-merge") return policy.replaceKeys ?? [];
      return [];
    }),
  );
}

/**
 * Compare one value of the document before and after a write. Two plain
 * objects are compared key by key, sorted, so the change is reported at the
 * deepest key it touches; anything else (arrays, scalars, or a value that
 * changed type) is compared whole. An `ordered` value is compared whole, its
 * key order included, so a write that only reorders it is reported too.
 */
function diffSharedConfigValue({
  keyPath,
  before,
  after,
  operations,
  whole = false,
  ordered = false,
}: {
  keyPath: string[];
  before: { present: boolean; value: unknown };
  after: { present: boolean; value: unknown };
  operations: SharedConfigKeyOperation[];
  /** Compare the value whole even when both sides are objects. */
  whole?: boolean;
  /** A value whose key order carries meaning (see `SharedConfigFileDeclaration.orderedKeys`). */
  ordered?: boolean;
}): void {
  const key = keyPath[0] ?? "";
  if (!after.present) {
    if (before.present) operations.push({ action: "delete", key, keyPath });
    return;
  }
  if (!before.present) {
    operations.push({ action: "write", key, keyPath });
    return;
  }
  if (!whole && !ordered && isPlainObject(before.value) && isPlainObject(after.value)) {
    diffSharedConfigObject({ keyPath, before: before.value, after: after.value, operations });
    return;
  }
  if (
    !structuredValuesEquivalent({
      expected: after.value,
      existing: before.value,
      orderedKeyPaths: ordered ? [[]] : [],
    })
  ) {
    operations.push({ action: "write", key, keyPath });
  }
}

function diffSharedConfigObject({
  keyPath,
  before,
  after,
  operations,
  wholeKeys,
  orderedKeys,
}: {
  keyPath: string[];
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  operations: SharedConfigKeyOperation[];
  /** Keys of this object compared whole even when both sides are objects. */
  wholeKeys?: ReadonlySet<string>;
  /** Keys of this object compared whole, key order included. */
  orderedKeys?: ReadonlySet<string>;
}): void {
  for (const key of uniq([...Object.keys(before), ...Object.keys(after)]).toSorted()) {
    diffSharedConfigValue({
      keyPath: [...keyPath, key],
      before: { present: Object.hasOwn(before, key), value: before[key] },
      after: { present: Object.hasOwn(after, key), value: after[key] },
      operations,
      whole: wholeKeys?.has(key) ?? false,
      ordered: orderedKeys?.has(key) ?? false,
    });
  }
}

/**
 * What a write of a gateway-managed shared file does to its keys, sorted by
 * key path: `write` for a key the new content adds or changes, `delete` for
 * one it removes. A top-level key Rulesync owns outright there (see
 * {@link whollyOwnedKeys}) is reported whole, and so is a key whose order the
 * tool reads (`orderedKeys`), which a write that only reorders it changes too.
 * Every other key is one the write merges into, leaving the user's entries as
 * they are, so whatever differs there is Rulesync's change, and it is reported
 * at the deepest key it touches: a removed `permissions.deny` of `.claude/settings.json` is a
 * `delete` of `["permissions", "deny"]`. Returns an empty list for an
 * undeclared file, and for content either side of which cannot be read as a
 * document — the file-level write still describes that case.
 */
export function diffSharedConfigOwnedKeys({
  fileKey,
  existingContent,
  newContent,
}: {
  fileKey: string;
  existingContent: string;
  newContent: string;
}): SharedConfigKeyOperation[] {
  const declaration = SHARED_CONFIG_OWNERSHIP[fileKey];
  if (!declaration) return [];

  const parse = (fileContent: string): SharedConfigDocument =>
    parseWithDeclaration({ declaration, fileContent });
  let before: SharedConfigDocument;
  let after: SharedConfigDocument;
  try {
    before = parse(existingContent);
    after = parse(newContent);
  } catch {
    return [];
  }

  const operations: SharedConfigKeyOperation[] = [];
  diffSharedConfigObject({
    keyPath: [],
    before,
    after,
    operations,
    wholeKeys: whollyOwnedKeys(declaration),
    orderedKeys: new Set(declaration.orderedKeys),
  });
  return operations;
}

// ---------------------------------------------------------------------------
// `.claude/settings.json` custom policy
// ---------------------------------------------------------------------------
// Both `ignore` (writes `Read(...)` into `permissions.deny`) and `permissions`
// (writes the whole `allow`/`ask`/`deny`) read-modify-write the `permissions`
// block. The entry format, the merge, and the cross-feature ownership rule
// (permissions' explicit `Read` rules win over ignore-derived `Read` denies)
// live here once so each feature just states its intent and never reasons
// about the other's existence.

const READ_TOOL_NAME = "Read";

/**
 * Run-scoped keys under which `ignore` and `permissions` share `Read(...)` /
 * `read_file(...)` entries for a config file both write in the same generate
 * run (see `recordRunSharedEntries` in `utils/warned-once.ts`).
 */
export const ignoreReadDeniesKey = (filePath: string): string => `ignore-read-denies:${filePath}`;

export const permissionsReadEntriesKey = (filePath: string): string =>
  `permissions-read-entries:${filePath}`;

export const permissionsReadAskEntriesKey = (filePath: string): string =>
  `permissions-read-ask-entries:${filePath}`;

export const permissionsReadDenyEntriesKey = (filePath: string): string =>
  `permissions-read-deny-entries:${filePath}`;

// `readToolName` lets a target whose rule vocabulary names the read tool
// differently (Reasonix: `read_file`) reuse the same entry format and merge.
export const isReadDenyEntry = (entry: string, readToolName: string = READ_TOOL_NAME): boolean =>
  entry.startsWith(`${readToolName}(`) && entry.endsWith(")");

/**
 * Whether `entry` is a read rule for `readToolName`, either patterned
 * (`Read(.env)`) or the bare catch-all (`Read`).
 */
export const isReadRuleEntry = (entry: string, readToolName: string = READ_TOOL_NAME): boolean =>
  entry === readToolName || isReadDenyEntry(entry, readToolName);

/**
 * Normalize ignore's catch-all spelling (`Read(*)`) to permissions' bare form
 * (`Read`) when matching entries across the two features.
 */
export const normalizeReadEntry = (entry: string, readToolName: string = READ_TOOL_NAME): string =>
  entry === `${readToolName}(*)` ? readToolName : entry;

/** The normalized form (see {@link normalizeReadEntry}) of every entry. */
export const normalizedReadEntrySet = (
  entries: Iterable<string>,
  readToolName: string = READ_TOOL_NAME,
): Set<string> => new Set([...entries].map((entry) => normalizeReadEntry(entry, readToolName)));

/** The most overridden ignore deny entries {@link formatOverriddenReadDenies} names. */
const MAX_OVERRIDDEN_READ_DENIES_NAMED = 5;

/**
 * Format overridden ignore deny entries for warning logs, capping the list so
 * thousands of patterns do not emit one huge line.
 */
export const formatOverriddenReadDenies = (entries: readonly string[]): string => {
  const named = entries
    .slice(0, MAX_OVERRIDDEN_READ_DENIES_NAMED)
    .map((entry) => quoteValueForWarning(entry));
  const remaining = entries.length - named.length;
  return remaining > 0 ? `${named.join(", ")} and ${remaining} more` : named.join(", ");
};

/**
 * Return the deduplicated ignore-derived deny entries that same-run
 * permissions rules allow (not `deny` or `ask`). `ask` entries keep ignore's
 * deny until the permissions step replaces them.
 */
export const findOverriddenReadDenies = (params: {
  readDenies: readonly string[];
  readToolName?: string;
  permissionsReadEntries: ReadonlySet<string>;
  permissionsReadAskEntries?: ReadonlySet<string>;
  permissionsReadDenyEntries: ReadonlySet<string>;
}): string[] => {
  const {
    readDenies,
    readToolName = READ_TOOL_NAME,
    permissionsReadEntries,
    permissionsReadAskEntries,
    permissionsReadDenyEntries,
  } = params;
  const normalizedEntries = normalizedReadEntrySet(permissionsReadEntries, readToolName);
  const normalizedAsks = normalizedReadEntrySet(permissionsReadAskEntries ?? [], readToolName);
  const normalizedDenies = normalizedReadEntrySet(permissionsReadDenyEntries, readToolName);
  return uniq(
    readDenies.filter((entry) => {
      const normalized = normalizeReadEntry(entry, readToolName);
      return (
        normalizedEntries.has(normalized) &&
        !normalizedDenies.has(normalized) &&
        !normalizedAsks.has(normalized)
      );
    }),
  );
};

export const buildReadDenyEntry = (
  pattern: string,
  readToolName: string = READ_TOOL_NAME,
): string => `${readToolName}(${pattern})`;

const parsePermissionsBlock = (
  settings: ClaudeSettingsJson,
): { allow: string[]; ask: string[]; deny: string[] } => {
  const permissions = settings.permissions ?? {};
  return {
    allow: permissions.allow ?? [],
    ask: permissions.ask ?? [],
    deny: permissions.deny ?? [],
  };
};

// Empty arrays are omitted so the file never carries an empty allow/ask/deny key.
// Other top-level keys (e.g. `hooks`) and other keys under `permissions` are kept.
const withPermissions = (
  settings: ClaudeSettingsJson,
  next: { allow: string[]; ask: string[]; deny: string[] },
): ClaudeSettingsJson => {
  const permissions: Record<string, unknown> = { ...settings.permissions };
  const assign = (key: "allow" | "ask" | "deny", values: string[]): void => {
    if (values.length > 0) {
      permissions[key] = values;
    } else {
      delete permissions[key];
    }
  };
  assign("allow", next.allow);
  assign("ask", next.ask);
  assign("deny", next.deny);
  return { ...settings, permissions };
};

// Non-`Read` deny entries belong to the permissions feature and are preserved;
// `Read(...)` denies are replaced wholesale since the ignore source owns them.
// When a same-run `permissions` step also writes this file, ignore leaves out
// entries permissions allows (keeping `deny` and `ask` denies, and the denies of
// allowed patterns that are on disk, until permissions runs so an interrupted
// run stays fail-closed, while not re-adding an `ask` deny once `ask` is already
// on disk) and preserves permissions' own denies so
// `generate` and `--check` agree.
export const applyIgnoreReadDenies = (params: {
  settings: ClaudeSettingsJson;
  readDenies: string[];
  readToolName?: string;
  permissionsReadEntries?: ReadonlySet<string>;
  permissionsReadAskEntries?: ReadonlySet<string>;
  permissionsReadDenyEntries?: ReadonlySet<string>;
}): ClaudeSettingsJson => {
  const {
    settings,
    readDenies,
    readToolName = READ_TOOL_NAME,
    permissionsReadEntries,
    permissionsReadAskEntries,
    permissionsReadDenyEntries,
  } = params;
  const current = parsePermissionsBlock(settings);
  const normalizedEntries = permissionsReadEntries
    ? normalizedReadEntrySet(permissionsReadEntries, readToolName)
    : undefined;
  const normalizedAsks = permissionsReadAskEntries
    ? normalizedReadEntrySet(permissionsReadAskEntries, readToolName)
    : undefined;
  const normalizedDenies = permissionsReadDenyEntries
    ? normalizedReadEntrySet(permissionsReadDenyEntries, readToolName)
    : undefined;
  const currentDenySet = new Set(current.deny);
  const normalizedCurrentDenySet = normalizedReadEntrySet(current.deny, readToolName);
  const normalizedCurrentAskSet = normalizedReadEntrySet(current.ask, readToolName);
  const effectiveReadDenies = normalizedEntries
    ? readDenies.filter((entry) => {
        const normalized = normalizeReadEntry(entry, readToolName);
        if (normalizedEntries.has(normalized) && !normalizedDenies?.has(normalized)) {
          if (!normalizedAsks?.has(normalized)) {
            // Permissions drops a deny for an allowed pattern itself. Until
            // then the one on disk stays, so a failure between the two steps
            // does not open paths whose own deny is not written yet.
            return currentDenySet.has(entry);
          }
          // Keep ignore's deny for `ask` patterns until permissions replaces
          // it with `ask`, so a failure between the two steps stays fail-closed.
          if (
            normalizedCurrentAskSet.has(normalized) &&
            !normalizedCurrentDenySet.has(normalized)
          ) {
            return false;
          }
        }
        // If permissions denies the bare catch-all (`Read` / `read_file`) and
        // the file already holds it, avoid re-adding `Read(*)` on `--check`.
        if (
          normalized !== entry &&
          normalizedDenies?.has(normalized) &&
          currentDenySet.has(normalized)
        ) {
          return false;
        }
        return true;
      })
    : readDenies;
  const preservedDeny = current.deny.filter(
    (entry) =>
      !isReadDenyEntry(entry, readToolName) ||
      effectiveReadDenies.includes(entry) ||
      (normalizedDenies?.has(normalizeReadEntry(entry, readToolName)) ?? false),
  );
  return withPermissions(settings, {
    allow: current.allow,
    ask: current.ask,
    deny: uniq([...preservedDeny, ...effectiveReadDenies].toSorted()),
  });
};

/**
 * Factory Droid's settings with the permissions feature's output merged in:
 * the two command lists are replaced (or removed when empty) and the
 * `factorydroid` override is laid over the other keys. `hooksDisabled` goes
 * inside the `hooks` object, beside whatever the file has there; a top-level
 * one, where Droid read it before and an earlier Rulesync wrote it, follows
 * the authored value so an older Droid does not turn the hooks back on.
 * @see https://docs.factory.com/droid-cli/settings
 */
export const applyFactorydroidPermissions = ({
  settings,
  override,
  allow,
  deny,
}: {
  settings: Record<string, unknown>;
  override: Record<string, unknown>;
  allow: readonly string[];
  deny: readonly string[];
}): Record<string, unknown> => {
  const { hooksDisabled, ...rest } = override;
  const merged: Record<string, unknown> = { ...settings, ...rest };
  if (hooksDisabled !== undefined) {
    merged.hooks = { ...(isPlainObject(merged.hooks) ? merged.hooks : {}), hooksDisabled };
    if (Object.hasOwn(settings, "hooksDisabled")) merged.hooksDisabled = hooksDisabled;
  }
  for (const [key, commands] of [
    ["commandAllowlist", allow],
    ["commandDenylist", deny],
  ] as const) {
    if (commands.length > 0) merged[key] = uniq(commands.toSorted());
    else delete merged[key];
  }
  return merged;
};

// Entries for managed tools are replaced; entries for unmanaged tools are kept.
// When `Read` is managed, permissions' rules win over ignore-derived `Read(...)`
// denies — those that permissions does not name are kept when `ignoreReadDenies`
// supplies this run's ignore entries, and any overwritten entries are warned
// about if a logger is given.
export const applyPermissions = (params: {
  settings: ClaudeSettingsJson;
  managedToolNames: ReadonlySet<string>;
  toolNameOf: (entry: string) => string;
  allow: string[];
  ask: string[];
  deny: string[];
  ignoreReadDenies?: readonly string[];
  logger?: Logger | undefined;
}): ClaudeSettingsJson => {
  const { settings, managedToolNames, toolNameOf, allow, ask, deny, ignoreReadDenies, logger } =
    params;
  const current = parsePermissionsBlock(settings);

  // An entry this run emits is this run's to place, whatever list it currently
  // sits in — otherwise flipping a rule from deny to allow would leave the old
  // deny behind and win. Narrower than claiming its whole tool name, which
  // would also sweep up entries another feature or the user wrote: a tool name
  // is only claimed when the caller says the canonical config manages it.
  const emitted = new Set([...allow, ...ask, ...deny]);
  const normalizedEmitted = normalizedReadEntrySet(emitted, READ_TOOL_NAME);
  const keptIgnoreDenies = ignoreReadDenies
    ? ignoreReadDenies.filter(
        (entry) => !normalizedEmitted.has(normalizeReadEntry(entry, READ_TOOL_NAME)),
      )
    : [];
  const normalizedNextDenySet = normalizedReadEntrySet(
    [...keptIgnoreDenies, ...deny],
    READ_TOOL_NAME,
  );
  const keepUnmanaged = (entries: string[]): string[] =>
    entries.filter((entry) => !managedToolNames.has(toolNameOf(entry)) && !emitted.has(entry));

  if (logger && managedToolNames.has(READ_TOOL_NAME)) {
    const overwrittenReadDenies = current.deny.filter(
      (entry) =>
        toolNameOf(entry) === READ_TOOL_NAME &&
        !normalizedNextDenySet.has(normalizeReadEntry(entry, READ_TOOL_NAME)),
    );
    if (overwrittenReadDenies.length > 0) {
      logger.warn(
        `Permissions feature manages '${READ_TOOL_NAME}' tool and will overwrite ` +
          `${overwrittenReadDenies.length} existing ${READ_TOOL_NAME} deny entries ` +
          `(${formatOverriddenReadDenies(overwrittenReadDenies)}). ` +
          `Permissions take precedence.`,
      );
    }
  }

  return withPermissions(settings, {
    allow: uniq([...keepUnmanaged(current.allow), ...allow].toSorted()),
    ask: uniq([...keepUnmanaged(current.ask), ...ask].toSorted()),
    deny: uniq([...keepUnmanaged(current.deny), ...keptIgnoreDenies, ...deny].toSorted()),
  });
};
