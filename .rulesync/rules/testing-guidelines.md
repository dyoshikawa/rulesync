---
root: false
targets: ["*"]
description: "When you write tests, must follow these guidelines."
globs: ["**/*.test.ts", "src/e2e/**/*.spec.ts"]
---

# Testing Guidelines

- Test code files should be placed next to the implementation. This is called the co-location pattern.
  - For example, if the implementation file is `src/a.ts`, the test code file should be `src/a.test.ts`.
- For all test code, to avoid polluting the git managed files, must use the unified test directories: one of its own per test, as the project directory or as the pseudo-home directory.
  - To use the unified test directory, you must use the `setupTestDirectory` function from `src/test-utils/test-directories.ts` and mock `process.cwd()` to return the test directory. You must not use `process.chdir()` instead of mocking `process.cwd()` because `process.chdir()` changes the current working directory globally and affects other tests. If you want to test some behavior in global mode, use the pseudo-home directory by `setupTestDirectory({ home: true })` and mock `getHomeDirectory()` to return the pseudo-home directory.

    ```typescript
    // Example with project directory
    describe("Test Name", () => {
      let testDir: string;
      let cleanup: () => Promise<void>;

      beforeEach(async () => {
        ({ testDir, cleanup } = await setupTestDirectory());
        vi.spyOn(process, "cwd").mockReturnValue(testDir);
      });

      afterEach(async () => {
        await cleanup();
      });

      it("Test Case", async () => {
        // Run test using testDir
        await RulesyncRule.fromFile({
          outputRoot: testDir,
          relativeFilePath: "test.md",
        });
        // ...
      });
    });
    ```

    ```typescript
    // Example with pseudo-home directory
    const { getHomeDirectoryMock } = vi.hoisted(() => {
      return {
        getHomeDirectoryMock: vi.fn(),
      };
    });
    vi.mock("../utils/file.js", async () => {
      const actual = await vi.importActual<typeof import("../utils/file.js")>("../utils/file.js");
      return {
        ...actual,
        getHomeDirectory: getHomeDirectoryMock,
      };
    });

    describe("Test Name", () => {
      let testDir: string;
      let cleanup: () => Promise<void>;

      beforeEach(async () => {
        ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
        getHomeDirectoryMock.mockReturnValue(testDir);
      });

      afterEach(async () => {
        await cleanup();
        getHomeDirectoryMock.mockClear();
      });

      it("Test Case", async () => {
        // Run test using testDir
        const subDir = join(testDir, "subdir");
        await ensureDir(subDir);
        // ...
      });
    });
    ```

  - Exceptionally, in E2E testing, you can use process.chdir() to change the current working directory to the test directory because E2E tests are intended to simulate conditions that are as close as possible to real user operations.

- In test, don't change dirs or files out of the project directory even though it's in global mode to make it easier to test some behavior and avoid polluting those.
- `getHomeDirectory()` in `src/utils/file.ts` respects the `HOME_DIR` environment variable regardless of `NODE_ENV`. When `HOME_DIR` is set, it always returns that value. This is used by E2E tests to specify a pseudo-home directory for global mode testing without depending on `NODE_ENV` (which may not be available in compiled binaries).
- When `NODE_ENV` is `test`:
  - All logs by `Logger` in `src/utils/logger.ts` are suppressed.
    - When you want to log in test, use `console.log` and run `bunx --no-install vp test run --silent=false` to see the logs.
  - `getHomeDirectory()` in `src/utils/file.ts` throws an error if `HOME_DIR` is not set, to enforce explicit mocking.
  - `isEnvTest()` in `src/utils/vitest.ts` is a function that dynamically checks `process.env.NODE_ENV === "test"` at call time. Note: bun compiled binaries may not respect runtime `NODE_ENV` changes, so prefer `HOME_DIR` for E2E tests.
- Unit test files run in two Vitest projects (`vitest.config.ts`). The files of a project run one after another in the same worker processes. A file that calls `vi.mock()` (or `vi.doMock()`, `vi.unmock()`, `vi.resetModules()`) is put into the `mocking` project by itself, which loads all modules anew for each file. All others are in the `shared` project: they share one module graph per worker.
  - In a `shared` file, module-level state of `src/` survives into the next file. Reset it in the test, or in `src/test-utils/vitest-setup-shared.ts` when any file could change it. That file already restores spies, stubs, `process.env`, `process.argv`, `process.execPath`, the fallback logger and more after each file.
  - When a test fails only together with others, repeat the order with `bun run test --sequence.shuffle.files --sequence.seed=<n>`, with `VITEST_MAX_WORKERS=1` to run every file in one process.
- E2E spec files run in parallel, one process per file, but the tests of one file run one after another, because the helpers call `process.chdir()`. Without `RULESYNC_CMD`, the CLI is compiled from `src/` once per run with Bun, as for the releases. `RULESYNC_E2E_RUNTIME=node bun run test:e2e` runs it on Node.js instead, as the npm package does; that takes several times as long, but is the only E2E run on Node.js, as CI tests the binaries.
- On Linux, `setupTestDirectory()` puts its directories in the user's in-memory runtime directory (`XDG_RUNTIME_DIR`) when there is room, and in `tmp/tests` otherwise. Do not build such a path by hand.
- Do not wait for a fixed time in a test: poll for what must happen, or use fake timers. Where a test has to wait for processes or real timers, give each test its own directory and use `describe.concurrent`.
