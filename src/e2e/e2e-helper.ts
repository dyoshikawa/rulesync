import { execFile } from "node:child_process";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, expect } from "vite-plus/test";

import { setupTestDirectory } from "../test-utils/test-directories.js";
import type { ToolTarget } from "../types/tool-targets.js";

// Save original working directory
const originalCwd = process.cwd();

export const execFileAsync = promisify(execFile);

// Validate process.env.RULESYNC_CMD
if (process.env.RULESYNC_CMD) {
  const resolvedRulesyncCmd = resolve(process.env.RULESYNC_CMD);
  const splittedResolvedRulesyncCmd = resolvedRulesyncCmd.split(sep);
  const valid =
    splittedResolvedRulesyncCmd.at(-2) === "dist-bun" &&
    splittedResolvedRulesyncCmd.at(-1)?.startsWith("rulesync-");
  if (!valid) {
    throw new Error(
      `Invalid RULESYNC_CMD: must start with 'dist-bun' directory and end with 'rulesync-<platform>-<arch>': ${process.env.RULESYNC_CMD}`,
    );
  }
}

// The CLI under test: the binary `RULESYNC_CMD` names (relative to the
// repository), or the bundle `e2e-global-setup.ts` made from the sources.
// For execFile, we need to separate command and arguments
function resolveCli(): { cmd: string; args: string[] } {
  if (process.env.RULESYNC_CMD) {
    return { cmd: join(originalCwd, process.env.RULESYNC_CMD), args: [] };
  }
  if (!process.env.RULESYNC_E2E_CLI) {
    throw new Error("RULESYNC_E2E_CLI is not set: run the E2E tests with `pnpm test:e2e`");
  }
  return { cmd: process.execPath, args: [process.env.RULESYNC_E2E_CLI] };
}
export const { cmd: rulesyncCmd, args: rulesyncArgs } = resolveCli();

/**
 * Runs the `rulesync generate` command with the given target and feature.
 */
export async function runGenerate({
  target,
  features,
  global = false,
  deleteFiles = false,
  check = false,
  dryRun = false,
  simulateCommands = false,
  simulateSubagents = false,
  simulateSkills = false,
  inputRoot,
  inputRoots,
  outputRoots,
  env,
}: {
  target: string;
  features: string;
  global?: boolean;
  deleteFiles?: boolean;
  check?: boolean;
  dryRun?: boolean;
  simulateCommands?: boolean;
  simulateSubagents?: boolean;
  simulateSkills?: boolean;
  inputRoot?: string;
  inputRoots?: string[];
  outputRoots?: string;
  env?: Record<string, string>;
}): Promise<{ stdout: string; stderr: string }> {
  // The deprecated singular form takes a parent directory and appends
  // `.rulesync`; the plural form takes source-tree paths exactly as supplied.
  const args = [
    ...rulesyncArgs,
    "generate",
    "--targets",
    target,
    "--features",
    features,
    ...(global ? ["--global"] : []),
    ...(deleteFiles ? ["--delete"] : []),
    ...(check ? ["--check"] : []),
    ...(dryRun ? ["--dry-run"] : []),
    ...(simulateCommands ? ["--simulate-commands"] : []),
    ...(simulateSubagents ? ["--simulate-subagents"] : []),
    ...(simulateSkills ? ["--simulate-skills"] : []),
    ...(inputRoot ? ["--input-root", inputRoot] : []),
    ...(inputRoots && inputRoots.length > 0 ? ["--input-roots", ...inputRoots] : []),
    ...(outputRoots ? ["--output-roots", outputRoots] : []),
  ];
  return execFileAsync(rulesyncCmd, args, env ? { env: { ...process.env, ...env } } : {});
}

/**
 * Runs the `rulesync import` command with the given target and feature.
 */
export async function runImport({
  target,
  features,
  global = false,
  outputRoot,
  env,
}: {
  target: string;
  features: string;
  global?: boolean;
  outputRoot?: string;
  env?: Record<string, string>;
}): Promise<{ stdout: string; stderr: string }> {
  const args = [
    ...rulesyncArgs,
    "import",
    "--targets",
    target,
    "--features",
    features,
    ...(global ? ["--global"] : []),
    ...(outputRoot ? ["--output-root", outputRoot] : []),
  ];
  return execFileAsync(rulesyncCmd, args, env ? { env: { ...process.env, ...env } } : {});
}

/**
 * Points `HOME_DIR` at `homeDir` for the CLI children of one test, and gives
 * back a function that restores the value it had. The previous value is read
 * before anything is awaited, so no other hook can change it in between.
 */
function useHomeDirForChildren(homeDir: string): () => void {
  const previousHomeDir = process.env.HOME_DIR;
  process.env.HOME_DIR = homeDir;
  return () => {
    if (previousHomeDir === undefined) {
      delete process.env.HOME_DIR;
    } else {
      process.env.HOME_DIR = previousHomeDir;
    }
  };
}

/** Runs every cleanup, even when an earlier one throws, and rethrows the first error. */
async function runCleanups(cleanups: Array<() => Promise<void>>): Promise<void> {
  let firstError: unknown;
  let failed = false;
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      if (!failed) {
        firstError = error;
        failed = true;
      }
    }
  }
  if (failed) {
    throw firstError;
  }
}

