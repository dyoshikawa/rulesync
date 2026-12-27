// cspell:ignore statfs tmpfs bavail
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statfsSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const NAME_PREFIX = "rulesync-tests-";
/** Far more than a run ever holds at once. */
const MIN_FREE_BYTES = 512 * 1024 ** 2;
const LEFTOVER_AGE_MS = 60 * 60 * 1000;
/** What `statfs()` reports for a file system in memory (tmpfs). */
const IN_MEMORY_TYPE = 0x01021994;

/**
 * Puts the directories of `setupTestDirectory()` in memory where the system
 * offers a place for it: the user's runtime directory on Linux. The suite
 * creates and removes tens of thousands of small files, and on a disk that is a
 * large part of its time. Everywhere else the tests keep using `tmp/tests` in the
 * repository. (`/dev/shm` would not do: rulesync never carries files from `/dev`.)
 */
export default function setup(): (() => void) | undefined {
  // Set by the caller: nothing to make, nor to remove.
  if (process.env.RULESYNC_TEST_ROOT) return undefined;

  const testRoot = createInMemoryRoot(process.env.XDG_RUNTIME_DIR);
  if (testRoot === undefined) return undefined;

  // The test workers inherit it.
  process.env.RULESYNC_TEST_ROOT = testRoot;
  return () => {
    delete process.env.RULESYNC_TEST_ROOT;
    rmSync(testRoot, { recursive: true, force: true });
  };
}

function createInMemoryRoot(runtimeDir: string | undefined): string | undefined {
  if (process.platform !== "linux" || !runtimeDir) return undefined;
  let testRoot: string | undefined;
  try {
    const { type, bavail, bsize } = statfsSync(runtimeDir);
    if (type !== IN_MEMORY_TYPE || bavail * bsize < MIN_FREE_BYTES) return undefined;
    removeLeftovers(runtimeDir);
    testRoot = mkdtempSync(join(runtimeDir, `${NAME_PREFIX}${process.pid}-`));
    // Generated modules are loaded as they would be inside the repository.
    copyFileSync("package.json", join(testRoot, "package.json"));
    symlinkSync(join(process.cwd(), "node_modules"), join(testRoot, "node_modules"));
    // Some tests run scripts they wrote, which a mount may refuse.
    const script = join(testRoot, "probe.sh");
    writeFileSync(script, "#!/bin/sh\n");
    chmodSync(script, 0o755);
    execFileSync(script);
    rmSync(script);
    return testRoot;
  } catch {
    if (testRoot !== undefined) rmSync(testRoot, { recursive: true, force: true });
    return undefined;
  }
}

/**
 * Removes what runs that were killed left behind, which would stay in memory. Only
 * after a while, as a run in a container may share the directory but not the PIDs.
 */
function removeLeftovers(runtimeDir: string): void {
  for (const name of readdirSync(runtimeDir)) {
    const pid = new RegExp(`^${NAME_PREFIX}(\\d+)-`).exec(name)?.[1];
    if (pid !== undefined && !isRunning(Number(pid)) && isOld(join(runtimeDir, name))) {
      try {
        rmSync(join(runtimeDir, name), { recursive: true, force: true });
      } catch (error) {
        // A test may have been killed while a directory of its was unreadable.
        // oxlint-disable-next-line no-console -- it takes memory until it is removed
        console.warn(`Could not remove what a killed test run left: ${String(error)}`);
      }
    }
  }
}

function isOld(path: string): boolean {
  const stats = statSync(path, { throwIfNoEntry: false });
  return stats !== undefined && Date.now() - stats.mtimeMs > LEFTOVER_AGE_MS;
}

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}
