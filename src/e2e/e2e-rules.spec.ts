import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { makiGlobalConfigDir } from "../constants/maki-paths.js";
import {
  RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_OVERVIEW_FILE_NAME,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { getZedGlobalDir } from "../constants/zed-paths.js";
import { zeroGlobalConfigDir } from "../constants/zero-paths.js";
import { RulesProcessor } from "../features/rules/rules-processor.js";
import { buildLanguageInstruction } from "../types/language.js";
import { fileExists, readFileContent, removeFile, writeFileContent } from "../utils/file.js";
import {
  assertGenerateMatrixCoversTargets,
  execFileAsync,
  rulesyncArgs,
  rulesyncCmd,
  runGenerate,
  runImport,
  useGlobalTestDirectories,
  useTestDirectory,
} from "./e2e-helper.js";

// Tools whose root rule lands in a single memory file.
const rulesRootTargets = [
  { target: "claudecode", outputPath: "CLAUDE.md" },
  { target: "codebuddy", outputPath: "CODEBUDDY.md" },
  { target: "cursor", outputPath: join(".cursor", "rules", "overview.mdc") },
  { target: "trae", outputPath: join(".trae", "rules", "overview.md") },
  { target: "traecn", outputPath: join(".trae", "rules", "overview.md") },
  { target: "aiassistant", outputPath: join(".aiassistant", "rules", "overview.md") },
  { target: "amp", outputPath: "AGENTS.md" },
  { target: "codexcli", outputPath: "AGENTS.md" },
  { target: "commandcode", outputPath: "AGENTS.md" },
  { target: "qoder", outputPath: "AGENTS.md" },
  { target: "qodercn", outputPath: "AGENTS.md" },
  { target: "xum", outputPath: join(".xum", "AGENTS.md") },
  { target: "jcode", outputPath: join(".jcode", "prompt-overlay.md") },
  { target: "grokbuild", outputPath: "AGENTS.md" },
  { target: "gitlabduo", outputPath: join(".gitlab", "duo", "chat-rules.md") },
  { target: "hermesagent", outputPath: ".hermes.md" },
  { target: "copilot", outputPath: join(".github", "copilot-instructions.md") },
  { target: "kimchi", outputPath: "AGENTS.md" },
  { target: "maki", outputPath: "AGENTS.md" },
  { target: "mimocode", outputPath: "AGENTS.md" },
  { target: "omp", outputPath: join(".omp", "AGENTS.md") },
  { target: "gajaecode", outputPath: join(".gjc", "AGENTS.md") },
  { target: "opencode", outputPath: "AGENTS.md" },
  { target: "opencodev1", outputPath: "AGENTS.md" },
  { target: "antigravity-cli", outputPath: "AGENTS.md" },
  { target: "antigravity-ide", outputPath: "AGENTS.md" },
  { target: "goose", outputPath: ".goosehints" },
  { target: "copilotcli", outputPath: join(".github", "copilot-instructions.md") },
  { target: "crush", outputPath: "CRUSH.md" },
  { target: "kilo", outputPath: "AGENTS.md" },
  { target: "kimi-code", outputPath: join(".kimi-code", "AGENTS.md") },
  { target: "agentsmd", outputPath: "AGENTS.md" },
  { target: "factorydroid", outputPath: "AGENTS.md" },
  { target: "deepagents", outputPath: join(".deepagents", "AGENTS.md") },
  { target: "rovodev", outputPath: join(".rovodev", "AGENTS.md") },
  { target: "qwencode", outputPath: "QWEN.md" },
  { target: "junie", outputPath: join(".junie", "AGENTS.md") },
  { target: "warp", outputPath: "AGENTS.md" },
  // The root rule goes to the project-root AGENTS.md Devin CLI/Local reads
  // (issue #2406); .devin/rules/ holds non-root Cascade rules.
  { target: "devin", outputPath: "AGENTS.md" },
  { target: "devin-plugin", outputPath: "AGENTS.md" },
  { target: "kimi-code-plugin", outputPath: "SYSTEM.md" },
  { target: "replit", outputPath: "replit.md" },
  { target: "pi", outputPath: "AGENTS.md" },
  { target: "zed", outputPath: ".rules" },
  { target: "vibe", outputPath: "AGENTS.md" },
  { target: "reasonix", outputPath: "REASONIX.md" },
  { target: "musecode", outputPath: "AGENTS.md" },
  { target: "zcode", outputPath: "AGENTS.md" },
  { target: "zero", outputPath: "ZERO.md" },
  { target: "openclaw", outputPath: "AGENTS.md" },
  { target: "bob", outputPath: "AGENTS.md" },
  { target: "tabnine", outputPath: "TABNINE.md" },
  { target: "cortexcode", outputPath: "AGENTS.md" },
  { target: "theia", outputPath: "AGENTS.md" },
  { target: "codewhale", outputPath: "AGENTS.md" },
  { target: "continue", outputPath: "AGENTS.md" },
  { target: "pool", outputPath: "AGENTS.md" },
  { target: "dsh", outputPath: "AGENTS.md" },
  { target: "deepcode", outputPath: "AGENTS.md" },
  { target: "bb", outputPath: join(".bb", "AGENTS.md") },
] as const;

// Tools that emit every rule as a directory entry.
const rulesNonRootTargets = [
  { target: "cline", outputPath: join(".clinerules", "overview.md") },
  { target: "trae", outputPath: join(".trae", "rules", "overview.md") },
  { target: "traecn", outputPath: join(".trae", "rules", "overview.md") },
  { target: "roo", outputPath: join(".roo", "rules", "overview.md") },
  { target: "zoocode", outputPath: join(".roo", "rules", "overview.md") },
  { target: "kiro", outputPath: join(".kiro", "steering", "overview.md") },
  { target: "kiro-cli", outputPath: join(".kiro", "steering", "overview.md") },
  { target: "kiro-ide", outputPath: join(".kiro", "steering", "overview.md") },
  { target: "antigravity-ide", outputPath: join(".agents", "rules", "overview.md") },
  { target: "antigravity-cli", outputPath: join(".agents", "rules", "overview.md") },
  { target: "antigravity-plugin", outputPath: join("rules", "overview.md") },
  { target: "augmentcode-plugin", outputPath: join("rules", "overview.md") },
  { target: "augmentcode", outputPath: join(".augment", "rules", "overview.md") },
  { target: "bob", outputPath: join(".bob", "rules", "overview.md") },
  { target: "tabnine", outputPath: join(".tabnine", "guidelines", "overview.md") },
  { target: "continue", outputPath: join(".continue", "rules", "overview.md") },
  { target: "devin", outputPath: join(".devin", "rules", "overview.md") },
  { target: "devin-plugin", outputPath: join("rules", "overview.md") },
  { target: "codewhale", outputPath: join(".codewhale", "rules", "overview.md") },
  { target: "takt", outputPath: join(".takt", "facets", "policies", "overview.md") },
  { target: "omp", outputPath: join(".omp", "rules", "overview.md") },
  { target: "gajaecode", outputPath: join(".gjc", "rules", "overview.md") },
  { target: "openhands", outputPath: join(".openhands", "skills", "rules", "overview.md") },
  { target: "aiderdesk", outputPath: join(".aider-desk", "rules", "overview.md") },
] as const;

describe("E2E: rules", () => {
  const { getTestDir } = useTestDirectory();

  it("generate matrix must cover every native rules tool target", () => {
    // antigravity-ide appears in both matrices (root AGENTS.md vs .agents/rules),
    // so the union of the two matrices is the set of natively-tested tools.
    const tested = [
      ...rulesRootTargets.map((e) => e.target),
      ...rulesNonRootTargets.map((e) => e.target),
    ];
    assertGenerateMatrixCoversTargets({ processor: RulesProcessor, testedTargets: tested });
  });

  it.each(rulesRootTargets)("should generate $target rules", async ({ target, outputPath }) => {
    const testDir = getTestDir();

    const ruleContent = `---
root: true
targets: ["*"]
description: "Test rule"
globs: ["**/*"]
---

# Test Rule

This is a test rule for E2E testing.
`;
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      ruleContent,
    );

    await runGenerate({ target, features: "rules" });

    const generatedContent = await readFileContent(join(testDir, outputPath));
    expect(generatedContent).toContain("Test Rule");
  });

  it("should generate grokbuild rules through the deprecated grokcli alias", async () => {
    const testDir = getTestDir();

    // Both the `--targets` flag and the rule's `targets` frontmatter use the
    // deprecated name; each resolves to `grokbuild`.
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["grokcli"]
description: "Test rule"
globs: ["**/*"]
---

# Deprecated Alias Rule
`,
    );

    await runGenerate({ target: "grokcli", features: "rules" });

    const generatedContent = await readFileContent(join(testDir, "AGENTS.md"));
    expect(generatedContent).toContain("Deprecated Alias Rule");
  });

  it.each(rulesNonRootTargets)(
    "should generate $target rules (non-root)",
    async ({ target, outputPath }) => {
      const testDir = getTestDir();

      const ruleContent = `---
targets: ["*"]
description: "Test rule"
globs: ["src/**/*"]
---

# Test Rule

This is a test rule for E2E testing.
`;
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
        ruleContent,
      );

      await runGenerate({ target, features: "rules" });

      const generatedContent = await readFileContent(join(testDir, outputPath));
      expect(generatedContent).toContain("Test Rule");
    },
  );

  // OpenHands reads the root rule from the agentsmd target's AGENTS.md, so the
  // openhands target writes non-root rules only, as path-triggered (`paths:`)
  // or always-loaded legacy skills in a directory of their own.
  it("should write OpenHands non-root rules only and keep hand-written skills", async () => {
    const testDir = getTestDir();
    const rulesDir = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH);
    const outputDir = join(testDir, ".openhands", "skills", "rules");
    await writeFileContent(
      join(rulesDir, RULESYNC_OVERVIEW_FILE_NAME),
      "---\nroot: true\ntargets: ['*']\n---\n\n# Root rule\n",
    );
    await writeFileContent(
      join(rulesDir, "typescript.md"),
      "---\ntargets: ['*']\nglobs: ['src/**/*.ts']\n---\n\nUse strict mode.\n",
    );
    await writeFileContent(
      join(rulesDir, "general.md"),
      "---\ntargets: ['*']\nglobs: ['**/*']\n---\n\nBe concise.\n",
    );
    const rulesReadme = join(outputDir, "README.md");
    await writeFileContent(rulesReadme, "# Generated by rulesync\n");
    const handWrittenSkill = join(testDir, ".openhands", "skills", "mine", "SKILL.md");
    const handWrittenLegacySkill = join(testDir, ".openhands", "skills", "notes.md");
    await writeFileContent(handWrittenSkill, "---\nname: mine\n---\n\nMine.\n");
    await writeFileContent(handWrittenLegacySkill, "Notes.\n");

    for (let run = 0; run < 2; run++) {
      await runGenerate({ target: "openhands", features: "rules", deleteFiles: true });

      expect(await fileExists(join(outputDir, RULESYNC_OVERVIEW_FILE_NAME))).toBe(false);
      expect(await readFileContent(join(outputDir, "typescript.md"))).toBe(
        "---\npaths:\n  - src/**/*.ts\n---\nUse strict mode.\n",
      );
      expect(await readFileContent(join(outputDir, "general.md"))).toBe("Be concise.\n");
      expect(await readFileContent(handWrittenSkill)).toBe("---\nname: mine\n---\n\nMine.\n");
      expect(await readFileContent(handWrittenLegacySkill)).toBe("Notes.\n");
      expect(await readFileContent(rulesReadme)).toBe("# Generated by rulesync\n");
    }

    await removeFile(join(rulesDir, "general.md"));
    await runGenerate({ target: "openhands", features: "rules", deleteFiles: true });
    expect(await fileExists(join(outputDir, "general.md"))).toBe(false);
    expect(await fileExists(join(outputDir, "typescript.md"))).toBe(true);
    expect(await fileExists(handWrittenSkill)).toBe(true);
    expect(await fileExists(handWrittenLegacySkill)).toBe(true);
  });

  it("should import OpenHands path-triggered rules", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, ".openhands", "skills", "rules", "typescript.md"),
      "---\npaths: src/**/*.ts, test/**/*.ts\n---\n\nUse strict mode.\n",
    );

    await writeFileContent(
      join(testDir, ".openhands", "skills", "rules", "README.md"),
      "# About these rules\n",
    );

    await runImport({ target: "openhands", features: "rules" });

    expect(await fileExists(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "README.md"))).toBe(
      false,
    );

    const imported = await readFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "typescript.md"),
    );
    expect(imported).toContain("root: false");
    expect(imported).toContain("- src/**/*.ts");
    expect(imported).toContain("- test/**/*.ts");
    expect(imported).toContain("Use strict mode.");
  });

  // Antigravity scans only the immediate `.md` children of `.agents/rules/`, so
  // a nested rulesync rule is flattened, and the file earlier versions of the
  // CLI target wrote to a subfolder is swept by `--delete`.
  // https://antigravity.google/docs/rules
  it.each(["antigravity-cli", "antigravity-ide"])(
    "should flatten nested %s project rules and sweep the old nested file",
    async (target) => {
      const testDir = getTestDir();
      const rulesDir = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH);
      await writeFileContent(
        join(rulesDir, "frontend", "react.md"),
        "---\ntargets: ['*']\nglobs: ['src/**/*.tsx']\n---\n\n# React Rule\n",
      );
      const legacyNestedPath = join(testDir, ".agents", "rules", "frontend", "react.md");
      await writeFileContent(legacyNestedPath, "---\ntrigger: always_on\n---\n# Old\n");

      await runGenerate({ target, features: "rules", deleteFiles: true });

      const flattened = await readFileContent(
        join(testDir, ".agents", "rules", "frontend-react.md"),
      );
      expect(flattened).toContain("trigger: glob");
      expect(flattened).toContain("React Rule");
      expect(await fileExists(legacyNestedPath)).toBe(false);
    },
  );

  // AiderDesk reads the root rule from the agentsmd target's AGENTS.md and
  // every top-level `.aider-desk/rules/*.md` as plain Markdown.
  it("should write AiderDesk non-root rules only and import them back", async () => {
    const testDir = getTestDir();
    const rulesDir = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH);
    const outputDir = join(testDir, ".aider-desk", "rules");
    await writeFileContent(
      join(rulesDir, RULESYNC_OVERVIEW_FILE_NAME),
      "---\nroot: true\ntargets: ['*']\n---\n\n# Root rule\n",
    );
    await writeFileContent(
      join(rulesDir, "typescript.md"),
      "---\ntargets: ['*']\nglobs: ['src/**/*.ts']\n---\n\nUse strict mode.\n",
    );
    await writeFileContent(join(outputDir, "orphan.md"), "Old.\n");

    await runGenerate({ target: "aiderdesk", features: "rules", deleteFiles: true });

    expect(await fileExists(join(outputDir, RULESYNC_OVERVIEW_FILE_NAME))).toBe(false);
    expect(await fileExists(join(outputDir, "orphan.md"))).toBe(false);
    expect(await readFileContent(join(outputDir, "typescript.md"))).toBe("Use strict mode.\n");

    await removeFile(join(rulesDir, "typescript.md"));
    await removeFile(join(rulesDir, RULESYNC_OVERVIEW_FILE_NAME));
    await runImport({ target: "aiderdesk", features: "rules" });

    const imported = await readFileContent(join(rulesDir, "typescript.md"));
    expect(imported).toContain("root: false");
    expect(imported).toContain("Use strict mode.");
  });

  it.each([
    {
      target: "claudecode",
      outputPaths: ["CLAUDE.md"],
    },
    {
      target: "cursor",
      outputPaths: [
        join(".cursor", "rules", "overview.mdc"),
        join(".cursor", "rules", "additional-project-rule.mdc"),
      ],
    },
  ] as const)(
    "should preserve multiple project root rules for $target",
    async ({ target, outputPaths }) => {
      const testDir = getTestDir();
      const rootRuleContent = `---
root: true
targets: ["*"]
description: "Project root rule"
---

# Project Root Fragment
`;
      const additionalRuleContent = `---
root: true
targets: ["*"]
description: "Additional project root rule"
---

# Additional Project Root Fragment
`;
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
        rootRuleContent,
      );
      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "additional-project-rule.md"),
        additionalRuleContent,
      );

      await runGenerate({ target, features: "rules" });

      const generatedContent = (
        await Promise.all(
          outputPaths.map((outputPath) => readFileContent(join(testDir, outputPath))),
        )
      ).join("\n");
      expect(generatedContent.split("# Project Root Fragment")).toHaveLength(2);
      expect(generatedContent.split("# Additional Project Root Fragment")).toHaveLength(2);
    },
  );

  it("should flatten nested omp rules into the top-level .omp/rules directory", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "frontend", "style.md"),
      `---
targets: ["omp"]
description: "Frontend style"
globs: ["src/**/*.tsx"]
---

# Frontend Style
`,
    );

    // A nested file an earlier Rulesync version wrote is swept by `--delete`.
    await writeFileContent(join(testDir, ".omp", "rules", "frontend", "style.md"), "# Stale\n");

    await runGenerate({ target: "omp", features: "rules", deleteFiles: true });

    // oh-my-pi reads `.omp/rules/` non-recursively.
    const generatedContent = await readFileContent(
      join(testDir, ".omp", "rules", "frontend-style.md"),
    );
    expect(generatedContent).toContain("Frontend Style");
    expect(await fileExists(join(testDir, ".omp", "rules", "frontend", "style.md"))).toBe(false);
  });

  it("should fold pi non-root rules into the root AGENTS.md", async () => {
    const testDir = getTestDir();

    const rootRuleContent = `---
root: true
targets: ["pi"]
description: "Root rule"
globs: ["**/*"]
---

# Pi Root Rule
`;
    const nonRootRuleContent = `---
targets: ["pi"]
description: "Detail rule"
globs: ["src/**/*"]
---

# Pi Detail Rule
`;
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "detail.md"),
      nonRootRuleContent,
    );

    await runGenerate({ target: "pi", features: "rules" });

    // Both bodies land in the single root AGENTS.md; no inert .agents/memories tree.
    const rootContent = await readFileContent(join(testDir, "AGENTS.md"));
    expect(rootContent).toContain("Pi Root Rule");
    expect(rootContent).toContain("Pi Detail Rule");
    expect(await fileExists(join(testDir, ".agents", "memories", "detail.md"))).toBe(false);
  });

  it.each([false, true])(
    "should write and import omp per-model instruction files and never sweep them (global: %s)",
    async (global) => {
      const testDir = getTestDir();
      const env = global ? { HOME_DIR: testDir } : undefined;
      const ompDir = global ? join(testDir, ".omp", "agent") : join(testDir, ".omp");
      const instructionsDir = join(ompDir, "model-instructions");
      const sourceDir = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH);
      const handWritten = "---\nmodels: deepseek/*\n---\nBy hand.\n";
      const invalid = "---\nfoo: 1\n---\nInvalid.\n";
      await writeFileContent(
        join(sourceDir, "qwen.md"),
        '---\ntargets: ["omp"]\nomp:\n  modelInstructions:\n    models: qwen/*\n---\nShort.\n',
      );
      await writeFileContent(join(instructionsDir, "hand.md"), handWritten);
      await writeFileContent(join(instructionsDir, "invalid.md"), invalid);

      await runGenerate({ target: "omp", features: "rules", deleteFiles: true, global, env });
      expect(await readFileContent(join(instructionsDir, "qwen.md"))).toBe(
        "---\nmodels: qwen/*\n---\nShort.\n",
      );
      expect(await fileExists(join(ompDir, "rules", "qwen.md"))).toBe(false);
      // The directory also holds hand-written files, which are never swept.
      expect(await readFileContent(join(instructionsDir, "hand.md"))).toBe(handWritten);
      expect(await readFileContent(join(instructionsDir, "invalid.md"))).toBe(invalid);

      // The invalid file does not keep the others from being imported.
      await runImport({ target: "omp", features: "rules", global, env });
      expect(await readFileContent(join(sourceDir, "hand.md"))).toContain("modelInstructions:");
      expect(await fileExists(join(sourceDir, "invalid.md"))).toBe(false);
    },
  );

  it("should route pi.systemPrompt:append rules to .pi/APPEND_SYSTEM.md and round-trip", async () => {
    const testDir = getTestDir();

    const rootRuleContent = `---
root: true
targets: ["pi"]
description: "Root rule"
globs: ["**/*"]
---

# Pi Root Rule
`;
    const appendOneContent = `---
targets: ["pi"]
description: "House style"
pi:
  systemPrompt: append
---

# Pi Append One
`;
    const appendTwoContent = `---
targets: ["pi"]
description: "Tone"
pi:
  systemPrompt: append
---

# Pi Append Two
`;
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "style.md"),
      appendOneContent,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "tone.md"),
      appendTwoContent,
    );

    await runGenerate({ target: "pi", features: "rules" });

    // Opted-in bodies land in .pi/APPEND_SYSTEM.md (concatenated in source order),
    // not in AGENTS.md.
    const rootContent = await readFileContent(join(testDir, "AGENTS.md"));
    expect(rootContent).toContain("Pi Root Rule");
    expect(rootContent).not.toContain("Pi Append One");

    const appendPath = join(testDir, ".pi", "APPEND_SYSTEM.md");
    const appendContent = await readFileContent(appendPath);
    expect(appendContent).toContain("Pi Append One");
    expect(appendContent).toContain("Pi Append Two");
    expect(appendContent.indexOf("Pi Append One")).toBeLessThan(
      appendContent.indexOf("Pi Append Two"),
    );

    // Import the generated APPEND_SYSTEM.md back and confirm the routing frontmatter
    // is recovered.
    await runImport({ target: "pi", features: "rules" });

    const importedAppend = await readFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "APPEND_SYSTEM.md"),
    );
    expect(importedAppend).toContain("systemPrompt: append");
    expect(importedAppend).toContain("Pi Append One");
    expect(importedAppend).toContain("Pi Append Two");
  });

  it("should emit pi.contextFile:override as AGENTS.override.md without deleting the shared AGENTS.md", async () => {
    const testDir = getTestDir();

    const rootRuleContent = `---
root: true
targets: ["*"]
description: "Root rule"
globs: ["**/*"]
pi:
  contextFile: override
---

# Pi Root Rule
`;
    const nonRootRuleContent = `---
targets: ["pi"]
description: "Detail rule"
---

# Pi Detail Rule
`;
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "detail.md"),
      nonRootRuleContent,
    );

    await runGenerate({ target: "agentsmd,pi", features: "rules", deleteFiles: true });

    // Both pi bodies land in the override file Pi actually reads, and the shared
    // AGENTS.md written by agentsmd survives pi's orphan sweep.
    const overrideContent = await readFileContent(join(testDir, "AGENTS.override.md"));
    expect(overrideContent).toContain("Pi Root Rule");
    expect(overrideContent).toContain("Pi Detail Rule");
    expect(await fileExists(join(testDir, "AGENTS.md"))).toBe(true);

    // Import recovers the routing frontmatter.
    await runImport({ target: "pi", features: "rules" });

    const imported = await readFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
    );
    expect(imported).toContain("contextFile: override");
    expect(imported).toContain("Pi Root Rule");
  });

  it("should warn when a later target overwrites the AGENTS.md a fold target folds non-root rules into", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
---

# Shared Root Rule
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "style.md"),
      `---
targets: ["*"]
---

# Shared Style Rule
`,
    );

    // codexcli folds every non-root rule into AGENTS.md; zoocode writes the root
    // body alone there and files non-root rules under .roo/rules/. Listed last,
    // zoocode wins the shared file (documented last-wins), which silently strips
    // the folded content Codex CLI depends on — so the run says so (#3022).
    // `NODE_ENV=e2e` keeps the CLI from muting its logger under vitest, so the
    // warning is observable on stderr.
    const lossy = await runGenerate({
      target: "codexcli,zoocode",
      features: "rules",
      env: { NODE_ENV: "e2e" },
    });
    expect(lossy.stderr).toContain("Target 'zoocode' overwrites AGENTS.md");
    expect(lossy.stderr).toContain("list 'codexcli' after 'zoocode'");
    const overwritten = await readFileContent(join(testDir, "AGENTS.md"));
    expect(overwritten).toContain("Shared Root Rule");
    expect(overwritten).not.toContain("Shared Style Rule");
    expect(await readFileContent(join(testDir, ".roo", "rules", "style.md"))).toContain(
      "Shared Style Rule",
    );

    // The suggested order keeps the fold and needs no warning: zoocode still
    // has its own copy under .roo/rules/, so nothing is lost either way.
    const kept = await runGenerate({
      target: "zoocode,codexcli",
      features: "rules",
      env: { NODE_ENV: "e2e" },
    });
    expect(kept.stderr).not.toContain("overwrites AGENTS.md");
    const folded = await readFileContent(join(testDir, "AGENTS.md"));
    expect(folded).toContain("Shared Root Rule");
    expect(folded).toContain("Shared Style Rule");

    // A fold target after zoocode wins the file back with every non-root body
    // in it, so the verdict has to wait until every target has been seen.
    const reclaimed = await runGenerate({
      target: "codexcli,zoocode,pi",
      features: "rules",
      env: { NODE_ENV: "e2e" },
    });
    expect(reclaimed.stderr).not.toContain("overwrites AGENTS.md");
    expect(await readFileContent(join(testDir, "AGENTS.md"))).toContain("Shared Style Rule");
  });

  it("should warn when a later target overwrites the localRoot body a fold target appended to AGENTS.md", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
---

# Shared Root Rule
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "local.md"),
      `---
localRoot: true
targets: ["*"]
---

# Personal Local Rule
`,
    );

    // pi (a fold target) appends the localRoot body to AGENTS.md; rovodev writes
    // it to AGENTS.local.md and the root body alone to AGENTS.md. Listed last,
    // rovodev wins AGENTS.md and pi loses the local body, which the fold
    // warning names even though pi folded no non-root rule (#4031).
    const lossy = await runGenerate({
      target: "pi,rovodev",
      features: "rules",
      env: { NODE_ENV: "e2e" },
    });
    expect(lossy.stderr).toContain("Target 'rovodev' overwrites AGENTS.md");
    expect(lossy.stderr).toContain("(and any appended localRoot body)");
    expect(await readFileContent(join(testDir, "AGENTS.md"))).not.toContain("Personal Local Rule");

    const kept = await runGenerate({
      target: "rovodev,pi",
      features: "rules",
      env: { NODE_ENV: "e2e" },
    });
    expect(kept.stderr).not.toContain("overwrites AGENTS.md");
    expect(await readFileContent(join(testDir, "AGENTS.md"))).toContain("Personal Local Rule");

    // agentsmd appends the same localRoot body, so nothing is lost and the
    // run stays quiet although its AGENTS.md differs from pi's in other ways.
    const appended = await runGenerate({
      target: "pi,agentsmd",
      features: "rules",
      env: { NODE_ENV: "e2e" },
    });
    expect(appended.stderr).not.toContain("overwrites AGENTS.md");
    expect(await readFileContent(join(testDir, "AGENTS.md"))).toContain("Personal Local Rule");
  });

  it("should route factorydroid.channel:design rules to DESIGN.md and round-trip", async () => {
    const testDir = getTestDir();

    const rootRuleContent = `---
root: true
targets: ["factorydroid"]
description: "Root rule"
globs: ["**/*"]
---

# Factory Droid Root Rule
`;
    const designOneContent = `---
targets: ["factorydroid"]
description: "Color palette"
factorydroid:
  channel: design
---

# Factory Droid Design One
`;
    const designTwoContent = `---
targets: ["factorydroid"]
description: "Spacing scale"
factorydroid:
  channel: design
---

# Factory Droid Design Two
`;
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "colors.md"),
      designOneContent,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "spacing.md"),
      designTwoContent,
    );

    await runGenerate({ target: "factorydroid", features: "rules" });

    // Opted-in bodies land in DESIGN.md (concatenated in source order), not in
    // AGENTS.md, and are not listed in AGENTS.md's TOON reference section since
    // Factory Droid already auto-loads DESIGN.md itself.
    const rootContent = await readFileContent(join(testDir, "AGENTS.md"));
    expect(rootContent).toContain("Factory Droid Root Rule");
    expect(rootContent).not.toContain("Factory Droid Design One");
    expect(rootContent).not.toContain("DESIGN.md");

    const designPath = join(testDir, "DESIGN.md");
    const designContent = await readFileContent(designPath);
    expect(designContent).toContain("Factory Droid Design One");
    expect(designContent).toContain("Factory Droid Design Two");
    expect(designContent.indexOf("Factory Droid Design One")).toBeLessThan(
      designContent.indexOf("Factory Droid Design Two"),
    );

    // Import the generated DESIGN.md back and confirm the routing frontmatter
    // is recovered.
    await runImport({ target: "factorydroid", features: "rules" });

    const importedDesign = await readFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "DESIGN.md"),
    );
    expect(importedDesign).toContain("channel: design");
    expect(importedDesign).toContain("Factory Droid Design One");
    expect(importedDesign).toContain("Factory Droid Design Two");
  });

  it("should route factorydroid.channel:threat-model rules to .factory/threat-model.md and round-trip", async () => {
    const testDir = getTestDir();

    const rootRuleContent = `---
root: true
targets: ["factorydroid"]
description: "Root rule"
globs: ["**/*"]
---

# Factory Droid Root Rule
`;
    const threatModelOneContent = `---
targets: ["factorydroid"]
description: "Trust boundaries"
factorydroid:
  channel: threat-model
---

# Factory Droid Threat Model One
`;
    const threatModelTwoContent = `---
targets: ["factorydroid"]
description: "Sensitive data flows"
factorydroid:
  channel: threat-model
---

# Factory Droid Threat Model Two
`;
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "boundaries.md"),
      threatModelOneContent,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "data-flows.md"),
      threatModelTwoContent,
    );

    await runGenerate({ target: "factorydroid", features: "rules" });

    // Opted-in bodies land in .factory/threat-model.md (concatenated in source
    // order), not in AGENTS.md or .factory/rules/, and are not listed in
    // AGENTS.md's TOON reference section since Factory's Security Review reads
    // the threat model itself.
    const rootContent = await readFileContent(join(testDir, "AGENTS.md"));
    expect(rootContent).toContain("Factory Droid Root Rule");
    expect(rootContent).not.toContain("Factory Droid Threat Model One");
    expect(rootContent).not.toContain("threat-model.md");

    const threatModelContent = await readFileContent(join(testDir, ".factory", "threat-model.md"));
    expect(threatModelContent).toContain("Factory Droid Threat Model One");
    expect(threatModelContent).toContain("Factory Droid Threat Model Two");
    expect(threatModelContent.indexOf("Factory Droid Threat Model One")).toBeLessThan(
      threatModelContent.indexOf("Factory Droid Threat Model Two"),
    );

    await runImport({ target: "factorydroid", features: "rules" });

    const importedThreatModel = await readFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "threat-model.md"),
    );
    expect(importedThreatModel).toContain("channel: threat-model");
    expect(importedThreatModel).toContain("Factory Droid Threat Model One");
    expect(importedThreatModel).toContain("Factory Droid Threat Model Two");
  });

  it("should write factorydroid.channel:output-style rules to .factory/output-styles/ and round-trip", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["factorydroid"]
description: "Root rule"
globs: ["**/*"]
---

# Factory Droid Root Rule
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "review-notes.md"),
      `---
targets: ["factorydroid"]
description: "Put findings before the summary"
factorydroid:
  channel: output-style
  name: "Review Notes"
---

Start with actionable findings, ordered by severity.
`,
    );

    await runGenerate({ target: "factorydroid", features: "rules" });

    // One file per style, carrying the picker name and description, and not
    // listed in AGENTS.md's TOON reference section since Droid loads styles
    // itself.
    const rootContent = await readFileContent(join(testDir, "AGENTS.md"));
    expect(rootContent).not.toContain("review-notes.md");
    expect(rootContent).not.toContain("Start with actionable findings");

    const styleContent = await readFileContent(
      join(testDir, ".factory", "output-styles", "review-notes.md"),
    );
    expect(styleContent).toContain("name: Review Notes");
    expect(styleContent).toContain("description: Put findings before the summary");
    expect(styleContent).toContain("Start with actionable findings, ordered by severity.");

    await runImport({ target: "factorydroid", features: "rules" });

    const importedStyle = await readFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "review-notes.md"),
    );
    expect(importedStyle).toContain("channel: output-style");
    expect(importedStyle).toContain("name: Review Notes");
    expect(importedStyle).toContain("Start with actionable findings, ordered by severity.");
  });

  it("should write qwencode.channel:output-style rules to .qwen/output-styles/ and round-trip", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["qwencode"]
description: "Root rule"
globs: ["**/*"]
---

# Qwen Code Root Rule
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "reviewer.md"),
      `---
targets: ["qwencode"]
description: "Put findings before the summary"
qwencode:
  channel: output-style
  name: "Reviewer"
  keep-coding-instructions: true
---

Start with actionable findings, ordered by severity.
`,
    );

    await runGenerate({ target: "qwencode", features: "rules" });

    // The style gets its own file, not a `.qwen/rules/` context rule.
    expect(await fileExists(join(testDir, ".qwen", "rules", "reviewer.md"))).toBe(false);
    const styleContent = await readFileContent(
      join(testDir, ".qwen", "output-styles", "reviewer.md"),
    );
    expect(styleContent).toContain("name: Reviewer");
    expect(styleContent).toContain("description: Put findings before the summary");
    expect(styleContent).toContain("keep-coding-instructions: true");
    expect(styleContent).toContain("Start with actionable findings, ordered by severity.");

    await runImport({ target: "qwencode", features: "rules" });

    const importedStyle = await readFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "reviewer.md"),
    );
    expect(importedStyle).toContain("channel: output-style");
    expect(importedStyle).toContain("name: Reviewer");
    expect(importedStyle).toContain("keep-coding-instructions: true");
    expect(importedStyle).toContain("Start with actionable findings, ordered by severity.");
  });

  it("should write claudecode.channel rules to .claude/loop.md and .claude/output-styles/ and round-trip", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["claudecode"]
description: "Root rule"
globs: ["**/*"]
---

# Claude Code Root Rule
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "loop-ci.md"),
      `---
targets: ["claudecode"]
claudecode:
  channel: loop
---

Check the CI status first.
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "loop-issues.md"),
      `---
