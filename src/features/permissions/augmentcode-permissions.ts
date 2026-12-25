import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  AUGMENTCODE_DIR,
  AUGMENTCODE_SETTINGS_FILE_NAME,
} from "../../constants/augmentcode-paths.js";
import type { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import type {
  AugmentcodePermissionsOverride,
  PermissionAction,
  PermissionsConfig,
} from "../../types/permissions.js";
import {
  parseAugmentcodeSettingsDocument,
  readAugmentcodeSettingsWithLocalOverlay,
} from "../../utils/augmentcode-settings.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { globToAnchoredRegexSource } from "../../utils/glob.js";
import { fallbackLogger, type Logger } from "../../utils/logger.js";
import { invertRecord, lookupOwn } from "../../utils/own-lookup.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import * as v from "../../utils/valibot.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import { honorAllToolsRestrictions } from "./shadowed-allows.js";
import { bashRulesHonoringAllTools } from "./shell-command-categories.js";
import { isStricterAction } from "./single-action-collapse.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

// Shared fallback logger used by the importing direction (toRulesyncPermissions),
// where the instance method has no `logger` parameter. Mirrors the Qwen
// permissions translator's pattern; `fallbackLogger` is configured from CLI
// flags and the resolved config, so `silent` is honored.
const moduleLogger: Logger = fallbackLogger;

/**
 * AugmentCode CLI uses `.augment/settings.json` (project) or `~/.augment/settings.json` (global).
 * The schema:
 * ```json
 * {
 *   "toolPermissions": [
 *     { "toolName": "...", "shellInputRegex": "...", "permission": { "type": "allow" | "deny" | "ask-user" } }
 *   ]
 * }
 * ```
 * First match wins.
 */

// Basic permission types map 1:1 onto rulesync's allow / deny / ask actions.
const AugmentBasicPermissionTypeSchema = v.picklist(["allow", "deny", "ask-user"]);
type AugmentBasicPermissionType = v.InferOutput<typeof AugmentBasicPermissionTypeSchema>;

const AUGMENT_BASIC_PERMISSION_TYPES = new Set<string>(["allow", "deny", "ask-user"]);

function isBasicAugmentType(type: string): type is AugmentBasicPermissionType {
  return AUGMENT_BASIC_PERMISSION_TYPES.has(type);
}

// AugmentCode also supports "custom policy" types (`webhook-policy`, `script-policy`) plus an
// optional `eventType` (`tool-call` | `tool-response`) and policy-specific `webhookUrl` / `script`
// fields. Rulesync's canonical permission model only represents allow/deny/ask, so these advanced
// entries are not converted; instead they are recognized (so parsing does not fail) and preserved
// verbatim through the generate/import round-trip. See https://docs.augmentcode.com/cli/permissions.
const AugmentToolPermissionSchema = v.looseObject({
  toolName: v.string(),
  shellInputRegex: v.optional(v.string()),
  // `tool-call` (default) checks before execution; `tool-response` checks after.
  eventType: v.optional(v.string()),
  permission: v.looseObject({
    // Broadened to a string so `webhook-policy` / `script-policy` (and any future type) parse
    // instead of throwing; basic-vs-special handling is done in code via `isBasicAugmentType`.
    type: v.string(),
    webhookUrl: v.optional(v.string()),
    script: v.optional(v.string()),
  }),
});

type AugmentToolPermission = v.InferOutput<typeof AugmentToolPermissionSchema>;

const AugmentSettingsSchema = v.looseObject({
  toolPermissions: v.optional(v.array(AugmentToolPermissionSchema)),
});

type AugmentSettings = v.InferOutput<typeof AugmentSettingsSchema>;

const CANONICAL_TO_AUGMENT_TOOL_NAMES: Record<string, string> = {
  bash: "launch-process",
  read: "view",
  edit: "str-replace-editor",
  write: "save-file",
  webfetch: "web-fetch",
  websearch: "web-search",
};

const AUGMENT_TO_CANONICAL_TOOL_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_AUGMENT_TOOL_NAMES,
);

// Other AugmentCode spellings of the managed tools and the legacy names rulesync emits for them.
// Auggie 0.x's permissions docs (https://docs.augmentcode.com/cli/v0/permissions) named the tools
// `terminal` / `read` / `edit` / `write` and aliased the legacy names to them. Auggie 1.x
// (https://docs.augmentcode.com/cli/permissions, stable since 1.2.0) renamed the
// shell tool to `bash` and recognizes only these legacy names in permission rules:
// `launch-process` / `shell` → `bash`, `view` → `read`, `str-replace-editor` /
// `str_replace_editor` → `edit`, `save-file` / `save_file` → `write`. A hand-authored
// settings.json (or one written by 1.x's `/permissions` manager) may therefore use any of these
// spellings for the same tool. Rulesync keeps EMITTING the legacy names, because both 0.x (still
// installable from npm's `v0-release` tag) and 1.x accept them while `terminal` and `bash` each
// work in one line only;
// this map is only consulted when reading an existing file, so that a row written under another
// spelling is imported, deduplicated and retracted like its legacy twin.
const CURRENT_TO_LEGACY_AUGMENT_TOOL_NAMES: Record<string, string> = {
  terminal: "launch-process",
  bash: "launch-process",
  shell: "launch-process",
  read: "view",
  edit: "str-replace-editor",
  str_replace_editor: "str-replace-editor",
  write: "save-file",
  save_file: "save-file",
};

function toAugmentToolName(canonical: string): string {
  return lookupOwn({ record: CANONICAL_TO_AUGMENT_TOOL_NAMES, key: canonical }) ?? canonical;
}

/**
 * Resolve an existing entry's `toolName` to the legacy spelling rulesync emits, so that the
 * current alias and the legacy name are treated as the same managed tool.
 */
function toLegacyAugmentToolName(augmentName: string): string {
  // Own-property lookups only: `toolName` comes from a user-editable settings.json, so an
  // inherited name such as `constructor` must fall through instead of yielding a function.
  return (
    lookupOwn({ record: CURRENT_TO_LEGACY_AUGMENT_TOOL_NAMES, key: augmentName }) ?? augmentName
  );
}

function toCanonicalToolName(augmentName: string): string {
  const legacyName = toLegacyAugmentToolName(augmentName);
  return lookupOwn({ record: AUGMENT_TO_CANONICAL_TOOL_NAMES, key: legacyName }) ?? legacyName;
}

