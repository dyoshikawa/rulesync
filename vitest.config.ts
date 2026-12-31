import { globSync, readFileSync } from "node:fs";

import { defineConfig } from "vite-plus";

const include = ["src/**/*.test.ts", "scripts/**/*.test.ts"];

// Loading the module graph again for each of ~800 files takes more time than the
// tests themselves, so files share one graph per worker. A test file that
// replaces modules cannot: the `mocking` project drops all modules before each of
// its files. It still reuses the worker process, with what does not change in it
// (Node.js, Vitest, the packages in `node_modules`). The list is read from the
// files, so a file that starts to use `vi.mock()` moves there by itself.
const mocksModules = /\bvi\s*\.\s*(?:mock|doMock|unmock|doUnmock|resetModules)\s*\(/;
const mockingFiles = globSync(include, { cwd: import.meta.dirname })
  .filter((file) => mocksModules.test(readFileSync(new URL(file, import.meta.url), "utf8")))
  .map((file) => file.replaceAll("\\", "/"));

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    isolate: false,
    globalSetup: ["src/test-utils/test-root-global-setup.ts"],
    // Workers wait for files and child processes much of the time, so none is held
    // back for the main process. `VITEST_MAX_WORKERS` still wins.
    maxWorkers: "100%",
    // Only for `describe.concurrent`, whose tests wait for child processes.
    maxConcurrency: 16,
    projects: [
      {
        extends: true,
        test: {
          name: "shared",
          include,
          exclude: mockingFiles,
          setupFiles: [
            "src/test-utils/vitest-setup.ts",
            "src/test-utils/vitest-setup-shared.ts",
            "src/test-utils/vitest-setup-logger.ts",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "mocking",
          include: mockingFiles,
          setupFiles: [
            "src/test-utils/vitest-setup-mocking.ts",
            "src/test-utils/vitest-setup.ts",
            "src/test-utils/vitest-setup-shared.ts",
          ],
        },
      },
    ],
    // Neutralize the tool home overrides before any test module loads. They
    // change the paths `getSettablePaths` returns (and therefore the shared-file
    // keys derived at module load), so a developer who exports them — which the
    // Hermes, Kimi, deepagents, DeepSeek Harness, Freehand, oh-my-pi, Kiro CLI and Claude Code users this code targets are the most likely
    // to do — would otherwise see unrelated specs fail on `bun run cicheck`. Specs
    // that exercise the overrides set them explicitly at runtime.
    env: {
      HERMES_HOME: "",
      KIMI_CODE_HOME: "",
      KIMCHI_CODING_AGENT_DIR: "",
      DEEPAGENTS_HOME: "",
      DSH_HOME: "",
      FREEHAND_HOME: "",
      KIRO_HOME: "",
      CLAUDE_CONFIG_DIR: "",
      CODEX_HOME: "",
      // oh-my-pi's agent-directory overrides. An empty `OMP_PROFILE` also makes
      // oh-my-pi (and rulesync) ignore `PI_PROFILE`.
      OMP_PROFILE: "",
      PI_PROFILE: "",
      PI_CODING_AGENT_DIR: "",
      PI_CONFIG_DIR: "",
    },
    typecheck: {
      enabled: false,
      include: ["src/**/*.test-d.ts"],
    },
    watch: false,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.test.ts",
        "src/**/*.spec.ts",
        "src/**/*.test-d.ts",
        "src/cli/index.ts",
        "src/cli/npm.ts",
      ],
    },
  },
});