targets: ["claudecode"]
claudecode:
  channel: loop
---

Then triage new issues.
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "reviewer.md"),
      `---
targets: ["claudecode"]
description: "Put findings before the summary"
claudecode:
  channel: output-style
  name: "Reviewer"
  keep-coding-instructions: true
---

Start with actionable findings, ordered by severity.
`,
    );

    await runGenerate({ target: "claudecode", features: "rules" });

    // Neither surface is a `.claude/rules/` memory rule.
    expect(await fileExists(join(testDir, ".claude", "rules", "reviewer.md"))).toBe(false);
    expect(await fileExists(join(testDir, ".claude", "rules", "loop-ci.md"))).toBe(false);

    // The loop rules concatenate into the one plain-Markdown loop.md.
    const loopContent = await readFileContent(join(testDir, ".claude", "loop.md"));
    expect(loopContent.trim()).toBe("Check the CI status first.\n\nThen triage new issues.");

    const styleContent = await readFileContent(
      join(testDir, ".claude", "output-styles", "reviewer.md"),
    );
    expect(styleContent).toContain("name: Reviewer");
    expect(styleContent).toContain("description: Put findings before the summary");
    expect(styleContent).toContain("keep-coding-instructions: true");
    expect(styleContent).toContain("Start with actionable findings, ordered by severity.");

    // `--delete` leaves both alone: they share paths with hand-written files.
    await runGenerate({ target: "claudecode", features: "rules", deleteFiles: true });
    expect(await fileExists(join(testDir, ".claude", "loop.md"))).toBe(true);
    expect(await fileExists(join(testDir, ".claude", "output-styles", "reviewer.md"))).toBe(true);

    await runImport({ target: "claudecode", features: "rules" });

    // loop.md was written from loop-ci.md and loop-issues.md, so importing it
    // as loop.md would duplicate them: it is skipped, and generating again
    // writes the same loop.md.
    expect(await fileExists(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "loop.md"))).toBe(
      false,
    );
    await runGenerate({ target: "claudecode", features: "rules" });
    const regeneratedLoop = await readFileContent(join(testDir, ".claude", "loop.md"));
    expect(regeneratedLoop.trim()).toBe("Check the CI status first.\n\nThen triage new issues.");

    // Without those source rules, loop.md imports as a loop rule of its own
    // and generates back unchanged.
    await removeFile(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "loop-ci.md"));
    await removeFile(join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "loop-issues.md"));
    await runImport({ target: "claudecode", features: "rules" });
    const importedLoop = await readFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "loop.md"),
    );
    expect(importedLoop).toContain("channel: loop");
    expect(importedLoop).toContain("Check the CI status first.");
    expect(importedLoop).toContain("Then triage new issues.");
    await runGenerate({ target: "claudecode", features: "rules" });
    const roundTrippedLoop = await readFileContent(join(testDir, ".claude", "loop.md"));
    expect(roundTrippedLoop.trim()).toBe("Check the CI status first.\n\nThen triage new issues.");

    const importedStyle = await readFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "reviewer.md"),
    );
    expect(importedStyle).toContain("channel: output-style");
    expect(importedStyle).toContain("name: Reviewer");
    expect(importedStyle).toContain("keep-coding-instructions: true");
    expect(importedStyle).toContain("Start with actionable findings, ordered by severity.");
  });

  it("should concatenate claudecode loop rules whose body starts with a horizontal rule", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["claudecode"]
---

# Root
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "loop-a.md"),
      `---
targets: ["claudecode"]
claudecode:
  channel: loop
---
First step.
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "loop-b.md"),
      `---