function actionToAugmentType(action: PermissionAction): AugmentBasicPermissionType {
  switch (action) {
    case "allow":
      return "allow";
    case "deny":
      return "deny";
    case "ask":
      return "ask-user";
  }
}

function augmentTypeToAction(type: AugmentBasicPermissionType): PermissionAction {
  switch (type) {
    case "allow":
      return "allow";
    case "deny":
      return "deny";
    case "ask-user":
      return "ask";
  }
}

/**
 * A "special" entry is one that rulesync's canonical permission model cannot represent:
 * a custom-policy type (`webhook-policy` / `script-policy` or any non-basic type), a non-default
 * `eventType` (`tool-response`), or a policy carrying a `webhookUrl` / `script`. Special entries
 * are preserved verbatim across the round-trip rather than being converted to allow/deny/ask.
 */
function isSpecialEntry(entry: AugmentToolPermission): boolean {
  if (!isBasicAugmentType(entry.permission.type)) {
    return true;
  }
  if (entry.eventType !== undefined && entry.eventType !== "tool-call") {
    return true;
  }
  if (entry.permission.webhookUrl !== undefined || entry.permission.script !== undefined) {
    return true;
  }
  return false;
}

/**
 * A composite identity for a special entry, used to de-duplicate authored
 * (`augmentcode` override) and preserved (existing-file) special entries so the
 * same policy is not emitted twice into `toolPermissions`. Every field that can
 * distinguish two special entries is included.
 */
function specialEntryKey(entry: AugmentToolPermission): string {
  // JSON-encode the tuple (rather than join a delimiter) so a value that itself
  // contains the delimiter — e.g. a `webhookUrl` with a `|` — cannot collide with
  // a different entry's key and cause one to be wrongly de-duplicated away.
  return JSON.stringify([
    entry.toolName,
    entry.shellInputRegex ?? "",
    entry.eventType ?? "",
    entry.permission.type,
    entry.permission.webhookUrl ?? "",
    entry.permission.script ?? "",
  ]);
}

/**
 * Stable de-duplication of special entries by {@link specialEntryKey}, keeping
 * the first occurrence (authored entries lead, so an authored policy wins over
 * an identical preserved one).
 */
function dedupeSpecialEntries(entries: AugmentToolPermission[]): AugmentToolPermission[] {
  const seen = new Set<string>();
  const out: AugmentToolPermission[] = [];
  for (const entry of entries) {
    const key = specialEntryKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/**
 * Whether two basic entries are the same row once their `toolName`s are set aside (the caller
 * compares those, since an alias can name the same tool). A left-out `shellInputRegex` equals an
 * empty one and a left-out `eventType` equals the default `tool-call`. Every other field must be
 * equal too: a field rulesync does not know may narrow its row, so a narrowed row must not pass
 * for an unconditional one.
 */
function isSameBasicRule({
  a,
  b,
}: {
  a: AugmentToolPermission;
  b: AugmentToolPermission;
}): boolean {
  const normalize = (entry: AugmentToolPermission): AugmentToolPermission => ({
    ...entry,
    toolName: "",
    shellInputRegex: entry.shellInputRegex ?? "",
    eventType: entry.eventType ?? "tool-call",
  });
  return isDeepStrictEqual(normalize(a), normalize(b));
}

/**
 * Validate/normalize the `augmentcode` override's `toolPermissions` array into
 * typed `AugmentToolPermission` entries, dropping any malformed item (with a
 * warning so a typo is not lost silently). The override schema is intentionally
 * loose (verbatim passthrough), so entries are re-parsed through the full entry
 * schema here to guarantee shape before they are written into the shared
 * settings file.
 */
function coerceAuthoredEntries(
  entries: readonly unknown[],
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"],
): AugmentToolPermission[] {
  const out: AugmentToolPermission[] = [];
  for (const item of entries) {
    const parsed = v.safeParse(AugmentToolPermissionSchema, item);
    if (parsed.success) {
      out.push(parsed.data);
    } else {
      logger?.warn(
        `AugmentCode permissions: dropping malformed 'augmentcode.toolPermissions' override entry: ${formatError(parsed.error)}.`,
      );
    }
  }
  return out;
}

/**
 * Recover an approximate glob pattern from an AugmentCode regex.
 * Reverses `globToAnchoredRegexSource` for the common cases produced by us; otherwise returns the regex as-is.
 */
function shellRegexToGlob(regex: string): string {
  let body = regex;
  if (body.startsWith("^")) body = body.slice(1);
  if (body.endsWith("$")) body = body.slice(0, -1);

  let glob = "";
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "\\" && i + 1 < body.length) {
      glob += body[i + 1];
      i += 2;
      continue;
    }
    if (ch === "." && body[i + 1] === "*") {
      glob += "*";
      i += 2;
      continue;
    }
    if (ch === ".") {
      glob += "?";
      i += 1;
      continue;
    }
    glob += ch;
    i += 1;
  }
  return glob;
}

/**
 * Detect whether an AugmentCode `shellInputRegex` is faithfully roundtrippable
 * through our glob-based representation. Rulesync stores patterns as globs,
 * and on re-export `globToAnchoredRegexSource` always produces an anchored pattern of
 * the form `^...$` whose body contains only literal characters, escaped
 * metacharacters, `.*` (from `*`), and `.` (from `?`).
 *
 * A user-authored regex that is unanchored or uses regex features outside
 * that small subset (`+`, `|`, character classes, groups, quantifiers) cannot
 * be losslessly converted to a glob; a naive conversion would silently narrow
 * (e.g. `"rm"` → glob `"rm"` → re-exported as `"^rm$"`, which only matches
 * the exact string `"rm"`) or otherwise change the matched set.
 */
