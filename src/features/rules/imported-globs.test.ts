import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { fallbackLogger } from "../../utils/logger.js";
import { AiassistantRule } from "./aiassistant-rule.js";
import { AntigravityCliRule } from "./antigravity-cli-rule.js";
import { AntigravityIdeRule } from "./antigravity-ide-rule.js";
import { CodebuddyRule } from "./codebuddy-rule.js";
import { CopilotRule } from "./copilot-rule.js";
import { CursorRule } from "./cursor-rule.js";
import { DevinRule } from "./devin-rule.js";
import { QoderRule } from "./qoder-rule.js";
import { TraeRule } from "./trae-rule.js";

describe("importing a glob text without a glob", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  it.each([
    {
      tool: "Copilot",
      rule: CopilotRule,
      path: ".github/instructions/a.instructions.md",
      field: "applyTo",
    },
    { tool: "Cursor", rule: CursorRule, path: ".cursor/rules/a.mdc", field: "globs" },
    { tool: "Trae", rule: TraeRule, path: ".trae/rules/a.md", field: "globs" },
    { tool: "CodeBuddy", rule: CodebuddyRule, path: ".codebuddy/rules/a.md", field: "paths" },
    { tool: "Qoder", rule: QoderRule, path: ".qoder/rules/a.md", field: "glob" },
    { tool: "Qoder", rule: QoderRule, path: ".qoder/rules/b.md", field: "paths" },
    {
      tool: "Antigravity",
      rule: AntigravityIdeRule,
      path: ".agents/rules/a.md",
      field: "globs",
      extra: "trigger: glob\n",
    },
    {
      tool: "Antigravity",
      rule: AntigravityCliRule,
      path: ".agents/rules/b.md",
      field: "globs",
      extra: "trigger: glob\n",
    },
    {
      tool: "Devin",
      rule: DevinRule,
      path: ".devin/rules/a.md",
      field: "globs",
      extra: "trigger: glob\n",
    },
  ])("warns for $tool ($path)", async ({ tool, rule, path, field, extra = "" }) => {
    const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
    const importRule = async (value: string) => {
      await writeFileContent(join(testDir, path), `---\n${extra}${field}: "${value}"\n---\nBody\n`);
      const relativeFilePath = path.slice(path.lastIndexOf("/") + 1);
      (await rule.fromFile({ outputRoot: testDir, relativeFilePath })).toRulesyncRule();
    };

    await importRule("src/**");
    await importRule("");
    expect(warnSpy).not.toHaveBeenCalled();

    await importRule(" , ");
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        `The ${field} value " , " in "${path}" contains no glob, so the ${tool} rule`,
      ),
    );
  });

  it.each([
    { rule: DevinRule, path: ".devin/rules/a.md", mode: "trigger: manual", globs: "src/**" },
    { rule: DevinRule, path: ".devin/rules/a.md", mode: "trigger: manual", globs: "," },
    { rule: DevinRule, path: ".devin/rules/a.md", mode: "trigger: always_on", globs: "," },
    {
      rule: AntigravityIdeRule,
      path: ".agents/rules/a.md",
      mode: "trigger: always_on",
      globs: ",",
    },
    {
      rule: AntigravityCliRule,
      path: ".agents/rules/b.md",
      mode: "trigger: always_on",
      globs: ",",
    },
    { rule: DevinRule, path: ".devin/rules/a.md", mode: "trigger: model_decision", globs: "a/**" },
    {
      rule: AntigravityIdeRule,
      path: ".agents/rules/a.md",
      mode: "trigger: manual",
      globs: "a/**",
    },
    {
      rule: AntigravityCliRule,
      path: ".agents/rules/b.md",
      mode: "trigger: manual",
      globs: "a/**",
    },
    { rule: CursorRule, path: ".cursor/rules/a.mdc", mode: "alwaysApply: true", globs: "," },
    { rule: TraeRule, path: ".trae/rules/a.md", mode: "alwaysApply: true", globs: "," },
  ])("does not warn for $path with $mode and globs $globs", async ({ rule, path, mode, globs }) => {
    const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
    await writeFileContent(join(testDir, path), `---\n${mode}\nglobs: "${globs}"\n---\nBody\n`);
    const relativeFilePath = path.slice(path.lastIndexOf("/") + 1);
    (await rule.fromFile({ outputRoot: testDir, relativeFilePath })).toRulesyncRule();

    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("contains no glob"));
  });

  it("warns for AI Assistant when apply is 'by file patterns' and patterns holds only separators", async () => {
    const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
    const importAiassistantRule = async (fileName: string, header: string) => {
      await writeFileContent(
        join(testDir, ".aiassistant", "rules", fileName),
        `---\n${header}\n---\nBody\n`,
      );
      return (
        await AiassistantRule.fromFile({ outputRoot: testDir, relativeFilePath: fileName })
      ).toRulesyncRule();
    };

    await importAiassistantRule("valid.md", "apply: by file patterns\npatterns: *.kt");
    await importAiassistantRule("blank.md", "apply: by file patterns\npatterns:");
    await importAiassistantRule("missing.md", "apply: by file patterns");
    await importAiassistantRule("always.md", "apply: always\npatterns: ,");
    await importAiassistantRule("manual.md", "apply: manually\npatterns: ,");
    await importAiassistantRule("model.md", "apply: by model decision\npatterns: ,");
    await importAiassistantRule("off.md", "apply: off\npatterns: ,");
    expect(warnSpy).not.toHaveBeenCalled();

    const imported = await importAiassistantRule(
      "comma.md",
      "apply: by file patterns\npatterns: ,",
    );
    expect(imported.getFrontmatter()).toMatchObject({
      globs: [],
      aiassistant: { apply: "by file patterns" },
    });
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        `The patterns value "," in ".aiassistant/rules/comma.md" contains no glob, so the AI Assistant rule`,
      ),
    );
  });
});