targets: ["claudecode"]
claudecode:
  channel: loop
---
---

Second step.
`,
    );

    await runGenerate({ target: "claudecode", features: "rules" });

    const loopContent = await readFileContent(join(testDir, ".claude", "loop.md"));
    expect(loopContent.trim()).toBe("First step.\n\n---\n\nSecond step.");
  });

  // Amp also reads Claude Code's `.claude/rules/` at the workspace root, so a
  // non-root rule claudecode writes there is not referenced from AGENTS.md.
  // https://ampcode.com/docs/customize/agents-md
  it("should leave amp's copy of a non-root rule to claudecode's .claude/rules/", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ targets: ["amp", "claudecode"], features: ["rules"] }, null, 2),
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
---

# Project Overview
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "ts.md"),
      `---
targets: ["*"]
globs: ["**/*.ts"]
---

# TypeScript Instructions
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "amp-only.md"),
      `---
targets: ["amp"]
---

# Amp Instructions
`,
    );
    // Where amp wrote the shared rule before: swept as an orphan.
    await writeFileContent(
      join(testDir, ".agents", "memories", "ts.md"),
      "# TypeScript Instructions (stale)\n",
    );

    await runGenerate({ target: "amp,claudecode", features: "rules", deleteFiles: true });

    expect(await readFileContent(join(testDir, ".claude", "rules", "ts.md"))).toContain(
      "TypeScript Instructions",
    );
    expect(await fileExists(join(testDir, ".agents", "memories", "ts.md"))).toBe(false);
    expect(await fileExists(join(testDir, ".agents", "memories", "amp-only.md"))).toBe(true);
    const agentsMd = await readFileContent(join(testDir, "AGENTS.md"));
    expect(agentsMd).toContain("@.agents/memories/amp-only.md");
    expect(agentsMd).not.toContain("ts.md");

    await runGenerate({ target: "amp,claudecode", features: "rules", check: true });

    // A run narrowed to amp goes by claudecode's files on disk.
    await runGenerate({ target: "amp", features: "rules", check: true });
    await removeFile(join(testDir, ".claude", "rules", "ts.md"));
    await expect(
      runGenerate({ target: "amp", features: "rules", check: true }),
    ).rejects.toMatchObject({ code: 1 });
    await runGenerate({ target: "amp", features: "rules" });
    expect(await fileExists(join(testDir, ".agents", "memories", "ts.md"))).toBe(true);
  });

  // agentsmd writes the same AGENTS.md and .agents/memories/ files as amp, so
  // amp keeps its own copies and references: dropping them would leave
  // agentsmd's files unreferenced, or sweep them as amp's orphans.
  it("should keep amp's copies when agentsmd also generates rules", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ targets: ["agentsmd", "amp", "claudecode"], features: ["rules"] }, null, 2),
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
---

# Project Overview
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "ts.md"),
      `---
targets: ["*"]
globs: ["**/*.ts"]
---

# TypeScript Instructions
`,
    );

    await runGenerate({
      target: "agentsmd,amp,claudecode",
      features: "rules",
      deleteFiles: true,
    });

    expect(await fileExists(join(testDir, ".claude", "rules", "ts.md"))).toBe(true);
    expect(await fileExists(join(testDir, ".agents", "memories", "ts.md"))).toBe(true);
    expect(await readFileContent(join(testDir, "AGENTS.md"))).toContain("@.agents/memories/ts.md");

    await runGenerate({ target: "amp", features: "rules", deleteFiles: true });
    expect(await fileExists(join(testDir, ".agents", "memories", "ts.md"))).toBe(true);
    await runGenerate({ target: "amp", features: "rules", check: true });

    // Both write the file with amp's gate, in any order and on their own.
    for (const target of ["amp,agentsmd,claudecode", "agentsmd"]) {
      await runGenerate({ target, features: "rules" });
      expect(await readFileContent(join(testDir, ".agents", "memories", "ts.md"))).toContain(
        "globs:",
      );
    }
    // So a full run settles, though the runs above wrote AGENTS.md their way.
    await runGenerate({ target: "agentsmd,amp,claudecode", features: "rules" });
    await runGenerate({ target: "agentsmd,amp,claudecode", features: "rules", check: true });
  });

  it("should nest a rule under the directory derived from its globs when deriveSubprojectPathFromGlobs is on", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify(
        { targets: ["agentsmd"], features: ["rules"], deriveSubprojectPathFromGlobs: true },
        null,
        2,
      ),
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
description: "Root rule"
globs: ["**/*"]
---

# Project Overview
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "api.md"),
      `---
targets: ["*"]
description: "API rule"
globs: ["packages/api/**/*"]
---

# API Instructions
`,
    );
    // Where the same rule landed before the option was turned on: a managed
    // file the run no longer produces, so `--delete` sweeps it.
    await writeFileContent(
      join(testDir, ".agents", "memories", "api.md"),
      "# API Instructions (stale)\n",
    );

    await runGenerate({ target: "agentsmd", features: "rules", deleteFiles: true });

    expect(await readFileContent(join(testDir, "packages", "api", "AGENTS.md"))).toContain(
      "API Instructions",
    );
    expect(await fileExists(join(testDir, ".agents", "memories", "api.md"))).toBe(false);
    // The nested file is listed from the root file like an explicit one.
    expect(await readFileContent(join(testDir, "AGENTS.md"))).toContain("packages/api/AGENTS.md");
  });

  // Codex CLI loads one `AGENTS.md` per directory from the project root down
  // to the cwd, and stops once their combined size reaches
  // `project_doc_max_bytes` (32 KiB by default).
  // https://learn.chatgpt.com/docs/agent-configuration/agents-md
  it("should nest a glob-scoped codexcli rule and warn when the root AGENTS.md exceeds 32 KiB", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify(
        { targets: ["codexcli"], features: ["rules"], deriveSubprojectPathFromGlobs: true },
        null,
        2,
      ),
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
description: "Root rule"
globs: ["**/*"]
---

# Project Overview
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "svc1.md"),
      `---
targets: ["*"]
description: "svc1 rule"
globs: ["services/svc1/**"]
---

# Rule for svc1
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "big.md"),
      `---