function isShellRegexRoundtrippable(regex: string): boolean {
  if (!regex.startsWith("^") || !regex.endsWith("$")) {
    return false;
  }
  const body = regex.slice(1, -1);
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "\\" && i + 1 < body.length) {
      // An escaped `*` / `?` / `[` is a literal the glob form cannot spell: `shellRegexToGlob`
      // would turn it into a wildcard or a character class, so `^rm \*$` would come back as the
      // much wider `^rm .*$`, and `\[a-z\]` would be read as a one-character range by targets
      // whose globs support `[...]`.
      if (isGlobSpecial(body[i + 1])) {
        return false;
      }
      // Skip escaped char.
      i += 2;
      continue;
    }
    if (ch === "." && body[i + 1] === "*") {
      i += 2;
      continue;
    }
    if (ch === ".") {
      i += 1;
      continue;
    }
    // Any unescaped regex metacharacter that we don't generate marks the
    // regex as non-roundtrippable. `.` is handled above; the remaining ones
    // here are regex-only constructs.
    if (/[$^|+?*(){}[\]]/.test(ch ?? "")) {
      return false;
    }
    i += 1;
  }
  return true;
}

/** Characters a glob reads as syntax (wildcards or the start of a character class). */
function isGlobSpecial(ch: string | undefined): boolean {
  return ch === "*" || ch === "?" || ch === "[";
}

/**
 * Whether `shellRegexToGlob` can approximate a `shellInputRegex` without widening it. The lossy
 * conversion keeps regex quantifiers as characters, and a `*` or `?` left in the glob becomes a
 * wildcard: `^rm -rf /tmp/a*$` (a run of `a`s) would turn into the glob `rm -rf /tmp/a*`, which
 * matches `rm -rf /tmp/a /home`. So a regex is unsafe when it has an escaped literal `\*` / `\?` /
 * `\[` (a `[` would open a character class in targets whose globs support one),
 * or a bare quantifier `*` / `?` / `+` / `{` that is not part of a `.*` run (which the glob `*`
 * reproduces faithfully).
 */
function canApproximateShellRegexWithoutWidening(regex: string): boolean {
  let i = 0;
  while (i < regex.length) {
    const ch = regex[i];
    if (ch === "\\" && i + 1 < regex.length) {
      if (isGlobSpecial(regex[i + 1])) return false;
      i += 2;
      continue;
    }
    if (ch === "." && regex[i + 1] === "*") {
      i += 2;
      continue;
    }
    if (ch === "*" || ch === "?" || ch === "+" || ch === "{") return false;
    i += 1;
  }
  return true;
}

const MANAGED_AUGMENT_TOOL_NAMES = new Set(Object.values(CANONICAL_TO_AUGMENT_TOOL_NAMES));

export class AugmentcodePermissions extends ToolPermissions {
  constructor(params: AiFileParams) {
    super({
      ...params,
      fileContent: params.fileContent ?? "{}",
    });
    // Mirror `RulesyncPermissions` so that `fromFile({ validate: true })` actually
    // verifies schema conformance and throws on malformed input. Without this
    // wiring, the `validate()` method exists but is never invoked at construction
    // time, so callers reading `validate: true` would falsely assume validation
    // already ran.
    if (params.validate) {
      const result = this.validate();
      if (!result.success) {
        throw result.error;
      }
    }
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolPermissionsSettablePaths {
    return {
      relativeDirPath: AUGMENTCODE_DIR,
      relativeFilePath: AUGMENTCODE_SETTINGS_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolPermissionsFromFileParams): Promise<AugmentcodePermissions> {
    const paths = AugmentcodePermissions.getSettablePaths({ global });
    // On import, overlay the project-scope `.augment/settings.local.json`
    // (gitignored, machine-specific overrides) ON TOP OF `settings.json` so
    // user-local permission overrides are picked up. The overlay is project-only
    // (no global `~/.augment/settings.local.json` is documented), so it is
    // skipped in global mode.
    const mergedContent = await readAugmentcodeSettingsWithLocalOverlay({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      baseFileName: paths.relativeFilePath,
      baseFallbackContent: '{"toolPermissions":[]}',
      includeLocalOverlay: !global,
      logger,
    });
    // `enabledPlugins` is imported from the committed `settings.json` alone: a
    // plugin enabled only in `settings.local.json` is personal, and lifting it
    // into `.rulesync` would turn it (and its hooks and MCP servers) on for
    // everyone on the next generate.
    const fileContent = global
      ? mergedContent
      : await withBaseEnabledPlugins({
          mergedContent,
          baseFilePath: join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
        });
    return new AugmentcodePermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      // Forwarded so `toRulesyncPermissions()` knows which scope it read, which
      // decides whether `recommendedMarketplaces` is imported; `AiFile` records it.
      global,
    });
  }

