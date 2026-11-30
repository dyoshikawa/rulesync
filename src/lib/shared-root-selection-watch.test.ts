import { resolve } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../constants/rulesync-paths.js";
import { CodexcliRule } from "../features/rules/codexcli-rule.js";
import { OpenCodeRule } from "../features/rules/opencode-rule.js";
import { RulesyncRule } from "../features/rules/rulesync-rule.js";
import { ToolRule } from "../features/rules/tool-rule.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { createSharedRootSelectionWatch } from "./shared-root-selection-watch.js";

const outputRoot = resolve("out");

function rootRule(Rule: typeof CodexcliRule | typeof OpenCodeRule): ToolRule {
  return new Rule({
    outputRoot,
    relativeDirPath: ".",
    relativeFilePath: "AGENTS.md",
    fileContent: "# Root\n",
    root: true,
    validate: false,
  });
}

function nonRootRule(): ToolRule {
  return new OpenCodeRule({
    outputRoot,
    relativeDirPath: ".opencode/memories",
    relativeFilePath: "style.md",
    fileContent: "# Style\n",
    root: false,
    validate: false,
  });
}

function rule(relativeFilePath: string): RulesyncRule {
  return new RulesyncRule({
    outputRoot,
    relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
    relativeFilePath,
    frontmatter: { targets: ["*"] },
    body: `# ${relativeFilePath}`,
    validate: false,
  });
}

describe("createSharedRootSelectionWatch", () => {
  it("should warn once when targets sharing a root file resolve different include selections", () => {
    const logger = createMockLogger();
    const watch = createSharedRootSelectionWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      hasInclude: true,
      rulesyncFiles: [rule("overview.md")],
      toolFiles: [rootRule(CodexcliRule)],
    });
    watch.observe({
      toolTarget: "opencode",
      hasInclude: false,
      rulesyncFiles: [rule("overview.md"), rule("style.md")],
      toolFiles: [rootRule(OpenCodeRule), nonRootRule()],
    });
    expect(logger.warn).not.toHaveBeenCalled();

    watch.report();

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = String(logger.warn.mock.calls[0]?.[0]);
    expect(message).toContain("Targets 'codexcli', 'opencode' write out/AGENTS.md");
    expect(message).toContain("'opencode' wins as the last target in config order");
  });

  it("should stay quiet when the selections match", () => {
    const logger = createMockLogger();
    const watch = createSharedRootSelectionWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      hasInclude: true,
      rulesyncFiles: [rule("style.md"), rule("overview.md")],
      toolFiles: [rootRule(CodexcliRule)],
    });
    watch.observe({
      toolTarget: "opencode",
      hasInclude: false,
      rulesyncFiles: [rule("overview.md"), rule("style.md")],
      toolFiles: [rootRule(OpenCodeRule)],
    });
    watch.report();

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should stay quiet when no target sharing the file sets include", () => {
    const logger = createMockLogger();
    const watch = createSharedRootSelectionWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      hasInclude: false,
      rulesyncFiles: [rule("overview.md")],
      toolFiles: [rootRule(CodexcliRule)],
    });
    watch.observe({
      toolTarget: "opencode",
      hasInclude: false,
      rulesyncFiles: [rule("overview.md"), rule("style.md")],
      toolFiles: [rootRule(OpenCodeRule)],
    });
    watch.report();

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should stay quiet when only one target writes the file", () => {
    const logger = createMockLogger();
    const watch = createSharedRootSelectionWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      hasInclude: true,
      rulesyncFiles: [rule("overview.md")],
      toolFiles: [rootRule(CodexcliRule)],
    });
    watch.observe({
      toolTarget: "opencode",
      hasInclude: false,
      rulesyncFiles: [rule("overview.md"), rule("style.md")],
      toolFiles: [
        new OpenCodeRule({
          outputRoot: resolve("other"),
          relativeDirPath: ".",
          relativeFilePath: "AGENTS.md",
          fileContent: "# Root\n",
          root: true,
          validate: false,
        }),
      ],
    });
    watch.report();

    expect(logger.warn).not.toHaveBeenCalled();
  });
});
