import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { build } from "vite-plus/pack";

const execFileAsync = promisify(execFile);

/**
 * Builds the CLI once per run, from the current sources and in a directory of its
 * own that is removed after the run. The ~2,000 CLI children spend nearly all of
 * their time starting, so it is the standalone executable CI and the releases
 * use, which starts about seven times as fast as the bundle does on Node.js. That
 * bundle takes its place where Bun cannot compile it, or with
 * `RULESYNC_E2E_RUNTIME=node`. Nothing to do when `RULESYNC_CMD` names a compiled
 * binary, as in CI.
 */
export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  if (process.env.RULESYNC_CMD) return undefined;

  // Inside the repository, so that the bundle finds `node_modules`.
  const parentDir = join(process.cwd(), "tmp");
  await mkdir(parentDir, { recursive: true });
  const outDir = await mkdtemp(join(parentDir, "e2e-cli-"));
  const remove = () => rm(outDir, { recursive: true, force: true });
  try {
    // The test workers inherit it.
    process.env.RULESYNC_E2E_CLI =
      process.env.RULESYNC_E2E_RUNTIME === "node"
        ? await bundle(outDir)
        : ((await compile(outDir)) ?? (await bundle(outDir)));

    // The executable does not refuse to fall back to the real home directory, as
    // the bundle does under `NODE_ENV=test`: a spec that sets no home of its own
    // gets an empty one.
    if (!process.env.HOME_DIR) {
      process.env.HOME_DIR = join(outDir, "home");
      await mkdir(process.env.HOME_DIR);
    }
  } catch (error) {
    await remove();
    throw error;
  }
  return remove;
}

/** The same command as in `.github/actions/build-bun-binary`. */
async function compile(outDir: string): Promise<string | undefined> {
  const outFile = join(outDir, process.platform === "win32" ? "rulesync.exe" : "rulesync");
  try {
    await execFileAsync("bun", [
      "compile",
      "--no-script",
      "--minify",
      `--outfile=${outFile}`,
      "./src/cli/index.ts",
    ]);
    await execFileAsync(outFile, ["--version"]);
    return outFile;
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    // oxlint-disable-next-line no-console -- tells why the run is slower
    console.warn(`Running the E2E tests on Node.js, as Bun cannot compile the CLI: ${reason}`);
    return undefined;
  }
}

async function bundle(outDir: string): Promise<string> {
  await build({
    config: false,
    entry: { index: "src/cli/index.ts" },
    format: "esm",
    outDir,
    dts: false,
    fixedExtension: false,
    logLevel: "error",
  });
  process.env.NODE_COMPILE_CACHE = join(outDir, "compile-cache");
  return join(outDir, "index.js");
}
