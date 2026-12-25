import { join } from "node:path";

import { FACTORYDROID_SETTINGS_LOCAL_FILE_NAME } from "../constants/factorydroid-paths.js";
import { FACTORYDROID_OVERRIDE_KEYS } from "../constants/factorydroid-settings-keys.js";
import { type Logger, warnOnceWithFallback } from "./logger.js";
import { withoutKeys } from "./object.js";
import { isPrototypePollutionKey } from "./prototype-pollution.js";
import { readSettingsWithLocalOverlay } from "./settings-local-overlay.js";
import { isPlainObject } from "./type-guards.js";

/**
 * The `customModels` of both files, which Droid merges "by their identifier":
 * a local entry replaces the committed one of the same `id` in place, and any
 * other is added after them.
 * @see https://docs.factory.com/enterprise/hierarchical-settings-and-org-control
 */
function mergeCustomModels(base: readonly unknown[], local: readonly unknown[]): unknown[] {
  const merged = [...base];
  for (const entry of local) {
    const id = isPlainObject(entry) && typeof entry.id === "string" ? entry.id : undefined;
    const index =
      id === undefined ? -1 : merged.findIndex((other) => isPlainObject(other) && other.id === id);
    if (index === -1) merged.push(entry);
    else merged[index] = entry;
  }
  return merged;
}

/**
 * The machine-local settings without `hooksDisabled`. Imported, it would be
 * written to the shared files and turn every hook off (or back on) for the
 * whole team; left where it is, it stays in effect on this machine.
 */
function withoutLocalHooksDisabled(local: Record<string, unknown>): Record<string, unknown> {
  const result = withoutKeys(local, ["hooksDisabled"]);
  if (isPlainObject(local.hooks) && Object.hasOwn(local.hooks, "hooksDisabled")) {
    const hooks = withoutKeys(local.hooks, ["hooksDisabled"]);
    if (Object.keys(hooks).length > 0) result.hooks = hooks;
    else delete result.hooks;
  }
  return result;
}

const setsHooksDisabled = (local: Record<string, unknown>): boolean =>
  Object.hasOwn(local, "hooksDisabled") ||
  (isPlainObject(local.hooks) && Object.hasOwn(local.hooks, "hooksDisabled"));

/**
 * Combine base settings with the local overrides file the way Droid documents
 * it: a key the local file sets replaces the base one wholesale rather than
 * being merged into it. Droid describes the file as an override and does not
 * describe combining values across tiers, so a local `commandAllowlist` is the
 * effective list rather than an addition to the committed one.
 *
 * `hooks` is a map of events and switches, and Droid combines it per key, so a
 * local file with one event does not hide the other events of the committed one.
 * `customModels` is merged by entry (see {@link mergeCustomModels}).
 * @see https://docs.factory.com/harness/hooks
 */
function overrideFactorydroidSettings(
  base: Record<string, unknown>,
  local: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(local)) {
    if (isPrototypePollutionKey(key)) continue;
    const baseValue = base[key];
    if (key === "hooks" && isPlainObject(baseValue) && isPlainObject(value)) {
      result[key] = { ...baseValue, ...value };
    } else if (key === "customModels" && Array.isArray(baseValue) && Array.isArray(value)) {
      result[key] = mergeCustomModels(baseValue, value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Settings a machine-local file must not publish by accident, so the overlay's
 * warning calls them out by name: every key the `factorydroid` permissions
 * override round-trips — the sandbox and network tiers, the autonomy ceilings,
 * the hard command blocklist, the Droid Shield switch, the plugin and
 * marketplace bootstrap, the hooks and skills kill-switches — plus the command
 * lists and the hooks themselves, which the shared blocks own.
 *
 * The list is derived from the override rather than written out, so it cannot
 * drift behind it as keys are added there. That sweeps in a couple that shape
 * how a session behaves by default rather than what Droid may do
 * (`interactionMode`, `sessionDefaultSettings`), and deliberately: naming one
 * key too many costs a sentence, while missing one that grants power is the
 * failure this warning exists to prevent.
 *
 * @see https://docs.factory.com/droid-cli/settings
 */
const FACTORYDROID_GUARDRAIL_KEYS = [
  ...FACTORYDROID_OVERRIDE_KEYS,
  "commandAllowlist",
  "commandDenylist",
  "hooks",
] as const;

/**
 * Read `settings.json` for a Factory Droid scope with the sibling
 * `settings.local.json` applied on top (see `readSettingsWithLocalOverlay` for
 * the shared mechanism and the import-only rule).
 *
 * Droid layers four settings files — user `settings.json`, user
 * `settings.local.json`, project `settings.json`, project `settings.local.json`
 * — each overriding the previous one, so `settings.local.json` is read at
 * **both** scopes rather than the project scope only. This helper covers the
 * two files of a single scope; layering user under project is the processor's
 * job, not this one's.
 *
 * @see https://docs.factory.com/droid-cli/settings
 */
export async function readFactorydroidSettingsWithLocalOverlay({
  outputRoot,
  relativeDirPath,
  baseFileName,
  quiet = false,
  logger,
}: {
  outputRoot: string;
  relativeDirPath: string;
  baseFileName: string;
  /** Read without warning about the machine-local file; see the shared helper. */
  quiet?: boolean;
  logger?: Logger;
}): Promise<string | null> {
  return await readSettingsWithLocalOverlay({
    outputRoot,
    relativeDirPath,
    baseFileName,
    localFileName: FACTORYDROID_SETTINGS_LOCAL_FILE_NAME,
    toolLabel: "Factory Droid",
    sensitiveKeys: FACTORYDROID_GUARDRAIL_KEYS,
    quiet,
    prepareLocal: (local) => {
      if (!quiet && setsHooksDisabled(local)) {
        warnOnceWithFallback(
          logger,
          `Factory Droid: not importing "hooksDisabled" from ${join(relativeDirPath, FACTORYDROID_SETTINGS_LOCAL_FILE_NAME)}. It stays in effect on this machine, and importing it would set it for everyone. To turn hooks off for the whole team, set \`factorydroid.hooksDisabled\` in .rulesync/permissions.jsonc.`,
        );
      }
      return withoutLocalHooksDisabled(local);
    },
    merge: overrideFactorydroidSettings,
    logger,
  });
}
