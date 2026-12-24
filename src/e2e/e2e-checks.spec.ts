import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_CHECKS_RELATIVE_DIR_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { ChecksProcessor } from "../features/checks/checks-processor.js";
import { fileExists, readFileContent, removeFile, writeFileContent } from "../utils/file.js";
import { getHermesagentGlobalDir } from "../utils/hermesagent.js";
import { loadYaml } from "../utils/yaml.js";
import {
  assertGenerateMatrixCoversTargets,
  runGenerate,
  runImport,
  useGlobalTestDirectories,
  useTestDirectory,
} from "./e2e-helper.js";

const checksGenerateTargets = [
  {
    target: "amp",
    outputPath: join(".agents", "checks", "security.md"),
  },
  {
    // Augment Code Review reads one YAML guidelines file of named areas.
    target: "augmentcode",
    outputPath: join(".augment", "code_review_guidelines.yaml"),
  },
  {
    // Claude Code's Code Review and local `/code-review` read the root
    // REVIEW.md, the same file the kilo target writes.
    target: "claudecode",
    outputPath: "REVIEW.md",
  },
  {
    // Codex cloud review reads the marked `## Code Review Rules` section of
    // the root AGENTS.md, a file the rules feature writes.
    target: "codexcli",
    outputPath: "AGENTS.md",
  },
  {
    // Bugbot reads one aggregated instruction file rather than per-check files.
    target: "cursor",
    outputPath: join(".cursor", "BUGBOT.md"),
  },
  {
    // Factory's reviewer reads repository review guidelines from a skill.
    target: "factorydroid",
    outputPath: join(".factory", "skills", "review-guidelines", "SKILL.md"),
  },
  {
    // GitLab Duo Code Review Flow reads one YAML list of instruction groups.
    target: "gitlabduo",
    outputPath: join(".gitlab", "duo", "mr-review-instructions.yaml"),
  },
  {
    target: "hermesagent",
    outputPath: join(".hermes", "plugins", "rulesync-checks", "checks", "security.json"),
  },
  {
    // Kilo Code Reviews reads one plain-Markdown guidance file at the root.
    target: "kilo",
    outputPath: "REVIEW.md",
  },
  {
    // Kiro reviewer reads one YAML file of enforced rules at the root; both
    // Kiro targets write it.
    target: "kiro-cli",
    outputPath: "REVIEW_RULES.yaml",
  },
  {
    target: "kiro-ide",
    outputPath: "REVIEW_RULES.yaml",
  },
  {
    // Qwen Code's `/review` reads one plain-Markdown project rules file.
    target: "qwencode",
    outputPath: join(".qwen", "review-rules.md"),
  },
  {
    // Rovo Dev reads one plain-Markdown instruction file for code reviews.
    target: "rovodev",
    outputPath: join(".rovodev", ".review-agent.md"),
  },
  {
    // Takt's gates live in the shared config rather than in per-check files.
    target: "takt",
    outputPath: join(".takt", "config.yaml"),
  },
] as const;

const checksGlobalTargets = [
  {
    target: "amp",
    outputPath: join(".config", "amp", "checks", "security.md"),
  },
  {
    // Goose discovers user-wide checks in ~/.config/goose/checks/.
    target: "goose",
    outputPath: join(".config", "goose", "checks", "security.md"),
  },
  {
    target: "takt",
    outputPath: join(".takt", "config.yaml"),
  },
] as const;

