import { execFileSync } from "node:child_process";
import { join, relative } from "node:path";

export const repoRoot = join(import.meta.dirname, "..");

/**
 * Format generated files with the repo's formatter so drift checks compare
 * stable output. It runs through `vp fmt`, like `fmt` and `fmt:check`, because
 * Vite+ brings its own Oxfmt version, and two versions that format differently
 * could never satisfy both checks. Shared by the generator scripts (docs content, supported-tools
 * tables) so a fix here reaches every call site. Only pass tracked files:
 * since oxfmt 0.62.0, gitignored paths are skipped even when passed
 * explicitly, and the command fails with "Expected at least one target file".
 *
 * A shell resolves bunx on Windows. `--no-install` keeps bunx from
 * silently fetching another Vite+ version when the pinned devDependency is
 * missing, which would surface as an unexplained drift-check failure. stderr is
 * inherited so a formatter failure stays diagnosable.
 */
export const runOxfmt = (paths: string[]): void => {
  if (paths.length === 0) {
    return;
  }
  execFileSync(
    "bunx",
    ["--no-install", "vp", "fmt", ...paths.map((path) => relative(repoRoot, path))],
    {
      cwd: repoRoot,
      stdio: ["ignore", "ignore", "inherit"],
      shell: process.platform === "win32",
    },
  );
};