  static async fromRulesyncPermissions({
    outputRoot = process.cwd(),
    rulesyncPermissions,
    global = false,
    logger,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<AugmentcodePermissions> {
    const paths = AugmentcodePermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "{}";

    let settings: AugmentSettings;
    try {
      const parsed = parseAugmentcodeSettingsDocument({
        fileContent: existingContent,
        configPath: join(paths.relativeDirPath, paths.relativeFilePath),
      });
      const result = v.safeParse(AugmentSettingsSchema, parsed);
      if (!result.success) {
        throw new Error(formatError(result.error));
      }
      settings = result.data;
    } catch (error) {
      throw new Error(
        `Failed to parse existing AugmentCode settings at ${filePath}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const config = rulesyncPermissions.getJson();
    const generated = convertRulesyncToAugmentEntries({ config, logger });

    const existingEntries = settings.toolPermissions ?? [];
    const override = config.augmentcode;

    // Special entries (custom policies / non-default eventType / webhookUrl / script) cannot be
    // expressed in rulesync's canonical model, so they are placed first. Under AugmentCode's
    // first-match-wins evaluation, keeping them ahead of the generated basic rules means a user's
    // webhook/script gate or tool-response check is never shadowed by a regenerated allow/deny/ask
    // entry.
    //
    // Source of truth: when the `augmentcode` override authors `toolPermissions`, those authored
    // entries lead and rulesync stops preserving the existing file's specials — they were extracted
    // INTO the override on import, so preserving them too would double-emit. Without an override,
    // fall back to preserving the existing file's specials verbatim (legacy round-trip behavior).
    const authoredEntries = override?.toolPermissions
      ? coerceAuthoredEntries(override.toolPermissions, logger)
      : [];
    // Only genuinely special entries are allowed to LEAD (ahead of all basic rules). A basic
    // allow/deny/ask-user entry mistakenly authored in the override must NOT be prepended verbatim,
    // or a catch-all `allow` could shadow a generated `deny` under first-match-wins. Route such
    // basic authored entries into the basic pool below so they go through the same fail-closed sort
    // (deny-first, specific-before-catch-all) as canonical-generated entries — matching Amp's
    // guarantee that no authored entry can shadow a generated deny.
    const authoredSpecials = authoredEntries.filter((entry) => isSpecialEntry(entry));
    // A basic row equal to a generated one, or authored twice, is written once. The earlier copy
    // stays and the sort below is stable, so the first match does not change.
    const authoredBasics = authoredEntries.filter(
      (entry, index) =>
        !isSpecialEntry(entry) &&
        ![...generated, ...authoredEntries.slice(0, index)].some((earlier) =>
          isDeepStrictEqual(earlier, entry),
        ),
    );
    const preservedSpecials = override?.toolPermissions
      ? []
      : existingEntries.filter((entry) => isSpecialEntry(entry));
    const specialEntries = dedupeSpecialEntries([...authoredSpecials, ...preservedSpecials]);
    const basicExistingEntries = existingEntries.filter((entry) => !isSpecialEntry(entry));

    // Preservation policy (fail-closed) for basic entries:
    // - Entries with unmanaged toolNames: kept verbatim (Rulesync does not own that namespace),
    //   except the copies of the rows this generate writes (generated or authored in the override).
    // - Entries with managed toolNames AND `permission.type === "deny"`: preserved so user-added
    //   denies cannot be silently dropped by regeneration. This applies to ALL managed tools
    //   (launch-process / view / str-replace-editor / save-file / web-fetch / web-search, or the
    //   current aliases terminal / read / edit / write), not just shell commands. Duplicates that
    //   match a written entry (generated or authored) once the alias is resolved are dropped to
    //   avoid double-emitting the same row.
    // - Existing managed-tool `allow` / `ask-user` entries: replaced (rulesync owns the
    //   permissive surface for managed namespaces).
    // Compared by the spelling actually emitted: an existing row is a duplicate when a written
    // row re-emits it under its own spelling or under the legacy spelling rulesync manages. A
    // passed-through current name (a canonical `terminal` category is emitted verbatim) must
    // not retire an existing legacy-named deny, which is the spelling the shipped CLI honours.
    const writtenBasics = [...generated, ...authoredBasics];

    // The namespace rulesync does not own is kept, but a row equal to a written one is the
    // previous generate's own (a passed-through category such as `github_*` or `read*`, or a basic
    // row of the override): keeping it too would add one more copy on every generate.
    const isWritten = (entry: AugmentToolPermission): boolean =>
      writtenBasics.some((candidate) => isDeepStrictEqual(candidate, entry));

    const preservedBasicEntries = basicExistingEntries.filter((entry) => {
      // Older rulesync versions emitted the canonical all-tools category as this literal tool
      // name, but AugmentCode only matches exact tool names. Remove that known-inert legacy row.
      if (entry.toolName === "*") return false;

      // Keep all entries whose toolName is unmanaged. A current alias (`terminal`, `read`, ...)
      // names the same tool as the legacy name rulesync emits, so it is managed too.
      const legacyToolName = toLegacyAugmentToolName(entry.toolName);
      if (!MANAGED_AUGMENT_TOOL_NAMES.has(legacyToolName)) return !isWritten(entry);

      // For ANY managed tool: keep existing `deny` entries (fail-closed) unless they are
      // duplicated by a written entry (which would be re-emitted with the same shape under
      // the legacy name).
      if (entry.permission.type === "deny") {
        return !writtenBasics.some(
          (candidate) =>
            (candidate.toolName === entry.toolName || candidate.toolName === legacyToolName) &&
            isSameBasicRule({ a: candidate, b: entry }),
        );
      }

      // Otherwise the rulesync-managed namespace replaces existing entries.
      return false;
    });

    // Sort the COMBINED basic list (generated + preserved + any basic entries mis-authored in the
    // override) so that `deny` entries cannot be shadowed by a catch-all `allow`/`ask` under
    // AugmentCode's first-match-wins evaluation. Special entries are then prepended verbatim, ahead
    // of all basic rules.
    const sortedBasic = sortAugmentEntries([
      ...generated,
      ...preservedBasicEntries,
      ...authoredBasics,
    ]);

    const fileContent = applySharedConfigPatch({
      fileKey: sharedConfigFileKey(paths),
      feature: "permissions",
      existingContent,
      patch: {
        toolPermissions: [...specialEntries, ...sortedBasic],
        ...buildPluginConsumptionPatch({ override, existing: settings, global, logger }),
      },
      filePath,
      logger,
    });

    return new AugmentcodePermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate: true,
    });
  }

  toRulesyncPermissions(): RulesyncPermissions {
    let settings: AugmentSettings;
    try {
      const parsed = parseAugmentcodeSettingsDocument({
        fileContent: this.getFileContent(),
        configPath: join(this.getRelativeDirPath(), this.getRelativeFilePath()),
      });
      const result = v.safeParse(AugmentSettingsSchema, parsed);
      if (!result.success) {
        throw new Error(formatError(result.error));
      }
      settings = result.data;
    } catch (error) {
      throw new Error(
        `Failed to parse AugmentCode permissions content in ${join(this.getRelativeDirPath(), this.getRelativeFilePath())}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const allEntries = settings.toolPermissions ?? [];

    // Special entries (custom policies / non-default eventType / webhookUrl / script) have no
    // canonical representation. Rather than warn-and-drop them, extract them verbatim into the
    // `augmentcode` override so they round-trip and become user-authorable. Basic entries drive the
    // shared `permission` block as before.
    const specialEntries = allEntries.filter((entry) => isSpecialEntry(entry));
    const basicEntries = allEntries.filter((entry) => !isSpecialEntry(entry));

    const config = convertAugmentToRulesyncPermissions({
      entries: basicEntries,
      logger: moduleLogger,
    });

    const result: Record<string, unknown> = { ...config };
    const augmentcodeOverride: Record<string, unknown> = {
      ...(specialEntries.length > 0 ? { toolPermissions: specialEntries } : {}),
      ...extractPluginConsumptionKeys({ settings, global: this.global }),
    };
    if (Object.keys(augmentcodeOverride).length > 0) {
      result.augmentcode = augmentcodeOverride;
    }

    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify(result, null, 2),
    });
  }

  validate(): ValidationResult {
    // Mirror Kilo's `safeParse`-based pattern: actually verify that the file
    // content is JSONC-parseable and conforms to the AugmentCode settings
    // schema. A no-op validate would let malformed files slip past the
    // generate/import boundary and surface as confusing errors deeper in the
    // pipeline.
    try {
      const parsed = parseAugmentcodeSettingsDocument({
        fileContent: this.fileContent || "{}",
        configPath: join(this.getRelativeDirPath(), this.getRelativeFilePath()),
      });
      const result = v.safeParse(AugmentSettingsSchema, parsed);
      if (!result.success) {
        return { success: false, error: result.error };
      }
      return { success: true, error: null };
    } catch (error) {
      return {
        success: false,
        error: new Error(`Failed to parse AugmentCode permissions JSON: ${formatError(error)}`),
      };
    }
  }
}

/**
 * The plugin-consumption keys the `augmentcode` override authors in
 * `settings.json`. Each is written only when the override states it, so a key
 * the user set by hand is left alone otherwise; once stated, the override is
 * the source of truth and replaces the value in the file (import lifts the
 * whole existing value into the override, so nothing is lost on a round-trip).
 * A plugin id dropped from the override is no longer enabled by the settings
 * file rulesync writes, though Auggie deep-merges `enabledPlugins` across the
 * user, project and local tiers, so the other tiers still apply. An id the
 * existing file has but the override does not state — typically one added
 * with `auggie plugin install` after the last import — is removed with a
 * warning that says to re-import.
 *
 * `recommendedMarketplaces` is honored by Auggie only in the project's
 * `.augment/settings.json` ("values in user or local settings are ignored"), so
 * in global mode it is dropped with a warning instead of written somewhere it
 * does nothing.
 *
 * Only Auggie 0.x reads `recommendedMarketplaces`: the 1.x plugin settings
 * reference lists `enabledPlugins` alone, and the 1.x settings loader never
 * reads the key. 1.x is the stable CLI since 1.2.0, so the key now reaches only
 * users pinned to 0.x (npm `v0-release` with auto-update off). It is still
 * written for them, and the write warning says so.
 * @see https://www.augmentcode.com/changelog
 *
 * Both make Auggie load code the repository did not ship — a recommended
 * marketplace is one prompt away from being cloned, and an enabled plugin can
 * carry its own hooks and MCP servers — so writing either is logged, unless
 * the file already holds the same value.
 *
 * @see https://docs.augmentcode.com/cli/plugins
 */
function buildPluginConsumptionPatch({
  override,
  existing,
  global,
  logger,
}: {
  override: AugmentcodePermissionsOverride | undefined;
  existing: AugmentSettings;
  global: boolean;
  logger?: Logger;
}): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const existingKeys = extractPluginConsumptionKeys({ settings: existing, global });

  const recommendedMarketplaces = override?.recommendedMarketplaces;
  if (recommendedMarketplaces !== undefined) {
    if (global) {
      logger?.warn(
        "AugmentCode honors `recommendedMarketplaces` only in a project's `.augment/settings.json`; skipping it in global mode.",
      );
    } else {
      patch.recommendedMarketplaces = recommendedMarketplaces;
      const existingMarketplaces = existingKeys.recommendedMarketplaces;
      if (
        recommendedMarketplaces.length > 0 &&
        !isDeepStrictEqual(recommendedMarketplaces, existingMarketplaces)
      ) {
        logger?.warn(
          `Writing AugmentCode \`recommendedMarketplaces\` (${recommendedMarketplaces.map(quoteValueForWarning).join(", ")}): Auggie 0.x prompts everyone who opens this workspace to install these plugin marketplaces (Auggie 1.x no longer reads this key, so only users pinned to Auggie 0.x see the prompt).`,
        );
      }
      warnAboutRemovedPluginIds({
        key: "recommendedMarketplaces",
        removed: (existingMarketplaces ?? []).filter(
          (marketplace) => !recommendedMarketplaces.includes(marketplace),
        ),
        logger,
      });
    }
  }

  const enabledPlugins = override?.enabledPlugins;
  if (enabledPlugins !== undefined) {
    patch.enabledPlugins = enabledPlugins;
    const existingPlugins = existingKeys.enabledPlugins;
    const enabledIds = Object.keys(enabledPlugins).filter((id) => enabledPlugins[id] === true);
    if (enabledIds.length > 0 && !isDeepStrictEqual(enabledPlugins, existingPlugins)) {
      logger?.warn(
        `Writing AugmentCode \`enabledPlugins\` (${enabledIds.map(quoteValueForWarning).join(", ")}): enabled plugins can ship their own hooks and MCP servers.`,
      );
    }
    warnAboutRemovedPluginIds({
      key: "enabledPlugins",
      removed: Object.keys(existingPlugins ?? {}).filter(
        (id) => !Object.hasOwn(enabledPlugins, id),
      ),
      logger,
    });
  }

  return patch;
}

/**
 * A stated key replaces the file's value, so an entry Auggie added since the
 * last import (`auggie plugin install`) would vanish silently; name it instead.
 */
function warnAboutRemovedPluginIds({
  key,
  removed,
  logger,
}: {
  key: "recommendedMarketplaces" | "enabledPlugins";
  removed: string[];
  logger?: Logger;
}): void {
  if (removed.length === 0) return;
  logger?.warn(
    `Removing AugmentCode \`${key}\` entries (${removed.map(quoteValueForWarning).join(", ")}) that the existing settings file has but the \`augmentcode\` permissions override does not state. If they were added with \`auggie plugin install\`, add them to the override (or run \`rulesync import --targets augmentcode --features permissions\`) before generating to keep them.`,
  );
}

const RecommendedMarketplacesSchema = v.array(v.string());
const EnabledPluginsSchema = v.record(v.string(), v.boolean());

/**
 * Lift the plugin-consumption keys back into the `augmentcode` override on
 * import, so they round-trip. A value whose shape does not match what Auggie
 * documents is left out rather than failing the import; generation preserves
 * it in the file untouched, since the override then does not state the key.
 * `recommendedMarketplaces` is left out in global mode, where Auggie ignores
 * it and generation would only skip it again with a warning.
 */
function extractPluginConsumptionKeys({
  settings,
  global,
}: {
  settings: AugmentSettings;
  global: boolean;
}): { recommendedMarketplaces?: string[]; enabledPlugins?: Record<string, boolean> } {
  const result: { recommendedMarketplaces?: string[]; enabledPlugins?: Record<string, boolean> } =
    {};
  if (!global) {
    const recommendedMarketplaces = v.safeParse(
      RecommendedMarketplacesSchema,
      settings.recommendedMarketplaces,
    );
    if (recommendedMarketplaces.success) {
      result.recommendedMarketplaces = recommendedMarketplaces.data;
    }
  }
  const enabledPlugins = v.safeParse(EnabledPluginsSchema, settings.enabledPlugins);
  if (enabledPlugins.success) {
    result.enabledPlugins = enabledPlugins.data;
  }
  return result;
}

/**
 * Replace the overlay-merged `enabledPlugins` with the base `settings.json`
 * value (or drop it when the base has none), so a plugin enabled only in
 * `settings.local.json` is not imported. Content that does not parse is
 * returned unchanged for the constructor's validation to report.
 */
async function withBaseEnabledPlugins({
  mergedContent,
  baseFilePath,
}: {
  mergedContent: string;
  baseFilePath: string;
}): Promise<string> {
  const baseContent = await readFileContentOrNull(baseFilePath);
  let merged: Record<string, unknown>;
  let base: Record<string, unknown>;
  try {
    merged = parseAugmentcodeSettingsDocument({
      fileContent: mergedContent,
      configPath: baseFilePath,
    });
    base =
      baseContent === null
        ? {}
        : parseAugmentcodeSettingsDocument({ fileContent: baseContent, configPath: baseFilePath });
  } catch {
    return mergedContent;
  }
  if (isDeepStrictEqual(merged.enabledPlugins, base.enabledPlugins)) {
    return mergedContent;
  }
  const { enabledPlugins: _localEnabledPlugins, ...rest } = merged;
  return JSON.stringify(
    base.enabledPlugins === undefined ? rest : { ...rest, enabledPlugins: base.enabledPlugins },
    null,
    2,
  );
}

function convertRulesyncToAugmentEntries({
  config,
  logger,
}: {
  config: PermissionsConfig;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): AugmentToolPermission[] {
  const entries: AugmentToolPermission[] = [];

  // AugmentCode has no wildcard toolName, so resolve the all-tools restrictions into its exact
  // shell tool even when the source did not state a separate `bash` category.
  const resolvedBashRules = bashRulesHonoringAllTools(config.permission);
  // The managed tools with a category of their own lose the allows a
  // pattern-specific `*` restriction covers, since their entries cannot carry
  // the pattern. A tool left with no entry this way is treated like a tool
  // with no rules of its own: it gets the blanket all-tools deny/ask below
  // rather than AugmentCode's own default, which would auto-run read-only
  // tools such as `view` on the very input the restriction names. The `*`
  // catch-all is that blanket default already, so it stays out of this.
  const honoredPermission = honorAllToolsRestrictions({
    permission: config.permission,
    toolLabel: "AugmentCode",
    logger,
    writesAllToolsCatchAll: true,
  });
  const permission =
    config.permission.bash !== undefined || Object.keys(resolvedBashRules).length > 0
      ? { ...honoredPermission, bash: resolvedBashRules }
      : honoredPermission;

  // The other managed tools (view / save-file / str-replace-editor / web-fetch / web-search) have
  // no per-input matcher either, so an all-tools restriction can only be carried as a blanket
  // deny/ask for the whole tool — the same collapse `hasAnyDeny` below applies to a category's own
  // rules.
  const allToolsFailClosedType = computeAllToolsFailClosedType(config.permission["*"]);

  // Categories that actually produced at least one entry below. A category can be *stated* but
  // still emit nothing (e.g. only non-`*` allow/ask patterns for a tool with no per-input matcher,
  // which are dropped with a warning) — such a category must still be treated as having no rules
  // of its own for {@link synthesizeManagedToolFallbackEntries}, or the all-tools restriction would
  // silently fail open for it.
  const categoriesWithOwnEntries = new Set<string>();

  for (const [category, rules] of Object.entries(permission)) {
    if (category === "*") {
      logger?.warn(
        `AugmentCode permissions: the all-tools '*' category cannot be emitted as a single entry ` +
          `because AugmentCode has no wildcard toolName. Deny/ask rules are folded into ` +
          `'launch-process' and, for any other managed tool that has no explicit rules of its ` +
          `own (or whose allow rules were all withheld because a '*' deny/ask covers them), ` +
          `applied as a blanket deny/ask; all-tools allow rules and tools that still define ` +
          `rules of their own are left untouched.`,
      );
      continue;
    }

    const augmentToolName = toAugmentToolName(category);
    const isManaged = MANAGED_AUGMENT_TOOL_NAMES.has(augmentToolName);

    if (!isManaged && augmentToolName === category) {
      logger?.warn(
        `AugmentCode permissions: passing through unknown tool category '${category}' as toolName.`,
      );
    }

    if (augmentToolName === "launch-process") {
      // Bash category: every pattern can be encoded as a shellInputRegex.
      for (const [pattern, action] of Object.entries(rules)) {
        const augmentType = actionToAugmentType(action);
        if (pattern === "*") {
          entries.push({ toolName: augmentToolName, permission: { type: augmentType } });
        } else {
          entries.push({
            toolName: augmentToolName,
            shellInputRegex: globToAnchoredRegexSource(pattern),
            permission: { type: augmentType },
          });
        }
      }
      continue;
    }

    // Non-bash categories: AugmentCode does not document a per-input matcher for view / save-file /
    // str-replace-editor / web-fetch / web-search. Emitting only catch-all entries silently downgrades
    // explicit `deny` rules to `allow` (since first-match-wins and the catch-all `allow` would shadow
    // the catch-all `deny`). Adopt fail-closed semantics:
    //   (a) If any pattern is `deny`, emit ONE catch-all `deny` entry and drop allow/ask for that tool.
    //   (b) Otherwise, only `*` patterns are emitted as catch-all entries; non-`*` allow/ask are dropped
    //       with an aggregated warning so that a user-supplied pattern cannot create false sense of safety.
    const hasAnyDeny = Object.values(rules).some((a) => a === "deny");
    if (hasAnyDeny) {
      // Collect non-`*` patterns to surface what is being collapsed.
      const collapsed = Object.keys(rules).filter((p) => p !== "*");
      if (collapsed.length > 0) {
        logger?.warn(
          `AugmentCode permissions: category '${category}' contains a 'deny' rule. ` +
            `AugmentCode lacks a per-input matcher for this tool category, so all rules collapse ` +
            `into a single catch-all 'deny' (fail-closed). Affected patterns: ${collapsed.join(", ")}.`,
        );
      }
      entries.push({ toolName: augmentToolName, permission: { type: "deny" } });
      categoriesWithOwnEntries.add(category);
      continue;
    }

    // No deny: only catch-all (`*`) entries are safe to emit. Aggregate-warn once per category for
    // the non-`*` allow/ask patterns we are dropping.
    const droppedPatterns: string[] = [];
    for (const [pattern, action] of Object.entries(rules)) {
      if (pattern === "*") {
        entries.push({
          toolName: augmentToolName,
          permission: { type: actionToAugmentType(action) },
        });
        categoriesWithOwnEntries.add(category);
      } else {
        droppedPatterns.push(pattern);
      }
    }
    if (droppedPatterns.length > 0) {
      logger?.warn(
        `AugmentCode permissions: dropping non-wildcard patterns for category '${category}' ` +
          `(${droppedPatterns.join(", ")}); AugmentCode does not document a per-input matcher ` +
          `for this tool. Use a 'deny' rule with pattern '*' if you need to block this tool entirely.`,
      );
    }
  }

  entries.push(
    ...synthesizeManagedToolFallbackEntries(categoriesWithOwnEntries, allToolsFailClosedType),
  );

  return entries;
}

/**
 * The strictest action the all-tools `*` category imposes, for tools with no per-input matcher to
 * narrow it onto (see {@link synthesizeManagedToolFallbackEntries}). `deny` wins over `ask`,
 * and an all-tools `allow` never forces an entry — there is nothing to fail closed on.
 */
function computeAllToolsFailClosedType(
  allToolsRules: Record<string, PermissionAction> | undefined,
): AugmentBasicPermissionType | undefined {
  if (!allToolsRules) return undefined;
  const actions = Object.values(allToolsRules);
  if (actions.some((action) => action === "deny")) return "deny";
  if (actions.some((action) => action === "ask")) return "ask-user";
  return undefined;
}

/**
 * Extend the same fail-closed treatment `bash` gets (via {@link bashRulesHonoringAllTools}) to the
 * other managed tools: one that produced no entries of its own above must not fall back to
 * AugmentCode's own default just because it has no per-input matcher to narrow the all-tools
 * restriction onto. A category can be stated yet still emit nothing (e.g. only non-`*` allow/ask
 * patterns, dropped with a warning, or only allows withheld by `honorAllToolsRestrictions`), so
 * this checks emitted entries rather than whether the category was merely present in the source
 * config. Falling back to AugmentCode's own default instead would let a read-only tool run on the
 * input the restriction names. A tool whose own rules did emit entries is left untouched here.
 */
function synthesizeManagedToolFallbackEntries(
  categoriesWithOwnEntries: Set<string>,
  allToolsFailClosedType: AugmentBasicPermissionType | undefined,
): AugmentToolPermission[] {
  if (allToolsFailClosedType === undefined) return [];
  return Object.entries(CANONICAL_TO_AUGMENT_TOOL_NAMES)
    .filter(
      ([canonicalName]) => canonicalName !== "bash" && !categoriesWithOwnEntries.has(canonicalName),
    )
    .map(([, augmentToolName]) => ({
      toolName: augmentToolName,
      permission: { type: allToolsFailClosedType },
    }));
}

/**
 * Sort AugmentCode tool-permission entries to make the `first-match-wins` semantics safe and predictable.
 *
 * Augment evaluates `toolPermissions` top-to-bottom and stops at the first match. To prevent a
 * catch-all rule from shadowing a specific one, we place **more specific** rules first. We also
 * apply a fail-closed bias by ordering `deny` before `ask` before `allow` *before* falling back
 * to a regex-length specificity heuristic — this way a `deny` always wins over an `allow` of
 * equal-or-greater regex length.
 *
 * Ordering, applied stably:
 *   1. Entries with `shellInputRegex` (specific) come before entries without (`launch-process`
 *      catch-all).
 *   2. Within each "has-regex" bucket, fail-closed type priority: `deny` < `ask-user` < `allow`.
 *      This is intentionally applied BEFORE the length-based heuristic so e.g. `^rm .*$` (deny)
 *      lands above `^git .*$` (allow) regardless of which is the longer string.
 *   3. Among same-type regex entries, longer regex first (more specific).
 *   4. Within the catch-all (no-regex) bucket, the same fail-closed type priority.
 *   5. Otherwise preserve insertion order.
 *
 * Heuristic limits: regex-length is a coarse proxy for specificity. It does not detect actual
 * pattern overlap, so when two regexes match overlapping inputs the resulting precedence
 * depends on length, not semantics. The deny-first bias above ensures the dangerous case
 * (deny shadowed by a longer allow) is handled correctly even so.
 */
function sortAugmentEntries(entries: AugmentToolPermission[]): AugmentToolPermission[] {
  const typePriority: Record<string, number> = {
    deny: 0,
    "ask-user": 1,
    allow: 2,
  };
  // Unknown types should never reach here (special entries are handled separately), but fall back
  // to the most restrictive (deny-level) slot so an unexpected entry is never silently shadowed.
  const priorityOf = (type: string): number => typePriority[type] ?? 0;
  const decorated = entries.map((entry, index) => ({ entry, index }));
  decorated.sort((a, b) => {
    const aHasRegex = a.entry.shellInputRegex ? 1 : 0;
    const bHasRegex = b.entry.shellInputRegex ? 1 : 0;
    // 1. Entries with shellInputRegex come FIRST.
    if (aHasRegex !== bHasRegex) return bHasRegex - aHasRegex;
    // 2. Apply fail-closed type priority BEFORE length-based specificity, so that within the
    //    has-regex bucket a `deny` cannot be ordered after an `allow` of greater regex length.
    const aType = priorityOf(a.entry.permission.type);
    const bType = priorityOf(b.entry.permission.type);
    if (aType !== bType) return aType - bType;
    // 3. Within the same fail-closed bucket and same regex-presence bucket, longer regex first.
    if (a.entry.shellInputRegex && b.entry.shellInputRegex) {
      const aLen = a.entry.shellInputRegex.length;
      const bLen = b.entry.shellInputRegex.length;
      if (aLen !== bLen) return bLen - aLen;
    }
    // 4. Stable.
    return a.index - b.index;
  });
  return decorated.map((d) => d.entry);
}

function convertAugmentToRulesyncPermissions({
  entries,
  logger,
}: {
  entries: AugmentToolPermission[];
  logger?: Logger;
}): PermissionsConfig {
  // Iteration-order-independent fail-closed precedence: when multiple entries collapse to the
  // same `(canonical, pattern)` key (which happens for the non-launch-process managed tools that
  // always use the catch-all `*` pattern on the import side), pick the most restrictive action
  // rather than letting the last entry silently overwrite earlier ones.
  // Precedence: deny > ask > allow.
  // A hand-crafted settings.json could set `toolName` — or a `shellInputRegex`
  // that converts to such a glob — to a key that would mutate
  // `Object.prototype` (or the `Object` constructor) if used as a
  // bracket-assignment key, so prototype-pollution keys are rejected
  // defensively before they are ever used as a map key.
  const permission: Record<string, Record<string, PermissionAction>> = {};

  for (const entry of entries) {
    // Special entries (custom policies / non-default eventType / webhookUrl / script) are extracted
    // into the `augmentcode` override by the caller (`toRulesyncPermissions`), so they should not
    // reach here. Guard defensively — skip any that slip through rather than misclassify them as a
    // basic allow/deny/ask.
    if (isSpecialEntry(entry)) {
      continue;
    }

    const type = entry.permission.type;
    // After `isSpecialEntry`, the type is guaranteed basic; this guard narrows it for the compiler.
    if (!isBasicAugmentType(type)) {
      continue;
    }

    const legacyToolName = toLegacyAugmentToolName(entry.toolName);
    const canonical = toCanonicalToolName(entry.toolName);
    if (isPrototypePollutionKey(canonical)) {
      logger?.warn(
        `AugmentCode permissions: skipping entry for tool '${entry.toolName}' because it maps ` +
          `to the reserved object key '${canonical}', which cannot be used as a permission key.`,
      );
      continue;
    }
    const action = augmentTypeToAction(type);

    // Only launch-process (or one of its aliases `terminal` / `bash` / `shell`) supports per-input pattern recovery
    // via shellInputRegex. For other categories (view, str-replace-editor, save-file, web-fetch,
    // web-search) the AugmentCode schema does not carry per-pattern information, so they are
    // imported as the catch-all `*` pattern. This is the inverse of the fail-closed export side
    // and is documented in `docs/reference/file-formats.md`.
    let pattern: string;
    if (legacyToolName === "launch-process" && entry.shellInputRegex) {
      const regex = entry.shellInputRegex;
      if (isShellRegexRoundtrippable(regex)) {
        // Faithful import: glob round-trips back to an equivalent regex.
        pattern = shellRegexToGlob(regex);
      } else {
        // Non-roundtrippable user-authored regex (e.g. unanchored `"rm"`,
        // alternation `"rm|del"`, character classes `"[a-z]+"`). Naively
        // converting via `shellRegexToGlob` would silently weaken the rule on
        // re-export — for example `"rm"` would round-trip to `"^rm$"`, which
        // only matches the exact string. Apply asymmetric fallback per the
        // category:
        // - `deny`: broaden to `*` (fail-closed) — over-blocking is safer than
        //   under-blocking, so a user-authored deny continues to protect
        //   against the original threat surface (and more).
        // - `ask`: broaden to `*` as well. Widening an ask only adds prompts,
        //   while narrowing or skipping it would let a broader allow
        //   auto-approve the asked-about commands.
        // - `allow`: warn but proceed with the lossy conversion. We cannot
        //   safely broaden it because broadening an allow would weaken
        //   security; dropping it would silently strip the user's rule.
        //   Lossy conversion preserves the user's intent on the most common
        //   patterns at the cost of the narrow regex semantics that only
        //   AugmentCode supports.
        if (action === "allow" && !canApproximateShellRegexWithoutWidening(regex)) {
          // The lossy conversion below would leave a quantifier (or an escaped literal `*` /
          // `?`) in the glob as a wildcard and so widen the rule; an allow or ask cannot be
          // broadened safely, so skip it.
          logger?.warn(
            `AugmentCode permissions: skipping allow entry for tool '${entry.toolName}': ` +
              `shellInputRegex '${regex}' uses a quantifier or a literal '*' / '?' that a glob ` +
              `cannot express, and converting it would widen the rule. The entry is not imported.`,
          );
          continue;
        }
        if (action !== "allow") {
          // An ask is widened like a deny: canonically an `ask` on `*` only
          // adds prompts (deny still outranks it), whereas skipping or
          // narrowing it would leave a broader allow auto-approving the
          // commands the user asked to be prompted for.
          logger?.warn(
            `AugmentCode permissions: shellInputRegex '${regex}' on tool '${entry.toolName}' ` +
              `is not faithfully roundtrippable to a glob. Importing the ${action} rule as the ` +
              `catch-all '*' pattern (fail-closed) so it cannot be silently narrowed on regenerate.`,
          );
          pattern = "*";
        } else {
          pattern = shellRegexToGlob(regex);
          logger?.warn(
            `AugmentCode permissions: shellInputRegex '${regex}' on tool '${entry.toolName}' ` +
              `is not faithfully roundtrippable to a glob. Importing as glob '${pattern}'; ` +
              `the rule may match a different set of inputs after regenerate.`,
          );
        }
      }
    } else {
      pattern = "*";
    }

    if (isPrototypePollutionKey(pattern)) {
      logger?.warn(
        `AugmentCode permissions: skipping entry for tool '${entry.toolName}' because its ` +
          `pattern resolves to the reserved object key '${pattern}'.`,
      );
      continue;
    }
    // Own-property bucket: a truthiness check on `permission[canonical]` would find the
    // inherited function for a name such as `toString` and write the rule onto it.
    let bucket = lookupOwn({ record: permission, key: canonical });
    if (bucket === undefined) {
      bucket = {};
      permission[canonical] = bucket;
    }
    const existing = lookupOwn({ record: bucket, key: pattern });
    if (isStricterAction({ action, existing })) {
      bucket[pattern] = action;
    }
  }

  return { permission };
}