targets: ["*"]
description: "Large always-on rule"
globs: ["**/*.ts"]
---

# Large Rule

${"x".repeat(33 * 1024)}
`,
    );

    // `NODE_ENV=e2e` keeps the CLI from muting its logger under vitest, so the
    // warning is observable on stderr.
    const { stderr } = await runGenerate({
      target: "codexcli",
      features: "rules",
      env: { NODE_ENV: "e2e" },
    });

    expect(await readFileContent(join(testDir, "services", "svc1", "AGENTS.md"))).toContain(
      "Rule for svc1",
    );
    const root = await readFileContent(join(testDir, "AGENTS.md"));
    expect(root).toContain("Project Overview");
    expect(root).toContain("Large Rule");
    expect(root).not.toContain("Rule for svc1");
    expect(stderr).toContain("project_doc_max_bytes");

    // Raising the budget in `.codex/config.toml` suppresses the warning, and
    // rulesync only reads that file, never rewrites it.
    const configPath = join(testDir, ".codex", "config.toml");
    const raisedConfig = "project_doc_max_bytes = 131072\n";
    await writeFileContent(configPath, raisedConfig);
    const raised = await runGenerate({
      target: "codexcli",
      features: "rules",
      env: { NODE_ENV: "e2e" },
    });
    expect(raised.stderr).not.toContain("project_doc_max_bytes");
    expect(await readFileContent(configPath)).toBe(raisedConfig);

    // `project_doc_max_bytes = 0` disables project docs in Codex, so the
    // warning says the generated files will not be loaded.
    const disabledConfig = "project_doc_max_bytes = 0\n";
    await writeFileContent(configPath, disabledConfig);
    const disabled = await runGenerate({
      target: "codexcli",
      features: "rules",
      env: { NODE_ENV: "e2e" },
    });
    expect(disabled.stderr).toContain("is set to 0");
    expect(disabled.stderr).toContain("will not be loaded");
    expect(await readFileContent(configPath)).toBe(disabledConfig);
  });

  it("should fold junie non-root rules into the root .junie/AGENTS.md", async () => {
    const testDir = getTestDir();

    const rootRuleContent = `---
root: true
targets: ["junie"]
description: "Root rule"
globs: ["**/*"]
---

# Junie Root Rule
`;
    const nonRootRuleContent = `---
targets: ["junie"]
description: "Detail rule"
globs: ["src/**/*"]
---

# Junie Detail Rule
`;
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "detail.md"),
      nonRootRuleContent,
    );

    await runGenerate({ target: "junie", features: "rules" });

    // Both bodies land in the single root .junie/AGENTS.md; no undocumented
    // .junie/memories tree is generated.
    const rootContent = await readFileContent(join(testDir, ".junie", "AGENTS.md"));
    expect(rootContent).toContain("Junie Root Rule");
    expect(rootContent).toContain("Junie Detail Rule");
    expect(await fileExists(join(testDir, ".junie", "memories", "detail.md"))).toBe(false);
  });

  it("should fold goose non-root rules into the root .goosehints", async () => {
    const testDir = getTestDir();

    const rootRuleContent = `---
root: true
targets: ["goose"]
description: "Root rule"
globs: ["**/*"]
---

# Goose Root Rule
`;
    const nonRootRuleContent = `---
targets: ["goose"]
description: "Detail rule"
globs: ["src/**/*"]
---

# Goose Detail Rule
`;
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "detail.md"),
      nonRootRuleContent,
    );

    await runGenerate({ target: "goose", features: "rules" });

    // Both bodies land in the single root .goosehints; the inert
    // .goose/memories tree (which Goose never loads as context) is not emitted.
    const rootContent = await readFileContent(join(testDir, ".goosehints"));
    expect(rootContent).toContain("Goose Root Rule");
    expect(rootContent).toContain("Goose Detail Rule");
    expect(await fileExists(join(testDir, ".goose", "memories", "detail.md"))).toBe(false);
  });

  it("should generate qwencode non-root rules into .qwen/rules with paths frontmatter", async () => {
    const testDir = getTestDir();

    // Root rule -> QWEN.md, non-root rule with globs -> .qwen/rules/*.md with `paths`.
    const rootRuleContent = `---
root: true
targets: ["*"]
description: "Root rule"
globs: ["**/*"]
---

# Root Rule
`;
    const nonRootRuleContent = `---
targets: ["*"]
description: "Coding guidelines"
globs: ["src/**/*.ts"]
---

# Non-Root Rule
`;
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "coding-guidelines.md"),
      nonRootRuleContent,
    );

    await runGenerate({ target: "qwencode", features: "rules" });

    // Root memory file is unchanged.
    const rootContent = await readFileContent(join(testDir, "QWEN.md"));
    expect(rootContent).toContain("Root Rule");
    // Qwen Code auto-discovers `.qwen/rules/`, so the root file must not carry a
    // reference block pointing at the non-root rule files.
    expect(rootContent).not.toContain(".qwen/rules/");

    // Non-root rule lands in .qwen/rules/ with `paths` and `description`.
    const nonRootContent = await readFileContent(
      join(testDir, ".qwen", "rules", "coding-guidelines.md"),
    );
    expect(nonRootContent).toContain("Non-Root Rule");
    expect(nonRootContent).toContain("paths:");
    expect(nonRootContent).toContain("src/**/*.ts");
    expect(nonRootContent).toContain("description: Coding guidelines");
  });

  it("should generate qoder non-root rules into .qoder/rules with trigger frontmatter", async () => {
    const testDir = getTestDir();

    // Root rule -> AGENTS.md (plain), non-root rule with globs -> .qoder/rules/*.md
    // with `trigger: glob` + `glob`.
    const rootRuleContent = `---
root: true
targets: ["*"]
description: "Root rule"
globs: ["**/*"]
---

# Root Rule
`;
    const nonRootRuleContent = `---
targets: ["*"]
description: "Coding guidelines"
globs: ["src/**/*.ts"]
---

# Non-Root Rule
`;
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "coding-guidelines.md"),
      nonRootRuleContent,
    );

    await runGenerate({ target: "qoder", features: "rules" });

    const rootContent = await readFileContent(join(testDir, "AGENTS.md"));
    expect(rootContent).toContain("Root Rule");
    expect(rootContent).not.toContain("---");

    const nonRootContent = await readFileContent(
      join(testDir, ".qoder", "rules", "coding-guidelines.md"),
    );
    expect(nonRootContent).toContain("Non-Root Rule");
    expect(nonRootContent).toContain("trigger: glob");
    expect(nonRootContent).toContain("glob:");
    expect(nonRootContent).toContain("src/**/*.ts");
    expect(nonRootContent).toContain("description: Coding guidelines");
  });

  it("should generate cline non-root rules into .clinerules with paths frontmatter", async () => {
    const testDir = getTestDir();

    // Root rule -> AGENTS.md (plain); non-root rule with globs -> .clinerules/*.md
    // with `paths`; universal-glob rule -> `alwaysApply`.
    const rootRuleContent = `---
root: true
targets: ["*"]
description: "Root rule"
globs: ["**/*"]
---

# Root Rule
`;
    const nonRootRuleContent = `---
targets: ["*"]
description: "Coding guidelines"
globs: ["src/**/*.ts"]
---

# Non-Root Rule
`;
    const alwaysRuleContent = `---
targets: ["*"]
description: "Always conventions"
globs: ["**/*"]
---

# Always Rule
`;
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "coding-guidelines.md"),
      nonRootRuleContent,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "always.md"),
      alwaysRuleContent,
    );

    await runGenerate({ target: "cline", features: "rules" });

    // Root rule lands in the plain AGENTS.md memory file.
    const rootContent = await readFileContent(join(testDir, "AGENTS.md"));
    expect(rootContent).toContain("Root Rule");

    // Non-root rule with specific globs lands in .clinerules/ with `paths`.
    const nonRootContent = await readFileContent(
      join(testDir, ".clinerules", "coding-guidelines.md"),
    );
    expect(nonRootContent).toContain("Non-Root Rule");
    expect(nonRootContent).toContain("paths:");
    expect(nonRootContent).toContain("src/**/*.ts");
    expect(nonRootContent).toContain("description: Coding guidelines");

    // Universal-glob rule maps to alwaysApply instead of paths.
    const alwaysContent = await readFileContent(join(testDir, ".clinerules", "always.md"));
    expect(alwaysContent).toContain("alwaysApply: true");
    expect(alwaysContent).not.toContain("paths:");
  });

  it("should skip CLAUDE.md and CLAUDE.local.md for claudecode when includeRoot is false", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
---

# Project Overview
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "local.md"),
      `---
localRoot: true
---

# Personal Notes
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "typescript.md"),
      `---
targets: ["*"]
globs: ["**/*.ts"]
---

# TypeScript Rules
`,
    );
    // Root files generated before the option was turned on: `--delete` sweeps
    // them because the run no longer produces them.
    await writeFileContent(join(testDir, "CLAUDE.md"), "# Project Overview (stale)\n");
    await writeFileContent(join(testDir, "CLAUDE.local.md"), "# Personal Notes (stale)\n");
    // Per-feature options live in the object form of `targets`, which the
    // `--targets` CLI flag would replace, so the config file drives this run.
    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          targets: {
            agentsmd: ["rules"],
            claudecode: { rules: { includeRoot: false } },
          },
          delete: true,
        },
        null,
        2,
      ),
    );

    await execFileAsync(rulesyncCmd, [...rulesyncArgs, "generate"]);

    expect(await fileExists(join(testDir, "CLAUDE.md"))).toBe(false);
    expect(await fileExists(join(testDir, "CLAUDE.local.md"))).toBe(false);
    expect(await readFileContent(join(testDir, ".claude", "rules", "typescript.md"))).toContain(
      "# TypeScript Rules",
    );
    expect(await readFileContent(join(testDir, "AGENTS.md"))).toContain("# Project Overview");
  });

  it("should generate only the rules named by include for that target", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
---

# Project Overview
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "git-safety.md"),
      `---
targets: ["*"]
---

# Git Safety
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "ui.md"),
      `---
targets: ["*"]
---

# UI Rules
`,
    );
    // A fetched rule, as `rulesync install` writes it.
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, ".curated", "voice.md"),
      `---
targets: ["*"]
---

# Voice Input
`,
    );
    // Per-feature options live in the object form of `targets`, which the
    // `--targets` CLI flag would replace, so the config file drives this run.
    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          targets: {
            claudecode: ["rules"],
            cursor: { rules: { include: ["git-safety", "voice"] } },
          },
        },
        null,
        2,
      ),
    );

    await execFileAsync(rulesyncCmd, [...rulesyncArgs, "generate"]);

    expect(await readFileContent(join(testDir, ".cursor", "rules", "git-safety.mdc"))).toContain(
      "# Git Safety",
    );
    expect(await readFileContent(join(testDir, ".cursor", "rules", "voice.mdc"))).toContain(
      "# Voice Input",
    );
    expect(await fileExists(join(testDir, ".cursor", "rules", "ui.mdc"))).toBe(false);
    expect(await fileExists(join(testDir, ".cursor", "rules", "overview.mdc"))).toBe(false);
    // The target without the option still gets every rule.
    expect(await readFileContent(join(testDir, ".claude", "rules", "ui.md"))).toContain(
      "# UI Rules",
    );
    expect(await readFileContent(join(testDir, ".claude", "rules", "voice.md"))).toContain(
      "# Voice Input",
    );

    // `--targets` replaces the object form of `targets`, but the selection
    // still comes from the config file.
    await execFileAsync(rulesyncCmd, [
      ...rulesyncArgs,
      "generate",
      "--targets",
      "cursor",
      "--features",
      "rules",
    ]);
    expect(await fileExists(join(testDir, ".cursor", "rules", "ui.mdc"))).toBe(false);
    expect(await fileExists(join(testDir, ".cursor", "rules", "git-safety.mdc"))).toBe(true);
  });

  it("should warn when an include selection changes the contents of a shared AGENTS.md", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
---

# Project Overview
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "git-safety.md"),
      `---
targets: ["*"]
---

# Git Safety
`,
    );
    const writeConfig = async (targets: Record<string, unknown>) =>
      writeFileContent(
        join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({ targets }, null, 2),
      );
    const generate = async () =>
      execFileAsync(rulesyncCmd, [...rulesyncArgs, "generate"], {
        env: { ...process.env, NODE_ENV: "e2e" },
      });

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "extra.md"),
      `---
targets: ["*"]
---

# Extra
`,
    );
    const SELECTION_WARNING = "rules option narrows the rule selection";

    // codexcli narrows its own rules to the root rule, so AGENTS.md lacks
    // git-safety because of `include`; opencode, listed last, also lists it.
    await writeConfig({
      codexcli: { rules: { include: ["overview"] } },
      opencode: ["rules"],
    });
    const narrowedFold = await generate();
    expect(narrowedFold.stderr).toContain(
      "Targets 'codexcli', 'opencode' write AGENTS.md with different contents",
    );
    expect(narrowedFold.stderr).toContain("'opencode' wins as the last target in config order");
    expect(narrowedFold.stderr.split(SELECTION_WARNING)).toHaveLength(2);
    // Reordering would not help here, so the fold warning stays out.
    expect(narrowedFold.stderr).not.toContain("overwrites AGENTS.md");

    // codexcli keeps every rule and folds git-safety in; kilo, listed last and
    // narrowed, writes the root body alone over it. The loss comes from the
    // order, so only the fold warning (with its reorder advice) is printed.
    await writeConfig({
      codexcli: ["rules"],
      kilo: { rules: { include: ["overview"] } },
    });
    const overwrittenFold = await generate();
    expect(overwrittenFold.stderr).toContain("Target 'kilo' overwrites AGENTS.md");
    expect(overwrittenFold.stderr).toContain("list 'codexcli' after 'kilo'");
    expect(overwrittenFold.stderr).not.toContain(SELECTION_WARNING);
    expect(await readFileContent(join(testDir, "AGENTS.md"))).not.toContain("# Git Safety");

    // codexcli narrows its rules but still folds git-safety in, and kilo
    // overwrites it with the root body alone: the folded rule is lost because
    // of the order, with or without `include` on kilo, so the fold warning is
    // printed even when both targets use the same list.
    for (const kilo of [{ rules: { include: ["overview", "git-safety"] } }, ["rules"]]) {
      await writeConfig({
        codexcli: { rules: { include: ["overview", "git-safety"] } },
        kilo,
      });
      const narrowedButFolding = await generate();
      expect(narrowedButFolding.stderr).toContain("Target 'kilo' overwrites AGENTS.md");
      expect(narrowedButFolding.stderr).toContain("list 'codexcli' after 'kilo'");
      expect(narrowedButFolding.stderr).not.toContain(SELECTION_WARNING);
    }

    // The same list on both targets is not reported.
    await writeConfig({
      codexcli: { rules: { include: ["overview"] } },
      opencode: { rules: { include: ["overview"] } },
    });
    const same = await generate();
    expect(same.stderr).not.toContain(SELECTION_WARNING);
    expect(same.stderr).not.toContain("overwrites AGENTS.md");
  });

  it("should not warn when auto-discovery targets sharing a root file differ only in non-root rules", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
---

# Project Overview
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "git-safety.md"),
      `---
