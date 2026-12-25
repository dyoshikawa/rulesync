import { join } from "node:path";

import {
  FACTORYDROID_DIR,
  FACTORYDROID_HOOKS_FILE_NAME,
  FACTORYDROID_LEGACY_HOOKS_DIR_PATH,
} from "../constants/factorydroid-paths.js";
import { readFileContentOrNull } from "./file.js";
import { parseJsonc } from "./jsonc.js";
import { isRecord } from "./type-guards.js";

/**
 * The settings Droid reads beside the events of a hooks map: `hooksDisabled`
 * turns the hooks off without removing them, and `showHookOutput` hides their
 * rows. Both belong "inside the `hooks` key of `settings.json` (or at the top
 * level of `hooks.json`)".
 * @see https://docs.factory.com/droid-cli/settings
 */
export const FACTORYDROID_HOOK_SWITCH_KEYS = ["hooksDisabled", "showHookOutput"] as const;

export type FactorydroidHookSwitches = Partial<
  Record<(typeof FACTORYDROID_HOOK_SWITCH_KEYS)[number], boolean>
>;

/** The switches among the keys of one object. A value that is not a boolean is not one. */
export function pickFactorydroidHookSwitches(value: unknown): FactorydroidHookSwitches {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    FACTORYDROID_HOOK_SWITCH_KEYS.flatMap((key) =>
      typeof value[key] === "boolean" ? [[key, value[key]]] : [],
    ),
  );
}

/**
 * The switches of the hooks file Droid reads in a scope: `hooks.json`, or the
 * pre-1.0 `hooks/hooks.json` while that is absent. Those of a `hooks` wrapper
 * (the shape an earlier Rulesync wrote) are read too. A file that does not
 * parse has none, since Droid loads nothing from it either.
 */
export async function readFactorydroidHooksFileSwitches({
  outputRoot,
}: {
  outputRoot: string;
}): Promise<{ relativePath: string; switches: FactorydroidHookSwitches } | undefined> {
  for (const relativePath of [
    join(FACTORYDROID_DIR, FACTORYDROID_HOOKS_FILE_NAME),
    join(FACTORYDROID_LEGACY_HOOKS_DIR_PATH, FACTORYDROID_HOOKS_FILE_NAME),
  ]) {
    const content = await readFileContentOrNull(join(outputRoot, relativePath));
    if (content === null) continue;
    let parsed: unknown;
    try {
      parsed = parseJsonc(content.replace(/^\uFEFF/, ""));
    } catch {
      return { relativePath, switches: {} };
    }
    return {
      relativePath,
      switches: {
        ...(isRecord(parsed) && pickFactorydroidHookSwitches(parsed.hooks)),
        ...pickFactorydroidHookSwitches(parsed),
      },
    };
  }
  return undefined;
}
