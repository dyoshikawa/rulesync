import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    exclude: ["src/**/*.spec.ts"], // Exclude E2E tests
    setupFiles: ["src/test-utils/vitest-setup.ts"],
    // Neutralize the tool home overrides before any test module loads. They
    // change the paths `getSettablePaths` returns (and therefore the shared-file
    // keys derived at module load), so a developer who exports them — which the
    // Hermes, Kimi, deepagents, DeepSeek Harness, Freehand, oh-my-pi, Kiro CLI and Claude Code users this code targets are the most likely
    // to do — would otherwise see unrelated specs fail on `pnpm cicheck`. Specs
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
      exclude: ["src/**/*.test.ts", "src/**/*.spec.ts", "src/**/*.test-d.ts", "src/cli/index.ts"],
    },
  },
});
