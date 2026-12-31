import { join } from "node:path";

import {
  KILO_DIR,
  KILO_GLOBAL_DIR,
  KILO_JSON_FILE_NAME,
  KILO_JSONC_FILE_NAME,
} from "../../constants/kilo-paths.js";
import { uniq } from "../../utils/array.js";
import { formatError } from "../../utils/error.js";
import { toPosixPath } from "../../utils/file.js";
import { type Logger, warnOnceWithFallback } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord } from "../../utils/type-guards.js";
import { getRunFeatures } from "../../utils/warned-once.js";
import { mergeOpencodeConfigValues } from "../opencode-config.js";
import { readPreferredConfigFile } from "./preferred-config-file.js";
import { parseSharedConfig, type SharedConfigDocument } from "./shared-config-gateway.js";

type KiloConfigLocation = { relativeDirPath: string; relativeFilePath: string };

const configsIn = (relativeDirPath: string): [KiloConfigLocation, KiloConfigLocation] => [
  { relativeDirPath, relativeFilePath: KILO_JSONC_FILE_NAME },
  { relativeDirPath, relativeFilePath: KILO_JSON_FILE_NAME },
];

/**
 * The files Kilo's shared config can be written to, in order of preference. Kilo
 * loads `kilo.json` first and merges `kilo.jsonc` over it, so `kilo.jsonc` is
 * preferred.
 *
 * @see https://github.com/Kilo-Org/kilocode/blob/main/packages/opencode/src/config/config.ts
 */
export const kiloConfigCandidates = ({
  global,
}: {
  global: boolean;
}): [KiloConfigLocation, KiloConfigLocation] => configsIn(global ? KILO_GLOBAL_DIR : ".");

/**
 * The files Kilo's config is imported from, in order of preference. Kilo accepts
 * a project config at the root or under `.kilo/` ("for a cleaner setup"), so
 * both are read; generate only writes the root location.
 *
 * @see https://kilo.ai/docs/automate/mcp/using-in-kilo-code
 */
const kiloImportConfigCandidates = ({
  global,
}: {
  global: boolean;
}): [KiloConfigLocation, ...KiloConfigLocation[]] => [
  ...kiloConfigCandidates({ global }),
  ...(global ? [] : configsIn(KILO_DIR)),
];

/**
 * The part of a `kilo.json` server that `kilo.jsonc`'s entry of the same name is
 * merged over. As in Kilo's project configs, credentials written for one URL are not carried over
 * to another, and an entry of another type keeps only the shared fields.
 */
function mergeableKiloServer({ base, source }: { base: unknown; source: unknown }): unknown {
  if (!isRecord(base) || !isRecord(source)) return base;
  if (source.type !== undefined && source.type !== base.type) {
    const { enabled, timeout } = base;
    return {
      ...(enabled !== undefined && { enabled }),
      ...(timeout !== undefined && { timeout }),
    };
  }
  if (source.url !== undefined && source.url !== base.url) {
    const { headers: _headers, oauth: _oauth, ...rest } = base;
    return rest;
  }
  return base;
}

/**
 * `"permission": "deny"` is short for the catch-all, not for the whole map, and
 * `null` states nothing.
 */
function withPermissionMap(config: SharedConfigDocument): SharedConfigDocument {
  const { permission, ...rest } = config;
  if (typeof permission === "string") return { ...config, permission: { "*": permission } };
  return permission === null ? rest : config;
}

/** Merges `kilo.jsonc` over `kilo.json` as Kilo does. */
function mergeKiloConfigs({
  base,
  source,
}: {
  base: SharedConfigDocument;
  source: SharedConfigDocument;
}): SharedConfigDocument {
  const { mcp } = base;
  const sourceMcp = source.mcp;
  const merged = mergeOpencodeConfigValues(
    {
      ...base,
      ...(isRecord(mcp) &&
        isRecord(sourceMcp) && {
          mcp: Object.fromEntries(
            Object.entries(mcp).map(([name, server]) => [
              name,
              mergeableKiloServer({ base: server, source: sourceMcp[name] }),
            ]),
          ),
        }),
    },
    source,
  );
  return isRecord(merged) ? merged : source;
}

