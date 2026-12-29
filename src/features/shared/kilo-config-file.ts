import {
  KILO_DIR,
  KILO_GLOBAL_DIR,
  KILO_JSON_FILE_NAME,
  KILO_JSONC_FILE_NAME,
} from "../../constants/kilo-paths.js";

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
export const kiloImportConfigCandidates = ({
  global,
}: {
  global: boolean;
}): [KiloConfigLocation, ...KiloConfigLocation[]] => [
  ...kiloConfigCandidates({ global }),
  ...(global ? [] : configsIn(KILO_DIR)),
];