/**
 * Sets up a temporary test directory and provides lifecycle hooks for e2e tests.
 * Call within a describe block to register beforeEach/afterEach automatically.
 * Returns a getter for the testDir path (available after beforeEach runs).
 *
 * Every CLI child also gets an empty pseudo-home through `HOME_DIR`. A project
 * run still reads some user-level files (Codex's `~/.codex/config.toml`, for
 * one), and the child inherits `NODE_ENV=test` from vitest, under which
 * `getHomeDirectory()` throws without `HOME_DIR`; the compiled binary CI runs
 * ignores `NODE_ENV` and would read the runner's real home instead. A spec
 * that passes its own `HOME_DIR` in `env` still wins.
 *
 * NOTE: `process.chdir()` and `HOME_DIR` affect the entire Node.js process. Test files run in
 * parallel, each in a process of its own (`pool: "forks"` in vitest.e2e.config.ts), but the
 * tests of one file must run one after another: do not use `describe.concurrent` here.
 */
export function useTestDirectory(): { getTestDir: () => string } {
  let testDir = "";
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- default avoids undefined if beforeEach fails
  let cleanup: () => Promise<void> = async () => {};
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- default avoids undefined if beforeEach fails
  let cleanupHome: () => Promise<void> = async () => {};
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- default avoids undefined if beforeEach fails
  let restoreHomeDir: () => void = () => {};

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    let homeDir: string;
    ({ testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true }));
    restoreHomeDir = useHomeDirForChildren(homeDir);
    process.chdir(testDir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    restoreHomeDir();
    restoreHomeDir = () => {};
    await runCleanups([cleanup, cleanupHome]);
  });

  return {
    getTestDir: () => testDir,
  };
}

/**
 * Sets up two temporary directories for global mode e2e tests:
 * - projectDir: working directory (contains .rulesync source files)
 * - homeDir: simulated home directory (where global output is written)
 *
 * `HOME_DIR` points at homeDir for every CLI child, so a project-scope run in
 * such a spec reads the simulated home too (see {@link useTestDirectory}).
 *
 * NOTE: As with useTestDirectory, the tests of one file must run one after another.
 */
export function useGlobalTestDirectories(): {
  getProjectDir: () => string;
  getHomeDir: () => string;
} {
  let projectDir = "";
  let homeDir = "";
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- default avoids undefined if beforeEach fails
  let cleanupProject: () => Promise<void> = async () => {};
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- default avoids undefined if beforeEach fails
  let cleanupHome: () => Promise<void> = async () => {};
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- default avoids undefined if beforeEach fails
  let restoreHomeDir: () => void = () => {};

  beforeEach(async () => {
    ({ testDir: projectDir, cleanup: cleanupProject } = await setupTestDirectory());
    ({ testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true }));
    restoreHomeDir = useHomeDirForChildren(homeDir);
    process.chdir(projectDir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    restoreHomeDir();
    restoreHomeDir = () => {};
    await runCleanups([cleanupProject, cleanupHome]);
  });

  return {
    getProjectDir: () => projectDir,
    getHomeDir: () => homeDir,
  };
}

type ProcessorTargets = {
  getToolTargets(options?: { global?: boolean; importOnly?: boolean }): ToolTarget[];
};

/**
 * Asserts that an e2e generate/global happy-path matrix stays in lock-step with
 * the tool targets a feature processor actually declares, so adding a tool to a
 * processor without wiring it into the matrix (or dropping one) fails CI instead
 * of silently eroding coverage.
 *
 * The declared targets (from `getToolTargets`) must be covered by the union of
 * `testedTargets` (tools with an entry in the matrix `it.each` dictionary) and
 * `untested` (tools intentionally excluded from this matrix — e.g. tools whose
 * output only exists in another scope, or that merge into a shared file). Every
 * excluded tool must be listed explicitly with a reason so the omission is a
 * conscious decision rather than an accidental gap.
 *
 * `testedTargets` and `untested` must be disjoint: a tool cannot be both tested
 * and intentionally untested. (A tool may legitimately appear more than once
 * *within* `testedTargets` when it is exercised by several matrices — e.g. a
 * tool that emits both a root `AGENTS.md` and a nested tree — so duplicates
 * within a single side are allowed.)
 *
 * `-legacy` targets are dropped from the comparison: they are duplicate aliases
 * that the same tables/generators exclude, and are never exercised end-to-end.
 *
 * Mirrors the "derive from the implementation, fail on drift" idiom already used
 * by the TOOL_DISPLAY completeness check and the gitignore derivation.
 */
export function assertGenerateMatrixCoversTargets({
  processor,
  testedTargets,
  untested = [],
  global = false,
}: {
  processor: ProcessorTargets;
  testedTargets: readonly string[];
  untested?: readonly string[];
  global?: boolean;
}): void {
  const declared = processor
    .getToolTargets({ global })
    .filter((target) => !target.endsWith("-legacy"));
  const declaredSet = new Set<string>(declared);

  // `testedTargets` and `untested` must be disjoint — a tool listed as both
  // tested and intentionally untested is a contradiction the stray/uncovered
  // checks below cannot catch (each set covers it, so neither fires).
  const overlap = testedTargets.filter((t) => untested.includes(t)).toSorted();
  expect(
    overlap,
    `These targets are listed in both \`testedTargets\` and \`untested\` (a target cannot be both tested and intentionally untested): ${overlap.join(", ")}`,
  ).toEqual([]);

  const stray = [...testedTargets, ...untested].filter((t) => !declaredSet.has(t)).toSorted();
  expect(
    stray,
    `These matrix/untested entries are not declared by the processor (stale or mistyped): ${stray.join(", ")}`,
  ).toEqual([]);

  const covered = new Set<string>([...testedTargets, ...untested]);
  const uncovered = declared.filter((t) => !covered.has(t)).toSorted();
  expect(
    uncovered,
    `These tools are declared by the processor but missing from the e2e matrix. Add each to the matrix dictionary, or to the \`untested\` list with a reason: ${uncovered.join(", ")}`,
  ).toEqual([]);
}