targets: ["*"]
---

# Git Safety
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify(
        { targets: { kilo: { rules: { include: ["overview"] } }, "antigravity-cli": ["rules"] } },
        null,
        2,
      ),
    );

    const { stderr } = await execFileAsync(rulesyncCmd, [...rulesyncArgs, "generate"], {
      env: { ...process.env, NODE_ENV: "e2e" },
    });
    expect(stderr).not.toContain("rules option narrows the rule selection");
  });

  it("should fail generate when include names an unknown rule", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "git-safety.md"),
      `---
targets: ["*"]
---

# Git Safety
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ targets: { cursor: { rules: { include: ["renamed-rule"] } } } }, null, 2),
    );

    await expect(
      execFileAsync(rulesyncCmd, [...rulesyncArgs, "generate"], {
        env: { ...process.env, NODE_ENV: "e2e" },
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        "Unknown rule name in the `include` rules option of target 'cursor'",
      ),
    });
    expect(await fileExists(join(testDir, ".cursor", "rules", "git-safety.mdc"))).toBe(false);
  });

  it("should fail in check mode when delete would remove an orphan rule file", async () => {
    const testDir = getTestDir();

    await writeFileContent(join(testDir, ".rulesync", ".gitkeep"), "");
    await writeFileContent(join(testDir, "CLAUDE.md"), "# orphan\n");

    await expect(
      runGenerate({
        target: "claudecode",
        features: "rules",
        deleteFiles: true,
        check: true,
        env: { NODE_ENV: "e2e" },
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        "Files are not up to date. Run 'rulesync generate' to update.",
      ),
    });

    expect(await readFileContent(join(testDir, "CLAUDE.md"))).toBe("# orphan\n");
  });

  it("should print a single up-to-date message in check mode when there is no diff", async () => {
    const testDir = getTestDir();

    const ruleContent = `---
root: true
targets: ["*"]
description: "Test rule"
globs: ["**/*"]
---

# Test Rule

This is a test rule for E2E testing.
`;
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      ruleContent,
    );

    await runGenerate({ target: "claudecode", features: "rules" });

    const { stdout, stderr } = await runGenerate({
      target: "claudecode",
      features: "rules",
      check: true,
      env: { NODE_ENV: "e2e" },
    });

    expect(stderr).toBe("");
    expect(stdout.match(/All files are up to date\./g)).toHaveLength(1);
    expect(stdout).not.toContain("All files are up to date (rules)");
  });

  it("should write BOTH instructions (rules) and mcp into a single kilo.jsonc when generating rules+mcp together", async () => {
    const testDir = getTestDir();

    // Non-root rule -> .kilo/rules/*.md, registered in kilo.jsonc `instructions`.
    const nonRootRuleContent = `---
targets: ["*"]
description: "Detail rule"
globs: ["src/**/*"]
---

# Detail Rule
`;
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "detail.md"),
      nonRootRuleContent,
    );

    // MCP server -> kilo.jsonc `mcp` block.
    const mcpContent = JSON.stringify(
      {
        mcpServers: {
          "test-server": {
            type: "stdio",
            command: "echo",
            args: ["hello"],
          },
        },
      },
      null,
      2,
    );
    await writeFileContent(join(testDir, RULESYNC_MCP_RELATIVE_FILE_PATH), mcpContent);

    // Drive the real generate flow for both features at once. The shared
    // kilo.jsonc must end up with BOTH keys: neither feature clobbers the other.
    await runGenerate({ target: "kilo", features: "rules,mcp" });

    const generatedContent = await readFileContent(join(testDir, "kilo.jsonc"));
    const json = JSON.parse(generatedContent);

    expect(json.instructions).toEqual([".kilo/rules/detail.md"]);
    expect(json.mcp?.["test-server"]).toBeDefined();
    expect(json.mcp["test-server"].type).toBe("local");
  });

  it("should pass check for a non-owning target when another target owns AGENTS.md", async () => {
    const testDir = getTestDir();

    const rootRuleContent = `---
root: true
targets: ["*"]
description: "Root rule"
---

# Root Rule
`;
    const nonRootRuleContent = `---
targets: ["*"]
description: "Detail rule"
globs: ["src/**/*"]
---

# Detail Rule
`;
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "detail.md"),
      nonRootRuleContent,
    );

    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          targets: {
            codexcli: ["rules"],
            "antigravity-ide": ["rules"],
          },
        },
        null,
        2,
      ),
    );

    // Full generate with both targets — antigravity-ide is last so it owns AGENTS.md
    await runGenerate({
      target: "codexcli,antigravity-ide",
      features: "rules",
      env: { NODE_ENV: "e2e" },
    });

    // AGENTS.md exists (owned by antigravity-ide)
    expect(await readFileContent(join(testDir, "AGENTS.md"))).toContain("Root Rule");

    // The non-root "Detail Rule" body is emitted by the owning target
    // (antigravity-ide) under its own .agents/rules/ tree.
    const nonRoot = await readFileContent(join(testDir, ".agents", "rules", "detail.md"));
    expect(nonRoot).toContain("Detail Rule");

    // codexcli folds non-root rules into the root AGENTS.md and no longer writes
    // the inert .codex/memories/ tree (see #1765 / #1979).
    expect(await fileExists(join(testDir, ".codex", "memories", "detail.md"))).toBe(false);

    // Check codexcli only — should pass even though AGENTS.md is owned by antigravity-ide
    const { stdout, stderr } = await runGenerate({
      target: "codexcli",
      features: "rules",
      check: true,
      env: { NODE_ENV: "e2e" },
    });

    expect(stderr).toBe("");
    expect(stdout).toContain("All files are up to date.");
  });

  it("should attribute rovodev's mirrored ./AGENTS.md so a non-owning target passes check (#1981 #2)", async () => {
    const testDir = getTestDir();

    const rootRuleContent = `---
root: true
targets: ["*"]
description: "Root rule"
---

# Root Rule
`;
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );

    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          targets: {
            codexcli: ["rules"],
            rovodev: ["rules"],
          },
        },
        null,
        2,
      ),
    );

    // rovodev is last in config order and mirrors its root rule to the project
    // root ./AGENTS.md, so that mirrored file ends up on disk with rovodev's
    // content (an "Additional Conventions" preamble codexcli never emits).
    await runGenerate({
      target: "codexcli,rovodev",
      features: "rules",
      env: { NODE_ENV: "e2e" },
    });

    const agentsMd = await readFileContent(join(testDir, "AGENTS.md"));
    expect(agentsMd).toContain("Additional Conventions");

    // Check codexcli only. Even though codexcli's own root output is ./AGENTS.md,
    // rovodev owns the on-disk mirror, so the file is skipped and the check
    // passes. Without crediting the mirror to rovodev, codexcli would be treated
    // as the owner and fail on the content mismatch.
    const { stdout, stderr } = await runGenerate({
      target: "codexcli",
      features: "rules",
      check: true,
      env: { NODE_ENV: "e2e" },
    });

    expect(stderr).toBe("");
    expect(stdout).toContain("All files are up to date.");
  });

  it.each(["codexcli", "agentsmd"])(
    "should fail check for non-owning target %s when the shared AGENTS.md has been edited (#3198)",
    async (target) => {
      const testDir = getTestDir();

      await writeFileContent(
        join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
        `---
root: true
targets: ["*"]
description: "Root rule"
---

# Root Rule
`,
      );

      // The target list `rulesync init` writes: opencode is last in config
      // order, so it owns ./AGENTS.md, and a `-t codexcli` / `-t agentsmd`
      // check skips that file as a non-owner.
      await writeFileContent(
        join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
        JSON.stringify({ targets: ["codexcli", "claudecode", "opencode"] }, null, 2),
      );

      await execFileAsync(rulesyncCmd, [...rulesyncArgs, "generate", "--features", "rules"]);

      // Untouched: the non-owning target's check still passes.
      const { stdout } = await runGenerate({
        target,
        features: "rules",
        check: true,
        env: { NODE_ENV: "e2e" },
      });
      expect(stdout).toContain("All files are up to date.");

      const agentsMdPath = join(testDir, "AGENTS.md");
      await writeFileContent(agentsMdPath, `${await readFileContent(agentsMdPath)}- drift\n`);

      await expect(
        runGenerate({
          target,
          features: "rules",
          check: true,
          env: { NODE_ENV: "e2e" },
        }),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(
          "Files are not up to date. Run 'rulesync generate' to update.",
        ),
      });

      // Check mode never writes.
      expect(await readFileContent(agentsMdPath)).toContain("- drift");
    },
  );

  it("should fail check for a non-owning target when AGENTS.md drifts from the owner's output", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
description: "Root rule"
---

# Root Rule
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ targets: { codexcli: ["rules"], rovodev: ["rules"] } }, null, 2),
    );

    await runGenerate({ target: "codexcli,rovodev", features: "rules", env: { NODE_ENV: "e2e" } });

    // Overwrite the owner's (rovodev) mirrored ./AGENTS.md with codexcli's
    // output: the non-owner's content is not what a full generate leaves on
    // disk, so the codexcli check must not accept it either.
    await runGenerate({ target: "codexcli", features: "rules", env: { NODE_ENV: "e2e" } });
    expect(await readFileContent(join(testDir, "AGENTS.md"))).not.toContain(
      "Additional Conventions",
    );

    await expect(
      runGenerate({
        target: "codexcli",
        features: "rules",
        check: true,
        env: { NODE_ENV: "e2e" },
      }),
    ).rejects.toMatchObject({ code: 1 });
  });

  it("should not let a later target without the rules feature own AGENTS.md in check mode", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
description: "Root rule"
---

# Root Rule
`,
    );
    // rovodev is last in config order but only generates MCP, so it never
    // writes ./AGENTS.md and must not be treated as its owner.
    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ targets: { codexcli: ["rules"], rovodev: ["mcp"] } }, null, 2),
    );

    await execFileAsync(rulesyncCmd, [...rulesyncArgs, "generate"]);

    const { stdout: fullStdout } = await execFileAsync(
      rulesyncCmd,
      [...rulesyncArgs, "generate", "--check"],
      { env: { ...process.env, NODE_ENV: "e2e" } },
    );
    expect(fullStdout).toContain("All files are up to date.");

    const { stdout: codexStdout } = await runGenerate({
      target: "codexcli",
      features: "rules",
      check: true,
      env: { NODE_ENV: "e2e" },
    });
    expect(codexStdout).toContain("All files are up to date.");

    const agentsMdPath = join(testDir, "AGENTS.md");
    await writeFileContent(agentsMdPath, `${await readFileContent(agentsMdPath)}- drift\n`);

    await expect(
      runGenerate({
        target: "codexcli",
        features: "rules",
        check: true,
        env: { NODE_ENV: "e2e" },
      }),
    ).rejects.toMatchObject({ code: 1 });
  });

  it("should keep ownership for targets in the run when --features adds rules to a config without it (#1894)", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
description: "Root rule"
---

# Root Rule
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ targets: ["codexcli", "agentsmd"], features: ["mcp"] }, null, 2),
    );

    await execFileAsync(rulesyncCmd, [...rulesyncArgs, "generate", "--features", "rules"]);

    const { stdout } = await execFileAsync(
      rulesyncCmd,
      [...rulesyncArgs, "generate", "--check", "--features", "rules"],
      { env: { ...process.env, NODE_ENV: "e2e" } },
    );
    expect(stdout).toContain("All files are up to date.");

    // Narrowed to either target, --features rules still makes agentsmd (last)
    // the owner, as it is in a run without --targets.
    for (const target of ["codexcli", "agentsmd"]) {
      const { stdout: narrowedStdout } = await runGenerate({
        target,
        features: "rules",
        check: true,
        env: { NODE_ENV: "e2e" },
      });
      expect(narrowedStdout).toContain("All files are up to date.");
    }
  });

  it("should build the owner's skills section with the CLI --features in a narrowed check", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
description: "Root rule"
---

# Root Rule
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "test-skill", "SKILL.md"),
      `---
name: test-skill
description: "A test skill"
targets: ["*"]
---
Skill body.
`,
    );
    // The config file does not enable skills; --features adds them.
    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify(
        { targets: ["codexcli", "agentsmd"], features: ["rules"], simulateSkills: true },
        null,
        2,
      ),
    );

    await runGenerate({ target: "codexcli,agentsmd", features: "rules,skills" });
    expect(await readFileContent(join(testDir, "AGENTS.md"))).toContain("test-skill");

    const { stdout } = await runGenerate({
      target: "codexcli",
      features: "rules,skills",
      check: true,
      env: { NODE_ENV: "e2e" },
    });
    expect(stdout).toContain("All files are up to date.");
  });

  it("should build the owner's simulated skills section from the full run's skills in a narrowed check", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
description: "Root rule"
---

# Root Rule
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_SKILLS_RELATIVE_DIR_PATH, "test-skill", "SKILL.md"),
      `---
name: test-skill
description: "A test skill"
targets: ["*"]
---
Skill body.
`,
    );
    // agentsmd owns AGENTS.md and lists the simulated skills in it; a
    // `-t codexcli` run has no skills step of its own to collect them from.
    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify(
        { targets: { codexcli: ["rules"], agentsmd: ["rules", "skills"] }, simulateSkills: true },
        null,
        2,
      ),
    );

    await execFileAsync(rulesyncCmd, [...rulesyncArgs, "generate"]);
    expect(await readFileContent(join(testDir, "AGENTS.md"))).toContain("test-skill");

    const { stdout } = await runGenerate({
      target: "codexcli",
      features: "rules",
      check: true,
      env: { NODE_ENV: "e2e" },
    });
    expect(stdout).toContain("All files are up to date.");
  });

  it("should generate and re-import zoocode mode-specific rules under .roo/rules-{mode}", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "architect-only.md"),
      `---
targets: ["zoocode"]
root: false
description: "Architect mode rule"
roo:
  mode: architect
---

# Architect Rule
`,
    );

    await runGenerate({ target: "zoocode", features: "rules" });

    // Mode rules go to `.roo/rules-{mode}/`, which Zoo Code loads instead of
    // `.roo/rules/` while that mode is active.
    const generated = await readFileContent(
      join(testDir, ".roo", "rules-architect", "architect-only.md"),
    );
    expect(generated).toContain("Architect Rule");

    await runImport({ target: "zoocode", features: "rules" });

    // Imported under a mode-suffixed name so it cannot collide with a
    // same-named generic rule, carrying the mode back in `roo.mode`.
    const imported = await readFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "architect-only-architect.md"),
    );
    expect(imported).toContain("mode: architect");
    expect(imported).toContain("Architect Rule");
  });
});

