import { join } from "node:path";

import { ensureDir, writeFileContent } from "../utils/file.js";

/** Writes a Vibe user config fragment, `<homeDir>/.vibe/config.d/<fileName>`. */
export async function writeVibeConfigFragment({
  homeDir,
  fileName,
  lines,
}: {
  homeDir: string;
  fileName: string;
  lines: readonly string[];
}): Promise<void> {
  const dir = join(homeDir, ".vibe", "config.d");
  await ensureDir(dir);
  await writeFileContent(join(dir, fileName), lines.join("\n"));
}
