import { join } from "node:path";

import {
  FACTORYDROID_DIR,
  FACTORYDROID_HOOKS_FILE_NAME,
  FACTORYDROID_LEGACY_HOOKS_DIR_PATH,
  FACTORYDROID_SETTINGS_FILE_NAME,
  FACTORYDROID_SETTINGS_LOCAL_FILE_NAME,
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

/** A Droid file as an object, or `undefined` when it does not parse to one. */
function parseObject(content: string): Record<string, unknown> | undefined {
  try {
    const parsed = parseJsonc(content.replace(/^\uFEFF/, ""));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a hooks map holds switches and nothing else, so it declares no hooks. */
export function holdsOnlyHookSwitches(hooks: Record<string, unknown>): boolean {
  const switches: readonly string[] = FACTORYDROID_HOOK_SWITCH_KEYS;
  const keys = Object.keys(hooks);
  return keys.length > 0 && keys.every((key) => switches.includes(key));
}

/**
 * The `hooks.hooksDisabled` of the scope's `settings.json` and of its
 * machine-local `settings.local.json`, the first and last of the files Droid
 * layers in one directory (`hooks.json` sits between them).
 */
export async function readFactorydroidSettingsHooksDisabled({
  outputRoot,
}: {
  outputRoot: string;
}): Promise<{ base: boolean | undefined; local: boolean | undefined }> {
  const read = async (fileName: string): Promise<boolean | undefined> => {
    const content = await readFileContentOrNull(join(outputRoot, FACTORYDROID_DIR, fileName));
    return content === null
      ? undefined
      : pickFactorydroidHookSwitches(parseObject(content)?.hooks).hooksDisabled;
  };
  return {
    base: await read(FACTORYDROID_SETTINGS_FILE_NAME),
    local: await read(FACTORYDROID_SETTINGS_LOCAL_FILE_NAME),
  };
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
}): Promise<
  | {
      relativePath: string;
      /** The hooks map of the file: its root, or the `hooks` wrapper it holds. */
      hooks: Record<string, unknown>;
      switches: FactorydroidHookSwitches;
    }
  | undefined
> {
  for (const relativePath of [
    join(FACTORYDROID_DIR, FACTORYDROID_HOOKS_FILE_NAME),
    join(FACTORYDROID_LEGACY_HOOKS_DIR_PATH, FACTORYDROID_HOOKS_FILE_NAME),
  ]) {
    const content = await readFileContentOrNull(join(outputRoot, relativePath));
    if (content === null) continue;
    const parsed = parseObject(content) ?? {};
    return {
      relativePath,
      hooks: isRecord(parsed.hooks) ? parsed.hooks : parsed,
      switches: {
        ...pickFactorydroidHookSwitches(parsed.hooks),
        ...pickFactorydroidHookSwitches(parsed),
      },
    };
  }
  return undefined;
}