describe("E2E: rules (language)", () => {
  const { getTestDir } = useTestDirectory();

  const rootRuleContent = `---
root: true
targets: ["*"]
description: "Test rule"
---

# Test Rule

This is a test rule for E2E testing.
`;

  it("should append one language block to the root rule file and keep it single across an import round trip", async () => {
    const testDir = getTestDir();
    const instruction = buildLanguageInstruction("ja");

    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ language: "ja" }, null, 2),
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );

    await runGenerate({ target: "agentsmd", features: "rules" });

    const generated = await readFileContent(join(testDir, "AGENTS.md"));
    expect(generated.trimEnd().endsWith(`---\n\n${instruction}`)).toBe(true);
    expect(generated.split(instruction)).toHaveLength(2);

    // The generated root file goes back in without the block...
    await runImport({ target: "agentsmd", features: "rules" });
    const imported = await readFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
    );
    expect(imported).toContain("Test Rule");
    expect(imported).not.toContain("You must always answer in");

    // ...so a second generate still ends with exactly one block.
    await runGenerate({ target: "agentsmd", features: "rules" });
    const regenerated = await readFileContent(join(testDir, "AGENTS.md"));
    expect(regenerated.split(instruction)).toHaveLength(2);
    expect(regenerated.trimEnd().endsWith(instruction)).toBe(true);
  });

  it("should write Claude Code's native language setting instead of a block in CLAUDE.md", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ language: "ja" }, null, 2),
    );
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );
    await writeFileContent(
      join(testDir, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Bash(git *)"] } }, null, 2),
    );

    await runGenerate({ target: "claudecode", features: "rules" });

    const claudeMd = await readFileContent(join(testDir, "CLAUDE.md"));
    expect(claudeMd).toContain("Test Rule");
    expect(claudeMd).not.toContain("You must always answer in");

    const settings = JSON.parse(
      await readFileContent(join(testDir, ".claude", "settings.local.json")),
    );
    expect(settings.language).toBe("japanese");
    expect(settings.permissions).toEqual({ allow: ["Bash(git *)"] });
  });

  it("should leave the Claude Code settings file alone when language is unset", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );

    await runGenerate({ target: "claudecode", features: "rules" });

    expect(await fileExists(join(testDir, ".claude", "settings.local.json"))).toBe(false);
  });
});

