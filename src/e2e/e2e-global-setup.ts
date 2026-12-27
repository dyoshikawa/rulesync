import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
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
  // The executable falls back to the real home directory, which the bundle refuses
  // under `NODE_ENV=test`. A spec that sets no home of its own gets this one, where
  // nothing can be written, so the real one is never touched.
  process.env.HOME_DIR ||= join(process.cwd(), "package.json", "no-home-for-this-spec");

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
    // oxlint-disable-next-line no-console -- tells why the run is slower
    console.warn(
      `Running the E2E tests on Node.js, as Bun could not compile or start the CLI: ${String(error)}`,
    );
    return undefined;
  }
}

async function bundle(outDir: string): Promise<string> {
  await build({
    config: false,
    // Laid out as in the npm package, where the entry finds the program and
    // keeps its compiled code.
    entry: { "cli/index": "src/cli/index.ts", "cli/program": "src/cli/program.ts" },
    format: ["esm", "cjs"],
    outDir: join(outDir, "dist"),
    dts: false,
    fixedExtension: false,
    logLevel: "error",
  });
  const entryPath = join(outDir, "dist", "cli", "index.js");
  // The entry goes on without its code cache when that fails, which no spec
  // would notice.
  await execFileAsync(process.execPath, [entryPath, "--version"], {
    env: { ...process.env, CI: "", NODE_DISABLE_COMPILE_CACHE: "" },
  });
  const files = await readdir(join(outDir, "node_modules", ".cache", "rulesync"), {
    recursive: true,
  });
  if (!files.some((file) => file.endsWith("program.cjs.bin"))) {
    throw new Error("The CLI did not keep its compiled code.");
  }
  return entryPath;
}
