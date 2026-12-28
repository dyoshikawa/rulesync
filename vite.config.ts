import { defineConfig } from "vite-plus";

// One file configures the Vite+ toolchain: the npm package build (`pack`), the
// formatter (`fmt`), the linter (`lint`) and the pre-commit checks (`staged`).
// The unit and E2E tests keep their own `vitest.config.ts` /
// `vitest.e2e.config.ts`. The docs site is built by VitePress with its own
// Vite, not by `vp`.
export default defineConfig({
  // `vp pack` (tsdown): the published `dist/` (see package.json `exports`/`bin`).
  pack: {
    entry: {
      "cli/index": "src/cli/npm.ts",
      "cli/program": "src/cli/program.ts",
      index: "src/index.ts",
    },
    format: ["cjs", "esm"],
    dts: true,
    clean: true,
    fixedExtension: false,
    // Node.js reads the whole source again on every start, even with the
    // compiled code cached, and JSDoc is a quarter of it. The source maps keep it.
    outputOptions: { comments: { jsdoc: false } },
  },

  // `vp fmt` (Oxfmt).
  fmt: {
    printWidth: 100,
    tabWidth: 2,
    useTabs: false,
    semi: true,
    singleQuote: false,
    trailingComma: "all",
    arrowParens: "always",
    experimentalSortImports: {},
    ignorePatterns: [
      "package.json",
      ".gemini/**",
      "node_modules/**",
      "dist/**",
      "dist*/**",
      "opencode.json",
      ".zed/settings.json",
      ".vscode/settings.json",
      ".claude/settings.json",
      ".serena/project.yml",
      ".github/copilot-instructions.md",
      ".github/instructions/**",
      "rulesync.local.jsonc",
    ],
    overrides: [
      {
        files: ["**/*.json", "**/*.jsonc"],
        options: { trailingComma: "none" },
      },
    ],
  },

  // `vp lint` (Oxlint). Type checking stays with `bun check` (`bun run typecheck`):
  // Oxlint's type-aware mode would add rules this repository does not use.
  lint: {
    plugins: ["typescript", "import", "unicorn"],
    // Vite+'s own rule, which reports `vite` / `vitest` imports that should
    // come from `vite-plus`.
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    categories: {
      correctness: "error",
      suspicious: "warn",
      style: "off",
      pedantic: "off",
    },
    rules: {
      complexity: ["error", { max: 20 }],
      eqeqeq: "error",
      "import/no-cycle": "error",
      "no-console": "error",
      "no-new": "off",
      "no-underscore-dangle": "off",
      "typescript/no-explicit-any": "warn",
      "unicorn/prefer-node-protocol": "error",
      "unicorn/no-array-reduce": "off",
      "unicorn/consistent-function-scoping": "off",
      "vite-plus/prefer-vite-plus-imports": "error",
    },
    env: {
      browser: false,
      node: true,
      es2024: true,
    },
    ignorePatterns: ["dist/**", "coverage/**", "*.d.ts", "node_modules/**"],
    overrides: [
      {
        files: ["**/*.test.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "no-console": "error",
        },
      },
      {
        files: ["src/utils/logger.ts"],
        rules: {
          "no-console": "off",
        },
      },
      {
        files: ["src/cli/run.ts"],
        rules: {
          "no-console": "off",
        },
      },
    ],
  },

  // `vp staged`, run by the pre-commit hook (`.vite-hooks/pre-commit`).
  staged: {
    "*": ["bunx --no-install secretlint"],
    "package.json": ["bunx --no-install sort-package-json"],
    "docs/**/*.md": [
      "bun scripts/generate-docs-content.ts",
      "git add src/generated/docs-content.ts",
    ],
    // Regenerate tool configurations when rulesync source files change
    ".rulesync/**/*": [() => "bun run dev generate"],
  },
});
