import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["src/e2e/**/*.spec.ts"],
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
    maxWorkers: 1,
    fileParallelism: false,
  },
});