function parseKiloConfig({
  fileContent,
  filePath,
}: {
  fileContent: string | null;
  filePath: string;
}): SharedConfigDocument {
  return parseSharedConfig({
    format: "jsonc",
    fileContent: fileContent ?? "",
    filePath,
    jsoncParseErrors: "error",
  });
}

/** The top-level keys the import of each feature reads. */
const IMPORTED_KEYS_BY_FEATURE = {
  mcp: ["mcp", "tools", "permission"],
  permissions: ["permission", "sandbox"],
} as const;

/** Whether `value` holds a setting: not `null`, nor a map without entries. */
function statesSetting(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return !isRecord(value) || Object.keys(value).length > 0;
}

/**
 * Warns, once per run, when a project import reads the root config and leaves
 * settings of `.kilo/kilo.json(c)` out, although Kilo merges both locations. A
 * file that cannot be read or parsed is a warning too and never an error,
 * because the import works without it.
 */
async function warnUnreadKiloDirConfig({
  outputRoot,
  logger,
}: {
  outputRoot: string;
  logger: Logger;
}): Promise<void> {
  const features = getRunFeatures("kilo") ?? Object.keys(IMPORTED_KEYS_BY_FEATURE);
  const importedKeys = uniq(
    Object.entries(IMPORTED_KEYS_BY_FEATURE).flatMap(([feature, keys]) =>
      features.includes(feature) ? keys : [],
    ),
  );
  for (const candidate of configsIn(KILO_DIR)) {
    const file = quoteValueForWarning(
      toPosixPath(join(candidate.relativeDirPath, candidate.relativeFilePath)),
    );
    const prefix = `${file} is not imported, because Rulesync reads the Kilo config at the project root`;
    try {
      const config = parseKiloConfig(
        await readPreferredConfigFile({ outputRoot, candidates: [candidate] }),
      );
      const keys = importedKeys.filter((key) => statesSetting(config[key]));
      if (keys.length === 0) continue;
      warnOnceWithFallback(
        logger,
        `${prefix}, while Kilo merges both. These keys are left out: ` +
          `${keys.map(quoteValueForWarning).join(", ")}. Merge them into the root config if ` +
          `Rulesync should read them.`,
      );
    } catch (error) {
      warnOnceWithFallback(
        logger,
        `${prefix}, and it could not be checked for settings that are left out: ${formatError(error)}`,
      );
    }
  }
}

/**
 * Reads the Kilo config to import: the first location that states settings, with
 * its `kilo.jsonc` merged over its `kilo.json`. A malformed file is an error
 * naming it, so that it is not imported as if it had no rules or servers. With a
 * `logger`, settings of a location that is not read are warned about.
 */
export async function readKiloImportConfig({
  outputRoot,
  global,
  logger,
}: {
  outputRoot: string;
  global: boolean;
  logger?: Logger | undefined;
}): Promise<KiloConfigLocation & { json: SharedConfigDocument }> {
  const chosen = await readPreferredConfigFile({
    outputRoot,
    candidates: kiloImportConfigCandidates({ global }),
  });
  const { relativeDirPath, relativeFilePath } = chosen;
  const json = parseKiloConfig(chosen);
  if (logger && !global && relativeDirPath !== KILO_DIR && chosen.fileContent !== null) {
    await warnUnreadKiloDirConfig({ outputRoot, logger });
  }
  if (relativeFilePath !== KILO_JSONC_FILE_NAME) {
    return { relativeDirPath, relativeFilePath, json };
  }
  const base = parseKiloConfig(
    await readPreferredConfigFile({
      outputRoot,
      candidates: [{ relativeDirPath, relativeFilePath: KILO_JSON_FILE_NAME }],
    }),
  );
  return {
    relativeDirPath,
    relativeFilePath,
    json: mergeKiloConfigs({ base: withPermissionMap(base), source: withPermissionMap(json) }),
  };
}
