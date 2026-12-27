import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { build } from "vite-plus/pack";

/**
 * Bundles the CLI once per run, so that the ~2,000 CLI children do not each
 * compile the TypeScript sources. The bundle is always made from the current
 * sources, in a directory of its own, and removed after the run. Nothing to do
 * when `RULESYNC_CMD` names a compiled binary, as in CI.
 */
export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  if (process.env.RULESYNC_CMD) return undefined;

  // Inside the repository, so that the bundle finds `node_modules`.
  const parentDir = join(process.cwd(), "tmp");
  await mkdir(parentDir, { recursive: true });
  const outDir = await mkdtemp(join(parentDir, "e2e-cli-"));
  const remove = () => rm(outDir, { recursive: true, force: true });
  try {
    await build({
      config: false,
      entry: { index: "src/cli/index.ts" },
      format: "esm",
      outDir,
      dts: false,
      fixedExtension: false,
      logLevel: "error",
    });
  } catch (error) {
    await remove();
    throw error;
  }

  // The test workers inherit both.
  process.env.RULESYNC_E2E_CLI = join(outDir, "index.js");
  process.env.NODE_COMPILE_CACHE = join(outDir, "compile-cache");
  return remove;
}