describe("E2E: checks", () => {
  const { getTestDir } = useTestDirectory();

  it("generate matrix must cover every native checks tool target", () => {
    assertGenerateMatrixCoversTargets({
      processor: ChecksProcessor,
      testedTargets: checksGenerateTargets.map((e) => e.target),
    });
  });

  it.each(checksGenerateTargets)(
    "should generate $target checks",
    async ({ target, outputPath }) => {
      const testDir = getTestDir();

      const checkContent = `---
targets: ["*"]
description: "Flags security issues"
severity: high
tools: ["Read", "Grep"]
---
Look for injection vulnerabilities.
`;
      await writeFileContent(
        join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "security.md"),
        checkContent,
      );

      const homeDir = join(testDir, "home");
      await runGenerate({
        target,
        features: "checks",
        env: { HOME_DIR: homeDir },
      });

      const generatedContent = await readFileContent(join(testDir, outputPath));
      if (target === "augmentcode") {
        // One area per check, keyed by the source file basename.
        expect(generatedContent).toContain("areas:");
        expect(generatedContent).toContain("security:");
        expect(generatedContent).toContain("id: security");
        expect(generatedContent).toContain("severity: high");
        expect(generatedContent).toContain("Look for injection vulnerabilities.");
        return;
      }
      if (target === "gitlabduo") {
        // One instruction group per check, named after the source file basename.
        expect(generatedContent).toContain("instructions:");
        expect(generatedContent).toContain("name: security");
        expect(generatedContent).toContain("Look for injection vulnerabilities.");
        expect(generatedContent).not.toContain("severity");
        return;
      }
      if (target === "kiro-cli" || target === "kiro-ide") {
        // One custom rule per check; `severity: high` makes it blocking.
        expect(loadYaml(generatedContent)).toEqual({
          "custom-rules": [
            { id: "security", rule: "Look for injection vulnerabilities.", blocking: true },
          ],
        });
        return;
      }
      if (target === "codexcli") {
        // One ### group per check inside the marked Code Review Rules section.
        expect(generatedContent).toContain("<!-- Generated by Rulesync checks -->");
        expect(generatedContent).toContain("## Code Review Rules");
        expect(generatedContent).toContain("<!-- rulesync:check:security -->");
        expect(generatedContent).toContain("### security");
        expect(generatedContent).toContain("Look for injection vulnerabilities.");
        return;
      }
      if (target === "takt") {
        // One quality gate per check, in the shared config's owned block.
        expect(generatedContent).toContain("workflow_overrides:");
        expect(generatedContent).toContain("quality_gates:");
        expect(generatedContent).toContain("Look for injection vulnerabilities.");
        return;
      }
      if (
        target === "cursor" ||
        target === "rovodev" ||
        target === "factorydroid" ||
        target === "qwencode" ||
        target === "kilo" ||
        target === "claudecode"
      ) {
        // One marked-up section per check, keyed by the source file basename.
        expect(generatedContent).toContain("<!-- rulesync:check:security -->");
        expect(generatedContent).toContain("## security");
        expect(generatedContent).toContain("Look for injection vulnerabilities.");
        // Plain prose: neither file takes frontmatter.
        expect(generatedContent.startsWith("---")).toBe(false);
        return;
      }
      if (target === "amp") {
        // Amp requires the `name` field, derived from the source file basename.
        expect(generatedContent).toContain("name: security");
        expect(generatedContent).toContain("severity-default: high");
      } else {
        expect(JSON.parse(generatedContent)).toMatchObject({
          slug: "security",
          severity: "high",
          tools: ["Read", "Grep"],
        });
        const plugin = await readFileContent(
          join(testDir, ".hermes", "plugins", "rulesync-checks", "__init__.py"),
        );
        expect(plugin).toContain('ctx.register_hook("pre_verify", require_rulesync_checks)');
        expect(
          await readFileContent(join(homeDir, getHermesagentGlobalDir(), "config.yaml")),
        ).toContain("rulesync-checks");
        expect(await fileExists(join(homeDir, getHermesagentGlobalDir(), ".env"))).toBe(false);
      }
      expect(generatedContent).toContain("Look for injection vulnerabilities.");
    },
  );

  it("should round-trip rovodev checks through import", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".rovodev", ".review-agent.md"),
      "Prefer small, well-named functions.\n",
    );

    await runImport({ target: "rovodev", features: "checks" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "review-agent.md"),
    );
    expect(importedContent).toContain("Prefer small, well-named functions.");
  });

  it("should write, import and sweep a takt machine check", async () => {
    const testDir = getTestDir();
    const definitionPath = join(testDir, ".takt", "checks", "rulesync", "lint.yaml");
    const checkPath = join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "lint.md");

    await writeFileContent(
      checkPath,
      "---\ntargets: ['takt']\ntakt:\n  machine_check: true\n  command: ./scripts/lint.sh\n---\n",
    );

    await runGenerate({ target: "takt", features: "checks", deleteFiles: true });
    expect(loadYaml(await readFileContent(definitionPath))).toEqual({
      name: "rulesync/lint",
      executor: { type: "command", command: "./scripts/lint.sh" },
      applicability: {},
      defaults: { scope: "task_diff" },
    });
    expect(await readFileContent(join(testDir, ".takt", "config.yaml"))).toContain(
      "uses: rulesync/lint",
    );

    await removeFile(checkPath);
    await runImport({ target: "takt", features: "checks" });
    const imported = await readFileContent(checkPath);
    expect(imported).toContain("machine_check: true");
    expect(imported).toContain("command: ./scripts/lint.sh");

    // Back to a plain gate: --delete sweeps the definition nothing produces now.
    await writeFileContent(checkPath, "---\ntargets: ['takt']\n---\nLint passes.\n");
    await runGenerate({ target: "takt", features: "checks", deleteFiles: true });
    expect(await fileExists(definitionPath)).toBe(false);
    const config = await readFileContent(join(testDir, ".takt", "config.yaml"));
    expect(config).toContain("Lint passes.");
    expect(config).not.toContain("machine_checks");
  });

  it("should keep the codexcli review section across rules and checks generates", async () => {
    const testDir = getTestDir();
    const agentsMd = join(testDir, "AGENTS.md");

    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md"),
      "---\nroot: true\ntargets: ['*']\n---\n\n# Project rules\n",
    );
    await writeFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "sql.md"),
      "---\ntargets: ['codexcli']\n---\n\nFlag SQL built by string concatenation.\n",
    );

    // A full generate: checks writes the section, rules rewrites the file
    // around it.
    await runGenerate({ target: "codexcli", features: "rules,checks" });
    const full = await readFileContent(agentsMd);
    expect(full).toContain("# Project rules");
    expect(full).toContain("## Code Review Rules");
    expect(full).toContain("Flag SQL built by string concatenation.");

    // Neither feature alone, nor --check, sees drift or drops the other's part.
    await runGenerate({ target: "codexcli", features: "rules,checks", check: true });
    await runGenerate({ target: "codexcli", features: "rules" });
    expect(await readFileContent(agentsMd)).toBe(full);
    await runGenerate({ target: "codexcli", features: "checks" });
    expect(await readFileContent(agentsMd)).toBe(full);

    // Importing rules leaves the section out of the root rule.
    await runImport({ target: "codexcli", features: "rules" });
    const importedRule = await readFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md"),
    );
    expect(importedRule).toContain("# Project rules");
    expect(importedRule).not.toContain("Code Review Rules");

    // Removing the last check takes out the section, never the file.
    await removeFile(join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "sql.md"));
    await runGenerate({ target: "codexcli", features: "checks", deleteFiles: true });
    const afterRemoval = await readFileContent(agentsMd);
    expect(afterRemoval).toContain("# Project rules");
    expect(afterRemoval).not.toContain("Code Review Rules");
  });

  it("should round-trip codexcli checks through import", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, "AGENTS.md"),
      "# Rules\n\n<!-- Generated by Rulesync checks -->\n## Code Review Rules\n\n<!-- rulesync:check:sql -->\n### sql\n\nFlag SQL built by string concatenation.\n<!-- End of Rulesync checks -->\n",
    );

    await runImport({ target: "codexcli", features: "checks" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "sql.md"),
    );
    expect(importedContent).toContain("Flag SQL built by string concatenation.");
    expect(importedContent).not.toContain("# Rules");
  });

  it("should fail --check while malformed codexcli review section markers leave AGENTS.md unwritten", async () => {
    const testDir = getTestDir();
    const agentsMd = join(testDir, "AGENTS.md");
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md"),
      "---\nroot: true\ntargets: ['*']\n---\n\n# Project rules\n",
    );
    await writeFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "sql.md"),
      "---\ntargets: ['codexcli']\n---\n\nFlag SQL built by string concatenation.\n",
    );
    const original = "# Hand\n\n<!-- Generated by Rulesync checks -->\n\nPRECIOUS USER TEXT\n";
    await writeFileContent(agentsMd, original);

    for (const features of ["checks", "rules", "rules,checks"]) {
      await expect(
        runGenerate({ target: "codexcli", features, check: true, env: { NODE_ENV: "e2e" } }),
      ).rejects.toMatchObject({
        code: 1,
        // "the rule content of AGENTS.md" for the rules, "AGENTS.md" for checks.
        stderr: expect.stringContaining("AGENTS.md as it is"),
      });
    }
    // A dry run says the file is left unchanged instead of "up to date".
    const preview = await runGenerate({
      target: "codexcli",
      features: "rules,checks",
      dryRun: true,
      env: { NODE_ENV: "e2e" },
    });
    expect(`${preview.stdout}${preview.stderr}`).toContain(
      "Would refuse to write 1 file(s), which would stay out of date",
    );
    expect(preview.stdout).not.toContain("All files are up to date");
    // A plain run, with --delete too, leaves the file as it is and fails.
    await expect(
      runGenerate({ target: "codexcli", features: "rules,checks", deleteFiles: true }),
    ).rejects.toMatchObject({ code: 1 });
    expect(await readFileContent(agentsMd)).toBe(original);
  });

  it("should count a malformed AGENTS.md under each of two output roots on its own", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md"),
      "---\nroot: true\ntargets: ['*']\n---\n\n# Project rules\n",
    );
    await writeFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "sql.md"),
      "---\ntargets: ['codexcli']\n---\n\nFlag SQL built by string concatenation.\n",
    );
    const original = "# Hand\n\n<!-- Generated by Rulesync checks -->\n\nPRECIOUS USER TEXT\n";
    for (const root of ["a", "b"]) {
      await writeFileContent(join(testDir, root, "AGENTS.md"), original);
    }

    const preview = await runGenerate({
      target: "codexcli",
      features: "rules,checks",
      dryRun: true,
      outputRoots: "a,b",
      env: { NODE_ENV: "e2e" },
    });
    const output = `${preview.stdout}${preview.stderr}`;
    expect(output).toContain("Left a/AGENTS.md as it is");
    expect(output).toContain("Left b/AGENTS.md as it is");
    expect(output).toContain("Would refuse to write 2 file(s), which would stay out of date");
    for (const root of ["a", "b"]) {
      expect(await readFileContent(join(testDir, root, "AGENTS.md"))).toBe(original);
    }
  });

  it("should write a root rule that quotes the codexcli review section markers in a code block", async () => {
    const testDir = getTestDir();
    const agentsMd = join(testDir, "AGENTS.md");
    const rulePath = join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md");
    await writeFileContent(
      rulePath,
      "---\nroot: true\ntargets: ['*']\n---\n\n# Project rules\n\n```md\n<!-- Generated by Rulesync checks -->\n```\n",
    );

    // Without codexcli checks, and with them.
    await runGenerate({ target: "agentsmd", features: "rules" });
    expect(await readFileContent(agentsMd)).toContain(
      "```md\n<!-- Generated by Rulesync checks -->\n```",
    );
    await runGenerate({ target: "agentsmd", features: "rules", check: true });

    await writeFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "sql.md"),
      "---\ntargets: ['codexcli']\n---\n\nFlag SQL built by string concatenation.\n",
    );
    await runGenerate({ target: "codexcli", features: "rules,checks" });
    const full = await readFileContent(agentsMd);
    expect(full).toContain("```md\n<!-- Generated by Rulesync checks -->\n```");
    expect(full).toContain("Flag SQL built by string concatenation.");
    await runGenerate({ target: "codexcli", features: "rules,checks", check: true });

    // A marker line outside a code block is refused: the file is left as it
    // was, --delete keeps it, and the run fails with and without --check.
    await writeFileContent(
      rulePath,
      "---\nroot: true\ntargets: ['*']\n---\n\n# Project rules\n\n<!-- Generated by Rulesync checks -->\n",
    );
    await expect(
      runGenerate({ target: "codexcli", features: "rules", deleteFiles: true }),
    ).rejects.toMatchObject({ code: 1 });
    expect(await readFileContent(agentsMd)).toBe(full);
    await expect(
      runGenerate({ target: "codexcli", features: "rules", check: true }),
    ).rejects.toMatchObject({ code: 1 });

    // The same before AGENTS.md exists, for a stray marker line and for a
    // complete section written into the rule: no file is created, so a later
    // checks run cannot take the rule's lines for its section.
    for (const body of [
      "<!-- Generated by Rulesync checks -->\n",
      "<!-- Generated by Rulesync checks -->\n## Code Review Rules\n\nexample\n<!-- End of Rulesync checks -->\n",
    ]) {
      await removeFile(agentsMd);
      await writeFileContent(
        rulePath,
        `---\nroot: true\ntargets: ['*']\n---\n\n# Project rules\n\n${body}`,
      );
      await expect(runGenerate({ target: "agentsmd", features: "rules" })).rejects.toMatchObject({
        code: 1,
      });
      expect(await fileExists(agentsMd)).toBe(false);
      await expect(
        runGenerate({ target: "agentsmd", features: "rules", check: true }),
      ).rejects.toMatchObject({ code: 1 });
    }
  });

  it("should say a refused root rule was not written when checks just created AGENTS.md", async () => {
    const testDir = getTestDir();
    const agentsMd = join(testDir, "AGENTS.md");
    await writeFileContent(
      join(testDir, RULESYNC_RULES_RELATIVE_DIR_PATH, "overview.md"),
      "---\nroot: true\ntargets: ['*']\n---\n\n# Project rules\n\n<!-- Generated by Rulesync checks -->\n",
    );
    await writeFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "sql.md"),
      "---\ntargets: ['codexcli']\n---\n\nFlag SQL built by string concatenation.\n",
    );
    const notWritten = "Did not write the rule content of AGENTS.md: a root rule holds";

    // Checks runs first and creates AGENTS.md with its section alone, so the
    // rules have no content there to leave as it is: in a preview, and in a
    // real run, the first time and again.
    const preview = await runGenerate({
      target: "codexcli",
      features: "rules,checks",
      dryRun: true,
      env: { NODE_ENV: "e2e" },
    });
    expect(`${preview.stdout}${preview.stderr}`).toContain(notWritten);
    expect(await fileExists(agentsMd)).toBe(false);
    for (let run = 0; run < 2; run++) {
      const failure: unknown = await runGenerate({
        target: "codexcli",
        features: "rules,checks",
        env: { NODE_ENV: "e2e" },
      }).catch((error: unknown) => error);
      expect(failure).toMatchObject({
        code: 1,
        stderr: expect.stringContaining("Refused to write 1 file(s), which stay out of date"),
      });
      expect(failure).toMatchObject({ stderr: expect.stringContaining(notWritten) });
      expect(failure).not.toMatchObject({
        stderr: expect.stringContaining("Left the rule content of AGENTS.md"),
      });
      const written = await readFileContent(agentsMd);
      expect(written).toContain("Flag SQL built by string concatenation.");
      expect(written).not.toContain("# Project rules");
    }
    await expect(
      runGenerate({
        target: "codexcli",
        features: "rules,checks",
        check: true,
        env: { NODE_ENV: "e2e" },
      }),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(notWritten) });
  });

  it("should round-trip claudecode checks through import", async () => {
    const testDir = getTestDir();

    await writeFileContent(join(testDir, "REVIEW.md"), "Prefer small, well-named functions.\n");

    await runImport({ target: "claudecode", features: "checks" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "review.md"),
    );
    expect(importedContent).toContain("Prefer small, well-named functions.");
  });

  it("should write one shared REVIEW.md for claudecode and kilo", async () => {
    const testDir = getTestDir();

    // A check aimed at kilo only still lands in the file both tools read.
    await writeFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "naming.md"),
      `---
targets: ["kilo"]
---

Enforce kebab-case file names.
`,
    );

    await runGenerate({ target: "claudecode,kilo", features: "checks", deleteFiles: true });
    const first = await readFileContent(join(testDir, "REVIEW.md"));
    expect(first).toContain("<!-- rulesync:check:naming -->");
    expect(first).toContain("Enforce kebab-case file names.");

    await runGenerate({ target: "claudecode", features: "checks", deleteFiles: true });
    expect(await readFileContent(join(testDir, "REVIEW.md"))).toBe(first);
  });

  it("should round-trip qwencode checks through import", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".qwen", "review-rules.md"),
      "Prefer small, well-named functions.\n",
    );

    await runImport({ target: "qwencode", features: "checks" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "review-rules.md"),
    );
    expect(importedContent).toContain("Prefer small, well-named functions.");
  });

  it("should round-trip gitlabduo checks through import", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".gitlab", "duo", "mr-review-instructions.yaml"),
      "instructions:\n  - name: Ruby Style Guide\n    fileFilters:\n      - '*.rb'\n    instructions: |\n      Use Ruby style.\n",
    );

    await runImport({ target: "gitlabduo", features: "checks" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "ruby-style-guide.md"),
    );
    expect(importedContent).toContain("name: Ruby Style Guide");
    expect(importedContent).toContain("Use Ruby style.");
  });

  it("should round-trip kiro-cli checks through import", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, "REVIEW_RULES.yaml"),
      "custom-rules:\n  - id: no-sql-concat\n    rule: Build SQL with parameters.\n    blocking: true\n    file-patterns: ['src/**/*.ts']\n",
    );

    await runImport({ target: "kiro-cli", features: "checks" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "no-sql-concat.md"),
    );
    expect(importedContent).toContain("id: no-sql-concat");
    expect(importedContent).toContain("blocking: true");
    expect(importedContent).toContain("Build SQL with parameters.");
  });

  it("should round-trip factorydroid checks through import", async () => {
    const testDir = getTestDir();

    // A `review-guidelines` skill someone wrote by hand: Factory reads the path
    // as a skill, so the file may carry skill frontmatter the checks feature
    // never writes. It must not survive into the check.
    await writeFileContent(
      join(testDir, ".factory", "skills", "review-guidelines", "SKILL.md"),
      "---\nname: review-guidelines\ndescription: Ours\n---\n\nCheck Prisma query performance.\n",
    );

    await runImport({ target: "factorydroid", features: "checks" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "review-guidelines.md"),
    );
    expect(importedContent).toContain("Check Prisma query performance.");
    expect(importedContent).not.toContain("name:");
  });

  it("should round-trip checks through import", async () => {
    const testDir = getTestDir();

    const ampCheckContent = `---
name: security
description: Flags security issues
severity-default: critical
---
Look for injection vulnerabilities.
`;
    await writeFileContent(join(testDir, ".agents", "checks", "security.md"), ampCheckContent);

    await runImport({ target: "amp", features: "checks" });

    const importedContent = await readFileContent(
      join(testDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "security.md"),
    );
    // `severity-default` maps back to the generic `severity` field, and the
    // Amp-required `name` field is dropped (re-derived from the basename).
    expect(importedContent).toContain("severity: critical");
    expect(importedContent).not.toContain("name:");
    expect(importedContent).toContain("Look for injection vulnerabilities.");
  });
});

describe("E2E: checks (global mode)", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("global matrix must cover every native global checks tool target", () => {
    assertGenerateMatrixCoversTargets({
      processor: ChecksProcessor,
      testedTargets: checksGlobalTargets.map((e) => e.target),
      global: true,
    });
  });

  it.each(checksGlobalTargets)(
    "should generate $target checks in home directory",
    async ({ target, outputPath }) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();

      const checkContent = `---
targets: ["*"]
description: "Flags security issues"
severity: high
---
Look for injection vulnerabilities.
`;
      await writeFileContent(
        join(projectDir, RULESYNC_CHECKS_RELATIVE_DIR_PATH, "security.md"),
        checkContent,
      );

      await runGenerate({
        target,
        features: "checks",
        global: true,
        env: { HOME_DIR: homeDir },
      });

      const generatedContent = await readFileContent(join(homeDir, outputPath));
      if (target === "takt") {
        expect(generatedContent).toContain("workflow_overrides:");
      } else {
        expect(generatedContent).toContain("name: security");
      }
      expect(generatedContent).toContain("Look for injection vulnerabilities.");
    },
  );
});
