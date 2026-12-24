import { join } from "node:path";

import * as smolToml from "smol-toml";

import { quoteForLog } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { directoryExists, listFileNames, readFileContent } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";

/**
 * Where Vibe v3.2.4+ reads the fragments a user config can be split into:
 * `~/.vibe/config.d/*.toml`, user scope only. Vibe merges them in file-name
 * order below `~/.vibe/config.toml`, with each field's own strategy, and never
 * writes there. Hidden files and names not ending in `.toml` are skipped.
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.2.7/vibe/core/config/layers/fragments.py
 */
export const VIBE_CONFIG_FRAGMENTS_DIR_PATH = join(".vibe", "config.d");

/** How a warning names the fragments directory. */
export const VIBE_CONFIG_FRAGMENTS_DISPLAY_PATH = "~/.vibe/config.d/";

export type VibeConfigFragment = {
  fileName: string;
  config: Record<string, unknown>;
};

/**
 * Read `<outputRoot>/.vibe/config.d/*.toml` in file-name order, the order Vibe
 * merges them in. A missing directory has no fragments; a fragment that is not
 * valid TOML throws, naming the file, as Vibe refuses to start on one.
 */
export async function readVibeConfigFragments({
  outputRoot,
}: {
  outputRoot: string;
}): Promise<VibeConfigFragment[]> {
  const dirPath = join(outputRoot, VIBE_CONFIG_FRAGMENTS_DIR_PATH);
  if (!(await directoryExists(dirPath))) {
    return [];
  }
  // By code point, as Python sorts them: JavaScript's default order compares
  // UTF-16 units, which puts an emoji before U+E000-U+FFFF. UTF-8 bytes compare
  // the way code points do.
  const fileNames = (
    await listFileNames(dirPath, { nameFilter: (name) => name.endsWith(".toml") })
  ).toSorted((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  const fragments: VibeConfigFragment[] = [];
  for (const fileName of fileNames) {
    const filePath = join(dirPath, fileName);
    const content = await readFileContent(filePath);
    let config: Record<string, unknown>;
    try {
      config = smolToml.parse(content);
    } catch (error) {
      // oxlint-disable-next-line preserve-caught-error -- the parser's error quotes the fragment's lines, which can hold a secret.
      throw new Error(
        `Invalid Vibe config fragment ${quoteForLog(filePath)}: ${describeTomlError(error)}`,
      );
    }
    fragments.push({ fileName, config });
  }
  return fragments;
}

/**
 * Where a fragment fails to parse, without the parser's message: smol-toml
 * quotes the offending lines in it, and a fragment line can hold a secret
 * such as an MCP server's `Authorization` header.
 */
function describeTomlError(error: unknown): string {
  if (error instanceof smolToml.TomlError) {
    return `not valid TOML (line ${error.line}, column ${error.column})`;
  }
  return "not valid TOML";
}

/**
 * {@link readVibeConfigFragments} for a path that only warns about the
 * fragments: one that cannot be read is reported and leaves no fragments,
 * instead of failing the run over a file rulesync does not write.
 */
export async function readVibeConfigFragmentsForWarning({
  outputRoot,
  logger,
}: {
  outputRoot: string;
  logger?: Logger;
}): Promise<VibeConfigFragment[]> {
  try {
    return await readVibeConfigFragments({ outputRoot });
  } catch (error) {
    logger?.warn(
      `Could not read the Vibe config fragments in ${VIBE_CONFIG_FRAGMENTS_DISPLAY_PATH}: ` +
        formatError(error),
    );
    return [];
  }
}

/**
 * The fragments that set any of `keys`, each with the keys it sets, written as
 * `"a.toml" (tools, disabled_tools)` for a warning. Empty when none does.
 */
export function describeVibeConfigFragmentsSettingKeys({
  fragments,
  keys,
}: {
  fragments: VibeConfigFragment[];
  keys: readonly string[];
}): string[] {
  return fragments.flatMap(({ fileName, config }) => {
    const set = keys.filter((key) => Object.hasOwn(config, key));
    return set.length > 0 ? [`${quoteForLog(fileName)} (${set.join(", ")})`] : [];
  });
}
