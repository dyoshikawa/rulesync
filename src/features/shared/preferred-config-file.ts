import { join } from "node:path";

import { readFileContentOrNull } from "../../utils/file.js";
import { isBlankJsonc } from "../../utils/jsonc.js";

type ConfigFileLocation = {
  relativeDirPath: string;
  relativeFilePath: string;
};

/**
 * Picks the one JSONC config file a tool's features work on out of the names
 * the tool reads (`kilo.jsonc` / `kilo.json`), given in order of preference.
 * Every feature of a tool has to choose through this, or two of them write
 * different files.
 *
 * A file with nothing but whitespace and comments states no settings, so it
 * must not hide the next one: the first file that states some is chosen, then
 * the first that exists, then the first candidate, with `fileContent: null`.
 */
export async function readPreferredConfigFile({
  outputRoot,
  candidates,
}: {
  outputRoot: string;
  candidates: readonly [ConfigFileLocation, ...ConfigFileLocation[]];
}): Promise<ConfigFileLocation & { fileContent: string | null; filePath: string }> {
  let blank: (ConfigFileLocation & { fileContent: string; filePath: string }) | undefined;
  for (const { relativeDirPath, relativeFilePath } of candidates) {
    const filePath = join(outputRoot, relativeDirPath, relativeFilePath);
    const fileContent = await readFileContentOrNull(filePath);
    if (fileContent === null) {
      continue;
    }
    const found = { relativeDirPath, relativeFilePath, fileContent, filePath };
    if (!isBlankJsonc(fileContent)) {
      return found;
    }
    blank ??= found;
  }
  const { relativeDirPath, relativeFilePath } = candidates[0];
  return (
    blank ?? {
      relativeDirPath,
      relativeFilePath,
      fileContent: null,
      filePath: join(outputRoot, relativeDirPath, relativeFilePath),
    }
  );
}