describe("E2E: rules (import)", () => {
  const { getTestDir } = useTestDirectory();

  it.each([
    { target: "claudecode", sourcePath: "CLAUDE.md", importedFileName: "CLAUDE.md" },
    {
      target: "cursor",
      sourcePath: join(".cursor", "rules", "overview.mdc"),
      importedFileName: "overview.md",
    },
    {
      target: "trae",
      sourcePath: join(".trae", "rules", "overview.md"),
      importedFileName: "overview.md",
    },
    { target: "amp", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "codexcli", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "zero", sourcePath: "ZERO.md", importedFileName: "overview.md" },
    { target: "commandcode", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "qoder", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "xum", sourcePath: join(".xum", "AGENTS.md"), importedFileName: "overview.md" },
    {
      target: "jcode",
      sourcePath: join(".jcode", "prompt-overlay.md"),
      importedFileName: "overview.md",
    },
    {
      target: "copilot",
      sourcePath: join(".github", "copilot-instructions.md"),
      importedFileName: "copilot-instructions.md",
    },
    { target: "kimchi", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "maki", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "mimocode", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "omp", sourcePath: join(".omp", "AGENTS.md"), importedFileName: "overview.md" },
    { target: "gajaecode", sourcePath: join(".gjc", "AGENTS.md"), importedFileName: "overview.md" },
    {
      target: "gitlabduo",
      sourcePath: join(".gitlab", "duo", "chat-rules.md"),
      importedFileName: "overview.md",
    },
    { target: "opencode", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "opencodev1", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "goose", sourcePath: ".goosehints", importedFileName: "overview.md" },
    {
      target: "copilotcli",
      sourcePath: join(".github", "copilot-instructions.md"),
      importedFileName: "copilot-instructions.md",
    },
    { target: "kilo", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "agentsmd", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "factorydroid", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    {
      target: "deepagents",
      sourcePath: join(".deepagents", "AGENTS.md"),
      importedFileName: "overview.md",
    },
    {
      target: "rovodev",
      sourcePath: join(".rovodev", "AGENTS.md"),
      importedFileName: "overview.md",
    },
    { target: "qwencode", sourcePath: "QWEN.md", importedFileName: "overview.md" },
    {
      target: "kimi-code",
      sourcePath: join(".kimi-code", "AGENTS.md"),
      importedFileName: "overview.md",
    },
    {
      target: "junie",
      sourcePath: join(".junie", "AGENTS.md"),
      importedFileName: "overview.md",
    },
    { target: "warp", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "replit", sourcePath: "replit.md", importedFileName: "overview.md" },
    { target: "pi", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "pool", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "cortexcode", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "theia", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "codewhale", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "continue", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "dsh", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "bb", sourcePath: join(".bb", "AGENTS.md"), importedFileName: "overview.md" },
    { target: "deepcode", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    { target: "vibe", sourcePath: "AGENTS.md", importedFileName: "overview.md" },
    {
      target: "cline",
      sourcePath: join(".clinerules", "overview.md"),
      importedFileName: "overview.md",
    },
    {
      target: "roo",
      sourcePath: join(".roo", "rules", "overview.md"),
      importedFileName: "overview.md",
    },
    {
      target: "kiro",
      sourcePath: join(".kiro", "steering", "overview.md"),
      importedFileName: "overview.md",
    },
    {
      target: "kiro-cli",
      sourcePath: join(".kiro", "steering", "overview.md"),
      importedFileName: "overview.md",
    },
    {
      target: "kiro-ide",
      sourcePath: join(".kiro", "steering", "overview.md"),
      importedFileName: "overview.md",
    },
    {
      target: "antigravity-ide",
      sourcePath: join(".agents", "rules", "overview.md"),
      importedFileName: "overview.md",
    },
    {
      target: "antigravity-cli",
      sourcePath: "AGENTS.md",
      importedFileName: "overview.md",
    },
    {
      target: "augmentcode",
      sourcePath: join(".augment", "rules", "overview.md"),
      importedFileName: "overview.md",
    },
    {
      target: "bob",
      sourcePath: join(".bob", "rules", "overview.md"),
      importedFileName: "overview.md",
    },
    {
      target: "tabnine",
      sourcePath: join(".tabnine", "guidelines", "overview.md"),
      importedFileName: "overview.md",
    },
    {
      target: "continue",
      sourcePath: join(".continue", "rules", "overview.md"),
      importedFileName: "overview.md",
    },
    {
      target: "devin",
      sourcePath: join(".devin", "rules", "overview.md"),
      importedFileName: "overview.md",
    },
    { target: "zed", sourcePath: ".rules", importedFileName: "overview.md" },
  ])("should import $target rules", async ({ target, sourcePath, importedFileName }) => {
    const testDir = getTestDir();

    const ruleContent = `# Project Overview

This is a test project for E2E testing.
`;
    await writeFileContent(join(testDir, sourcePath), ruleContent);

    await runImport({ target, features: "rules" });

    const importedRulePath = join(testDir, ".rulesync", "rules", importedFileName);
    const importedContent = await readFileContent(importedRulePath);
    expect(importedContent).toContain("Project Overview");
  });

  // Nested `AGENTS.md` files are the AGENTS.md standard's only scoping
  // mechanism ("agents automatically read the nearest file in the directory
  // tree"). https://agents.md/
  it("should import nested agentsmd rules and round-trip their subproject scope", async () => {
    const testDir = getTestDir();

    await writeFileContent(join(testDir, "AGENTS.md"), "# Project Overview\n");
    await writeFileContent(join(testDir, "packages", "api", "AGENTS.md"), "# API Instructions\n");
    // Vendored and generated trees must stay out of the scan.
    await writeFileContent(join(testDir, "node_modules", "dep", "AGENTS.md"), "# Vendored\n");
    await writeFileContent(join(testDir, ".agents", "AGENTS.md"), "# Tool output\n");

    await runImport({ target: "agentsmd", features: "rules" });

    const importedNested = await readFileContent(
      join(testDir, ".rulesync", "rules", "packages-api.md"),
    );
    expect(importedNested).toContain("API Instructions");
    expect(importedNested).toContain("subprojectPath: packages/api");
    expect(await fileExists(join(testDir, ".rulesync", "rules", "node_modules-dep.md"))).toBe(
      false,
    );

    await runGenerate({ target: "agentsmd", features: "rules" });

    expect(await readFileContent(join(testDir, "packages", "api", "AGENTS.md"))).toContain(
      "API Instructions",
    );
  });

  // Warp applies the root `AGENTS.md` plus the current subdirectory's one.
  // https://docs.warp.dev/agents/capabilities/rules/
  it("should import nested warp rules and round-trip their subproject scope", async () => {
    const testDir = getTestDir();

    await writeFileContent(join(testDir, "AGENTS.md"), "# Project Overview\n");
    await writeFileContent(join(testDir, "packages", "api", "AGENTS.md"), "# API Instructions\n");
    await writeFileContent(join(testDir, "node_modules", "dep", "AGENTS.md"), "# Vendored\n");

    await runImport({ target: "warp", features: "rules" });

    const importedNested = await readFileContent(
      join(testDir, ".rulesync", "rules", "packages-api.md"),
    );
    expect(importedNested).toContain("API Instructions");
    expect(importedNested).toContain("subprojectPath: packages/api");
    expect(await fileExists(join(testDir, ".rulesync", "rules", "node_modules-dep.md"))).toBe(
      false,
    );

    await removeFile(join(testDir, "packages", "api", "AGENTS.md"));
    await runGenerate({ target: "warp", features: "rules" });

    expect(await readFileContent(join(testDir, "packages", "api", "AGENTS.md"))).toContain(
      "API Instructions",
    );
    expect(await readFileContent(join(testDir, "AGENTS.md"))).not.toContain("API Instructions");
  });

  // Trae reads a `.trae/rules/` folder in any project subdirectory.
  // https://docs.trae.ai/ide/rules?_lang=en
  it("should import nested trae rules and round-trip their subproject scope", async () => {
    const testDir = getTestDir();

    // The entry `rulesync gitignore` writes for Trae must not hide the nested
    // rules directories from the import scan.
    await writeFileContent(join(testDir, ".gitignore"), "**/.trae/rules/\nvendored/\n");
    await writeFileContent(
      join(testDir, "vendored", "dep", ".trae", "rules", "dep.md"),
      "# Vendored\n",
    );

    await writeFileContent(
      join(testDir, ".trae", "rules", "overview.md"),
      "---\nalwaysApply: true\n---\n# Project Overview\n",
    );
    await writeFileContent(
      join(testDir, "packages", "api", ".trae", "rules", "api.md"),
      "---\nalwaysApply: false\ndescription: API rules\n---\n# API Instructions\n",
    );

    await runImport({ target: "trae", features: "rules" });

    const importedNested = await readFileContent(join(testDir, ".rulesync", "rules", "api.md"));
    expect(importedNested).toContain("API Instructions");
    expect(importedNested).toContain("subprojectPath: packages/api");
    expect(await fileExists(join(testDir, ".rulesync", "rules", "dep.md"))).toBe(false);

    await removeFile(join(testDir, "packages", "api", ".trae", "rules", "api.md"));
    await runGenerate({ target: "trae", features: "rules" });

    const generated = await readFileContent(
      join(testDir, "packages", "api", ".trae", "rules", "api.md"),
    );
    expect(generated).toContain("API Instructions");
    expect(generated).toContain("description: API rules");
    expect(await fileExists(join(testDir, ".trae", "rules", "api.md"))).toBe(false);
  });

  // Earlier rulesync versions wrote directory-scoped rules to
  // `<dir>/.qoder/rules/`, which Qoder no longer loads: they are imported and
  // moved under the root `.qoder/rules/`, the only project rules directory.
  // https://docs.qoder.com/cli/memory
  it("should import legacy nested qoder rules and move them under the root .qoder/rules", async () => {
    const testDir = getTestDir();

    // The entry `rulesync gitignore` writes for Qoder must not hide the nested
    // rules directories from the import scan.
    await writeFileContent(join(testDir, ".gitignore"), "**/.qoder/rules/\nvendored/\n");
    await writeFileContent(
      join(testDir, "vendored", "dep", ".qoder", "rules", "dep.md"),
      "# Vendored\n",
    );

    await writeFileContent(join(testDir, "AGENTS.md"), "# Project Overview\n");
    await writeFileContent(
      join(testDir, "packages", "app", ".qoder", "rules", "app.md"),
      "---\ntrigger: model_decision\ndescription: App rules\n---\n# App Instructions\n",
    );
    // A glob rule in a subfolder: its glob is relative to `packages/app`.
    await writeFileContent(
      join(testDir, "packages", "app", ".qoder", "rules", "sub", "lint.md"),
      "---\ntrigger: glob\nglob:\n  - src/**/*.ts\n---\n# Lint Instructions\n",
    );

    await runImport({ target: "qoder", features: "rules" });

    const importedGlob = await readFileContent(
      join(testDir, ".rulesync", "rules", "sub", "lint.md"),
    );
    expect(importedGlob).toContain("packages/app/src/**/*.ts");
    expect(importedGlob).toContain("subprojectPath: packages/app");

    const importedNested = await readFileContent(join(testDir, ".rulesync", "rules", "app.md"));
    expect(importedNested).toContain("App Instructions");
    expect(importedNested).toContain("subprojectPath: packages/app");
    expect(await fileExists(join(testDir, ".rulesync", "rules", "dep.md"))).toBe(false);

    await removeFile(join(testDir, "packages", "app", ".qoder", "rules", "app.md"));
    await removeFile(join(testDir, "packages", "app", ".qoder", "rules", "sub", "lint.md"));
    await runGenerate({ target: "qoder", features: "rules" });

    const generatedGlob = await readFileContent(
      join(testDir, ".qoder", "rules", "packages", "app", "sub", "lint.md"),
    );
    expect(generatedGlob).toContain("trigger: glob");
    expect(generatedGlob).toContain("packages/app/src/**/*.ts");

    const generated = await readFileContent(
      join(testDir, ".qoder", "rules", "packages", "app", "app.md"),
    );
    expect(generated).toContain("App Instructions");
    expect(generated).toContain("trigger: model_decision");
    expect(await fileExists(join(testDir, "packages", "app", ".qoder", "rules", "app.md"))).toBe(
      false,
    );
    expect(await fileExists(join(testDir, ".qoder", "rules", "app.md"))).toBe(false);
  });
});

const rulesGlobalTargets = [
  { target: "claudecode", outputPath: join(".claude", "CLAUDE.md") },
  { target: "codebuddy", outputPath: join(".codebuddy", "CODEBUDDY.md") },
  { target: "freehand", outputPath: join(".freehand", "AGENTS.md") },
  { target: "fx", outputPath: join(".fx", "AGENTS.md") },
  { target: "codebuff", outputPath: ".AGENTS.md" },
  { target: "copilot", outputPath: join(".copilot", "copilot-instructions.md") },
  { target: "kimchi", outputPath: join(".config", "kimchi", "harness", "AGENTS.md") },
  { target: "maki", outputPath: join(makiGlobalConfigDir(), "AGENTS.md") },
  { target: "mimocode", outputPath: join(".config", "mimocode", "AGENTS.md") },
  { target: "omp", outputPath: join(".omp", "agent", "AGENTS.md") },
  { target: "gajaecode", outputPath: join(".gjc", "agent", "AGENTS.md") },
  { target: "opencode", outputPath: join(".config", "opencode", "AGENTS.md") },
  { target: "opencodev1", outputPath: join(".config", "opencode", "AGENTS.md") },
  { target: "codexcli", outputPath: join(".codex", "AGENTS.md") },
  { target: "commandcode", outputPath: join(".commandcode", "AGENTS.md") },
  { target: "qoder", outputPath: join(".qoder", "AGENTS.md") },
  { target: "qodercn", outputPath: join(".qoder-cn", "AGENTS.md") },
  { target: "rovo", outputPath: join(".rovo", "AGENTS.md") },
  { target: "xum", outputPath: join(".xum", "AGENTS.md") },
  { target: "jcode", outputPath: join(".jcode", "prompt-overlay.md") },
  { target: "grokbuild", outputPath: join(".grok", "AGENTS.md") },
  { target: "gitlabduo", outputPath: join(".gitlab", "duo", "chat-rules.md") },
  { target: "amp", outputPath: join(".config", "amp", "AGENTS.md") },
  { target: "cline", outputPath: join(".agents", "AGENTS.md") },
  { target: "warp", outputPath: join(".agents", "AGENTS.md") },
  { target: "antigravity-ide", outputPath: join(".gemini", "GEMINI.md") },
  { target: "antigravity-cli", outputPath: join(".gemini", "GEMINI.md") },
  { target: "goose", outputPath: join(".config", "goose", ".goosehints") },
  { target: "copilotcli", outputPath: join(".copilot", "copilot-instructions.md") },
  { target: "crush", outputPath: join(".config", "crush", "CRUSH.md") },
  { target: "deepagents", outputPath: join(".deepagents", "agent", "AGENTS.md") },
  { target: "factorydroid", outputPath: join(".factory", "AGENTS.md") },
  { target: "kilo", outputPath: join(".config", "kilo", "AGENTS.md") },
  { target: "kimi-code", outputPath: join(".kimi-code", "AGENTS.md") },
  { target: "rovodev", outputPath: join(".rovodev", "AGENTS.md") },
  { target: "takt", outputPath: join(".takt", "facets", "policies", "overview.md") },
  { target: "pi", outputPath: join(".pi", "agent", "AGENTS.md") },
  { target: "zed", outputPath: join(getZedGlobalDir(), "AGENTS.md") },
  { target: "vibe", outputPath: join(".vibe", "AGENTS.md") },
  { target: "codewhale", outputPath: join(".codewhale", "AGENTS.md") },
  { target: "augmentcode", outputPath: join(".augment", "rules", "overview.md") },
  {
    target: "devin",
    outputPath: join(".config", "devin", "AGENTS.md"),
  },
  { target: "junie", outputPath: join(".junie", "AGENTS.md") },
  { target: "qwencode", outputPath: join(".qwen", "QWEN.md") },
  { target: "kiro", outputPath: join(".kiro", "steering", "product.md") },
  // Trae has no root rule file; every global rule is its own file in ~/.trae/user_rules/.
  { target: "trae", outputPath: join(".trae", "user_rules", "overview.md") },
  { target: "traecn", outputPath: join(".trae-cn", "user_rules", "overview.md") },
  { target: "kiro-cli", outputPath: join(".kiro", "steering", "product.md") },
  { target: "kiro-ide", outputPath: join(".kiro", "steering", "product.md") },
  { target: "reasonix", outputPath: join(".reasonix", "REASONIX.md") },
  { target: "zcode", outputPath: join(".zcode", "AGENTS.md") },
  { target: "zero", outputPath: join(zeroGlobalConfigDir(), "ZERO.md") },
  { target: "openclaw", outputPath: join(".openclaw", "workspace", "AGENTS.md") },
  { target: "bob", outputPath: join(".bob", "AGENTS.md") },
  { target: "tabnine", outputPath: join(".tabnine", "agent", "TABNINE.md") },
  { target: "continue", outputPath: join(".continue", "rules", "AGENTS.md") },
  { target: "pool", outputPath: join(".config", "poolside", "AGENTS.md") },
  { target: "dsh", outputPath: join(".dsh", "AGENTS.md") },
  { target: "deepcode", outputPath: join(".deepcode", "AGENTS.md") },
  { target: "bb", outputPath: join(".bb", "AGENTS.md") },
  { target: "aiderdesk", outputPath: join(".aider-desk", "rules", "AGENTS.md") },
] as const;

describe("E2E: rules (global mode)", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("global matrix must cover every native global rules tool target", () => {
    assertGenerateMatrixCoversTargets({
      processor: RulesProcessor,
      testedTargets: rulesGlobalTargets.map((e) => e.target),
      // Roo (and its Zoo Code continuation, which keeps the same layout) has
      // no root memory file, so their global output is exercised by the
      // dedicated "~/.roo/rules" non-root test below rather than this root matrix.
      untested: ["roo", "zoocode"],
      global: true,
    });
  });

  it.each(rulesGlobalTargets)(
    "should generate $target rules in home directory",
    async ({ target, outputPath }) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();

      const ruleContent = `---
root: true
targets: ["*"]
description: "Global test rule"
globs: ["**/*"]
---

# Global Test Rule

This is a global test rule for E2E testing.
`;
      await writeFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
        ruleContent,
      );

      await runGenerate({
        target,
        features: "rules",
        global: true,
        env: { HOME_DIR: homeDir },
      });

      const generatedContent = await readFileContent(join(homeDir, outputPath));
      expect(generatedContent).toContain("Global Test Rule");
    },
  );

  // AiderDesk reads no global AGENTS.md, so the global root rule sits beside
  // the non-root rules in ~/.aider-desk/rules/.
  it("should write AiderDesk global rules into ~/.aider-desk/rules and import them back", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const env = { HOME_DIR: homeDir };
    const rulesDir = join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH);
    const outputDir = join(homeDir, ".aider-desk", "rules");
    await writeFileContent(
      join(rulesDir, RULESYNC_OVERVIEW_FILE_NAME),
      "---\nroot: true\ntargets: ['*']\n---\n\n# Global root\n",
    );
    await writeFileContent(
      join(rulesDir, "style.md"),
      "---\ntargets: ['*']\nglobs: ['**/*']\n---\n\nUse tabs.\n",
    );
    await writeFileContent(join(outputDir, "orphan.md"), "Old.\n");

    await runGenerate({
      target: "aiderdesk",
      features: "rules",
      global: true,
      deleteFiles: true,
      env,
    });

    expect(await readFileContent(join(outputDir, "AGENTS.md"))).toBe("# Global root\n");
    expect(await readFileContent(join(outputDir, "style.md"))).toBe("Use tabs.\n");
    expect(await fileExists(join(outputDir, "orphan.md"))).toBe(false);

    await removeFile(join(rulesDir, RULESYNC_OVERVIEW_FILE_NAME));
    await removeFile(join(rulesDir, "style.md"));
    await runImport({ target: "aiderdesk", features: "rules", global: true, env });

    const importedDir = join(homeDir, RULESYNC_RULES_RELATIVE_DIR_PATH);
    const root = await readFileContent(join(importedDir, RULESYNC_OVERVIEW_FILE_NAME));
    expect(root).toContain("root: true");
    expect(root).toContain("# Global root");
    const style = await readFileContent(join(importedDir, "style.md"));
    expect(style).toContain("root: false");
    expect(style).toContain("Use tabs.");
    expect(await fileExists(join(importedDir, "AGENTS.md"))).toBe(false);
  });

  it.each([
    {
      target: "claudecode",
      outputPaths: [join(".claude", "CLAUDE.md")],
    },
    {
      target: "augmentcode",
      outputPaths: [
        join(".augment", "rules", "overview.md"),
        join(".augment", "rules", "additional-global-rule.md"),
      ],
    },
    {
      target: "takt",
      outputPaths: [
        join(".takt", "facets", "policies", "overview.md"),
        join(".takt", "facets", "policies", "additional-global-rule.md"),
      ],
    },
  ] as const)(
    "should preserve multiple global root rules for $target",
    async ({ target, outputPaths }) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();
      const rootRuleContent = `---
root: true
targets: ["*"]
description: "Global root rule"
---

# Global Root Fragment
`;
      const additionalRuleContent = `---
root: true
targets: ["*"]
description: "Additional global root rule"
---

# Additional Global Root Fragment
`;
      await writeFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
        rootRuleContent,
      );
      await writeFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "additional-global-rule.md"),
        additionalRuleContent,
      );

      await runGenerate({
        target,
        features: "rules",
        global: true,
        env: { HOME_DIR: homeDir },
      });

      const generatedContent = (
        await Promise.all(
          outputPaths.map((outputPath) => readFileContent(join(homeDir, outputPath))),
        )
      ).join("\n");
      expect(generatedContent.split("# Global Root Fragment")).toHaveLength(2);
      expect(generatedContent.split("# Additional Global Root Fragment")).toHaveLength(2);
    },
  );

  it("should ignore non-root rules in global mode", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    // Setup: Create a root rule (overview) and a non-root rule
    const rootRuleContent = `---
root: true
targets: ["*"]
description: "Root rule"
globs: ["**/*"]
---

# Root Rule Content
`;
    const nonRootRuleContent = `---
targets: ["*"]
description: "Non-root rule"
globs: ["src/**/*"]
---

# Non-Root Rule Content
`;
    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );
    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "coding-guidelines.md"),
      nonRootRuleContent,
    );

    // Execute: Generate rules in global mode
    await runGenerate({
      target: "claudecode",
      features: "rules",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Verify: root rule content is present, non-root rule content is absent
    const generatedContent = await readFileContent(join(homeDir, ".claude", "CLAUDE.md"));
    expect(generatedContent).toContain("Root Rule Content");
    expect(generatedContent).not.toContain("Non-Root Rule Content");
  });

  it.each([
    { target: "codexcli", outputPath: join(".codex", "AGENTS.md") },
    { target: "commandcode", outputPath: join(".commandcode", "AGENTS.md") },
    { target: "junie", outputPath: join(".junie", "AGENTS.md") },
    { target: "pi", outputPath: join(".pi", "agent", "AGENTS.md") },
    { target: "xum", outputPath: join(".xum", "AGENTS.md") },
    { target: "jcode", outputPath: join(".jcode", "prompt-overlay.md") },
    { target: "kimchi", outputPath: join(".config", "kimchi", "harness", "AGENTS.md") },
    { target: "maki", outputPath: join(makiGlobalConfigDir(), "AGENTS.md") },
  ] as const)(
    "should fold $target non-root rules into its global root file",
    async ({ target, outputPath }) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();

      await writeFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
        `---
root: true
targets: ["${target}"]
description: "Root rule"
---

# Global Root Rule
`,
      );
      await writeFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "detail.md"),
        `---
targets: ["${target}"]
description: "Detail rule"
globs: ["src/**/*"]
---

# Global Detail Rule
`,
      );

      await runGenerate({
        target,
        features: "rules",
        global: true,
        env: { HOME_DIR: homeDir },
      });

      const generatedContent = await readFileContent(join(homeDir, outputPath));
      expect(generatedContent).toContain("Global Root Rule");
      expect(generatedContent).toContain("Global Detail Rule");
    },
  );

  it("should route pi.systemPrompt:append rules to global APPEND_SYSTEM.md", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["pi"]
description: "Root rule"
---

# Global Pi Root Rule
`,
    );
    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "append.md"),
      `---
targets: ["pi"]
description: "System prompt addition"
pi:
  systemPrompt: append
---

# Global Pi System Prompt
`,
    );

    await runGenerate({
      target: "pi",
      features: "rules",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const rootContent = await readFileContent(join(homeDir, ".pi", "agent", "AGENTS.md"));
    expect(rootContent).toContain("Global Pi Root Rule");
    expect(rootContent).not.toContain("Global Pi System Prompt");

    const appendContent = await readFileContent(join(homeDir, ".pi", "agent", "APPEND_SYSTEM.md"));
    expect(appendContent).toContain("Global Pi System Prompt");
  });

  it("should generate qwencode non-root rules into ~/.qwen/rules in global mode", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    const rootRuleContent = `---
root: true
targets: ["*"]
description: "Root rule"
globs: ["**/*"]
---

# Root Rule Content
`;
    const nonRootRuleContent = `---
targets: ["*"]
description: "Global coding guidelines"
globs: ["src/**/*.ts"]
---

# Global Non-Root Rule
`;
    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );
    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "coding-guidelines.md"),
      nonRootRuleContent,
    );

    await runGenerate({
      target: "qwencode",
      features: "rules",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Root memory file -> ~/.qwen/QWEN.md
    const rootContent = await readFileContent(join(homeDir, ".qwen", "QWEN.md"));
    expect(rootContent).toContain("Root Rule Content");

    // Non-root rule -> ~/.qwen/rules/*.md with `paths` frontmatter
    const nonRootContent = await readFileContent(
      join(homeDir, ".qwen", "rules", "coding-guidelines.md"),
    );
    expect(nonRootContent).toContain("Global Non-Root Rule");
    expect(nonRootContent).toContain("src/**/*.ts");
  });

  it.each([
    { target: "qoder", homeDirName: ".qoder" },
    { target: "qodercn", homeDirName: ".qoder-cn" },
  ])(
    "should generate $target non-root rules into ~/$homeDirName/rules in global mode",
    async ({ target, homeDirName }) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();

      const rootRuleContent = `---
root: true
targets: ["*"]
description: "Root rule"
globs: ["**/*"]
---

# Root Rule Content
`;
      const nonRootRuleContent = `---
targets: ["*"]
description: "Global coding guidelines"
globs: ["src/**/*.ts"]
---

# Global Non-Root Rule
`;
      await writeFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
        rootRuleContent,
      );
      await writeFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "coding-guidelines.md"),
        nonRootRuleContent,
      );

      await runGenerate({
        target,
        features: "rules",
        global: true,
        env: { HOME_DIR: homeDir },
      });

      // Root memory file -> ~/<home>/AGENTS.md
      const rootContent = await readFileContent(join(homeDir, homeDirName, "AGENTS.md"));
      expect(rootContent).toContain("Root Rule Content");

      // Non-root rule -> ~/<home>/rules/*.md with `trigger: glob` frontmatter
      const nonRootContent = await readFileContent(
        join(homeDir, homeDirName, "rules", "coding-guidelines.md"),
      );
      expect(nonRootContent).toContain("Global Non-Root Rule");
      expect(nonRootContent).toContain("trigger: glob");
      expect(nonRootContent).toContain("src/**/*.ts");
    },
  );

  it.each(["antigravity-cli", "antigravity-ide"])(
    "should generate %s non-root rules into ~/.gemini/config/rules in global mode",
    async (target) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();

      const rootRuleContent = `---
root: true
targets: ["*"]
description: "Root rule"
globs: ["**/*"]
---

# Root Rule Content
`;
      const nonRootRuleContent = `---
targets: ["*"]
description: "Global coding guidelines"
globs: ["**/*"]
---

# Global Non-Root Rule
`;
      await writeFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
        rootRuleContent,
      );
      await writeFileContent(
        join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "coding-guidelines.md"),
        nonRootRuleContent,
      );

      // A global rule the user created outside rulesync in the shared directory.
      const userRulePath = join(homeDir, ".gemini", "config", "rules", "user-rule.md");
      await writeFileContent(userRulePath, "---\ntrigger: always_on\n---\n# User Rule\n");

      await runGenerate({
        target,
        features: "rules",
        global: true,
        deleteFiles: true,
        env: { HOME_DIR: homeDir },
      });

      // The shared directory is never swept, so the user's own rule survives.
      expect(await readFileContent(userRulePath)).toContain("User Rule");

      // Root rule -> ~/.gemini/GEMINI.md, with no reference to the non-root rule
      // because Antigravity loads ~/.gemini/config/rules/ by itself.
      const rootContent = await readFileContent(join(homeDir, ".gemini", "GEMINI.md"));
      expect(rootContent).toContain("Root Rule Content");
      expect(rootContent).not.toContain("Global Non-Root Rule");
      expect(rootContent).not.toContain("coding-guidelines.md");

      // Non-root rule -> ~/.gemini/config/rules/*.md with `trigger` frontmatter
      const nonRootContent = await readFileContent(
        join(homeDir, ".gemini", "config", "rules", "coding-guidelines.md"),
      );
      expect(nonRootContent).toContain("trigger: always_on");
      expect(nonRootContent).toContain("Global Non-Root Rule");
    },
  );

  // Trae's rule loader reads every `*.md` under ~/.trae/user_rules/ (the docs give
  // only the path), and its settings UI writes `rule-<timestamp>.md` files there.
  // https://docs.trae.ai/ide/rules?_lang=en
  it("should generate trae non-root rules into ~/.trae/user_rules in global mode", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
description: "Root rule"
globs: ["**/*"]
---

# Root Rule Content
`,
    );
    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "coding-guidelines.md"),
      `---
targets: ["*"]
description: "TypeScript guidelines"
globs: ["**/*.ts"]
---

# Global Non-Root Rule
`,
    );

    // A global rule created from Trae's settings UI in the same directory.
    const userRulePath = join(homeDir, ".trae", "user_rules", "rule-1700000000000.md");
    await writeFileContent(userRulePath, "---\nalwaysApply: true\n---\n# User Rule\n");

    await runGenerate({
      target: "trae",
      features: "rules",
      global: true,
      deleteFiles: true,
      env: { HOME_DIR: homeDir },
    });

    // The directory is never swept, so the UI-created rule survives.
    expect(await readFileContent(userRulePath)).toContain("User Rule");

    const rootContent = await readFileContent(
      join(homeDir, ".trae", "user_rules", RULESYNC_OVERVIEW_FILE_NAME),
    );
    expect(rootContent).toContain("alwaysApply: true");
    expect(rootContent).toContain("Root Rule Content");

    const nonRootContent = await readFileContent(
      join(homeDir, ".trae", "user_rules", "coding-guidelines.md"),
    );
    expect(nonRootContent).toContain("alwaysApply: false");
    expect(nonRootContent).toContain("globs: **/*.ts");
    expect(nonRootContent).toContain("Global Non-Root Rule");

    // Nothing lands in the project-scope rules directory under the home directory.
    expect(await fileExists(join(homeDir, ".trae", "rules"))).toBe(false);
  });

  it("should generate devin non-root rules into ~/.devin/rules in global mode", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    const rootRuleContent = `---
root: true
targets: ["*"]
description: "Root rule"
globs: ["**/*"]
---

# Root Rule Content
`;
    const nonRootRuleContent = `---
targets: ["*"]
description: "Global coding guidelines"
globs: ["src/**/*.ts"]
---

# Global Non-Root Rule
`;
    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      rootRuleContent,
    );
    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "coding-guidelines.md"),
      nonRootRuleContent,
    );

    await runGenerate({
      target: "devin",
      features: "rules",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Root rule -> plain ~/.config/devin/AGENTS.md (no frontmatter).
    const rootContent = await readFileContent(join(homeDir, ".config", "devin", "AGENTS.md"));
    expect(rootContent).toContain("Root Rule Content");
    expect(rootContent).not.toContain("trigger:");

    // Non-root rule -> ~/.devin/rules/*.md with its trigger frontmatter. Note
    // the home `.devin/` directory, NOT the `.config/devin/` tree the root uses.
    const nonRootContent = await readFileContent(
      join(homeDir, ".devin", "rules", "coding-guidelines.md"),
    );
    expect(nonRootContent).toContain("Global Non-Root Rule");
    expect(nonRootContent).toContain("trigger: glob");
    expect(nonRootContent).toContain("src/**/*.ts");
  });

  it("should generate cline non-root rules into ~/Documents/Cline/Rules in global mode", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
---

# Root Rule Content
`,
    );
    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "coding-guidelines.md"),
      `---
targets: ["*"]
globs: ["src/**/*.ts"]
---

# Global Non-Root Rule
`,
    );

    await runGenerate({
      target: "cline",
      features: "rules",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Root memory file -> ~/.agents/AGENTS.md
    const rootContent = await readFileContent(join(homeDir, ".agents", "AGENTS.md"));
    expect(rootContent).toContain("Root Rule Content");

    // Non-root rule -> ~/Documents/Cline/Rules/*.md with `paths` frontmatter
    const nonRootContent = await readFileContent(
      join(homeDir, "Documents", "Cline", "Rules", "coding-guidelines.md"),
    );
    expect(nonRootContent).toContain("Global Non-Root Rule");
    expect(nonRootContent).toContain("src/**/*.ts");
  });

  it("should generate roo non-root rules into ~/.roo/rules in global mode", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    // Roo has no root memory file; every rule is a non-root file under the
    // rules directory. In global mode that directory resolves to ~/.roo/rules/.
    const nonRootRuleContent = `---
targets: ["*"]
description: "Global coding guidelines"
globs: ["src/**/*"]
---

# Global Roo Rule
`;
    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "coding-guidelines.md"),
      nonRootRuleContent,
    );

    await runGenerate({
      target: "roo",
      features: "rules",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Non-root rule -> ~/.roo/rules/*.md (plain Markdown, Roo reads no frontmatter)
    const nonRootContent = await readFileContent(
      join(homeDir, ".roo", "rules", "coding-guidelines.md"),
    );
    expect(nonRootContent).toContain("Global Roo Rule");
  });

  it("should generate kilo non-root rules into ~/.kilo/rules in global mode", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      `---
root: true
targets: ["*"]
description: "Global root rule"
globs: ["**/*"]
---

# Global Kilo Root
`,
    );
    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "detail.md"),
      `---
targets: ["*"]
description: "Global detail rule"
globs: ["src/**/*"]
---

# Global Kilo Detail
`,
    );

    // Pre-seed the global config so the assertion below distinguishes "no
    // registration happened" from "no writer for this file ran at all".
    await writeFileContent(
      join(homeDir, ".config", "kilo", "kilo.jsonc"),
      JSON.stringify({ model: "x" }),
    );

    await runGenerate({
      target: "kilo",
      features: "rules",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Kilo's own asymmetry: the global root file is under ~/.config/kilo while
    // the global rules directory is ~/.kilo/rules, which Kilo auto-discovers on
    // config load — so no `instructions` registration accompanies it.
    expect(await readFileContent(join(homeDir, ".config", "kilo", "AGENTS.md"))).toContain(
      "Global Kilo Root",
    );
    expect(await readFileContent(join(homeDir, ".kilo", "rules", "detail.md"))).toContain(
      "Global Kilo Detail",
    );
    const globalConfig = JSON.parse(
      await readFileContent(join(homeDir, ".config", "kilo", "kilo.jsonc")),
    );
    expect(globalConfig).toEqual({ model: "x" });
  });
});

describe("E2E: rules with preserveUnmanagedRuleContent (global)", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("keeps hand-written content outside the fence across generate, --check and import", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const env = { HOME_DIR: homeDir };
    await writeFileContent(
      join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ preserveUnmanagedRuleContent: true }),
    );
    const overviewPath = join(
      projectDir,
      RULESYNC_RULES_RELATIVE_DIR_PATH,
      RULESYNC_OVERVIEW_FILE_NAME,
    );
    await writeFileContent(overviewPath, "---\nroot: true\n---\n# Generated rules\n");

    await runGenerate({ target: "codexcli", features: "rules", global: true, env });
    const agentsPath = join(homeDir, ".codex", "AGENTS.md");
    expect(await readFileContent(agentsPath)).toBe(
      "<!-- Generated by Rulesync -->\n# Generated rules\n<!-- End of Rulesync -->\n",
    );

    await writeFileContent(
      agentsPath,
      `${await readFileContent(agentsPath)}\n# My local note\n\n- keep me\n`,
    );
    await runGenerate({ target: "codexcli", features: "rules", global: true, check: true, env });

    await writeFileContent(overviewPath, "---\nroot: true\n---\n# Generated rules v2\n");
    await runGenerate({ target: "codexcli", features: "rules", global: true, env });
    expect(await readFileContent(agentsPath)).toBe(
      "<!-- Generated by Rulesync -->\n# Generated rules v2\n<!-- End of Rulesync -->\n\n# My local note\n\n- keep me\n",
    );

    await removeFile(overviewPath);
    await runImport({ target: "codexcli", features: "rules", global: true, env });
    const imported = await readFileContent(
      join(homeDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
    );
    expect(imported).toContain("# Generated rules v2");
    expect(imported).not.toContain("keep me");
    expect(imported).not.toContain("Generated by Rulesync");
  });

  it("leaves a file whose end marker was deleted as it is and fails, with and without --check", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const env = { HOME_DIR: homeDir, NODE_ENV: "e2e" };
    await writeFileContent(
      join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ preserveUnmanagedRuleContent: true }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      "---\nroot: true\n---\n# Generated rules\n",
    );
    const agentsPath = join(homeDir, ".codex", "AGENTS.md");
    const original = "<!-- Generated by Rulesync -->\n# Generated rules\n\n# My local note\n";
    await writeFileContent(agentsPath, original);

    await expect(
      runGenerate({ target: "codexcli", features: "rules", global: true, check: true, env }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("no `<!-- End of Rulesync -->` line after it"),
    });
    await expect(
      runGenerate({ target: "codexcli", features: "rules", global: true, env }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("Refused to write 1 file(s), which stay out of date"),
    });
    expect(await readFileContent(agentsPath)).toBe(original);
  });

  it("leaves a file whose end marker is only quoted in a code block as it is and fails, with and without --check", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const env = { HOME_DIR: homeDir, NODE_ENV: "e2e" };
    await writeFileContent(
      join(projectDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH),
      JSON.stringify({ preserveUnmanagedRuleContent: true }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
      "---\nroot: true\n---\n# Generated rules v2\n",
    );
    const agentsPath = join(homeDir, ".codex", "AGENTS.md");
    // The end marker was deleted by hand; the note below quotes one.
    const original =
      "<!-- Generated by Rulesync -->\n# Generated rules\n\n# My local note\n\n```md\n<!-- End of Rulesync -->\n```\n\n- keep me\n";
    await writeFileContent(agentsPath, original);
    const refusal =
      "(line 1) but no `<!-- End of Rulesync -->` line after it outside code blocks (the one on line 7 is inside a code block)";

    await expect(
      runGenerate({ target: "codexcli", features: "rules", global: true, check: true, env }),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(refusal) });
    expect(await readFileContent(agentsPath)).toBe(original);
    // A dry run, generate twice, then with --delete: the same refusal each
    // time, and the file never changes.
    const generate = (mode: { dryRun?: boolean; deleteFiles?: boolean } = {}) =>
      runGenerate({ target: "codexcli", features: "rules", global: true, env, ...mode });
    expect((await generate({ dryRun: true })).stderr).toContain(refusal);
    expect(await readFileContent(agentsPath)).toBe(original);
    for (const mode of [{}, {}, { deleteFiles: true }]) {
      await expect(generate(mode)).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(refusal),
      });
      expect(await readFileContent(agentsPath)).toBe(original);
    }

    // With the end marker back in place the file is written, and the quoted
    // marker below it stays the user's.
    await writeFileContent(
      agentsPath,
      original.replace("\n\n# My local note", "\n<!-- End of Rulesync -->\n\n# My local note"),
    );
    const expected =
      "<!-- Generated by Rulesync -->\n# Generated rules v2\n<!-- End of Rulesync -->\n\n# My local note\n\n```md\n<!-- End of Rulesync -->\n```\n\n- keep me\n";
    for (const deleteFiles of [false, false, true]) {
      await runGenerate({ target: "codexcli", features: "rules", global: true, env, deleteFiles });
      expect(await readFileContent(agentsPath)).toBe(expected);
    }
    await runGenerate({ target: "codexcli", features: "rules", global: true, check: true, env });
  });
});
