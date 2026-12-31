import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["src/e2e/**/*.spec.ts"],
    globalSetup: ["src/test-utils/test-root-global-setup.ts", "src/e2e/e2e-global-setup.ts"],
    // The specs call `process.chdir()`, which needs a process per test file:
    // it is not available in worker threads.
    pool: "forks",
    // A worker mostly waits for its CLI child, so none is held back for the main
    // process. `VITEST_MAX_WORKERS` still wins.
    maxWorkers: "100%",
    // E2E helpers spread `process.env` into the CLI child, so an exported
    // HERMES_HOME/KIMI_CODE_HOME/DEEPAGENTS_HOME/DSH_HOME/FREEHAND_HOME/KIRO_HOME/CLAUDE_CONFIG_DIR (or an oh-my-pi
    // OMP_PROFILE/PI_CODING_AGENT_DIR/PI_CONFIG_DIR) would redirect global output
    // away from the pseudo-home the specs assert against, and an exported
    // XDG_CONFIG_HOME would point `init` at the runner's real user config
    // instead of the pseudo-home. Specs that exercise the overrides pass them
    // explicitly per invocation.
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
      XDG_CONFIG_HOME: "",
    },
    testTimeout: 60000, // E2E tests may take longer
    hookTimeout: 60000,
    watch: false,
  },
});
