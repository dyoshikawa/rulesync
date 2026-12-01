import { join, resolve } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { CodexcliRule } from "../features/rules/codexcli-rule.js";
import { PiRule } from "../features/rules/pi-rule.js";
import { ToolRule } from "../features/rules/tool-rule.js";
import { ZoocodeRule } from "../features/rules/zoocode-rule.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { createFoldRootOverwriteWatch } from "./fold-root-overwrite-watch.js";

const ROOT_ONLY = "# Root\n";
const FOLDED = "# Root\n\n# Style\n";

function rootRule({
  Rule,
  content,
  outputRoot = resolve("out"),
}: {
  Rule: typeof CodexcliRule | typeof PiRule | typeof ZoocodeRule;
  content: string;
  outputRoot?: string;
}): ToolRule {
  return new Rule({
    outputRoot,
    relativeDirPath: ".",
    relativeFilePath: "AGENTS.md",
    fileContent: content,
    root: true,
    validate: false,
  });
}

describe("createFoldRootOverwriteWatch", () => {
  it("should warn when a modular target overwrites the file a fold target folded into", () => {
    const logger = createMockLogger();
    const watch = createFoldRootOverwriteWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      toolFiles: [rootRule({ Rule: CodexcliRule, content: FOLDED })],
    });
    watch.observe({
      toolTarget: "zoocode",
      toolFiles: [rootRule({ Rule: ZoocodeRule, content: ROOT_ONLY })],
    });
    expect(logger.warn).not.toHaveBeenCalled();

    watch.report();

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = String(logger.warn.mock.calls[0]?.[0]);
    expect(message).toContain("Target 'zoocode' overwrites out/AGENTS.md");
    expect(message).toContain("list 'codexcli' after 'zoocode'");
  });

  it("should skip a file another warning already names", () => {
    const logger = createMockLogger();
    const watch = createFoldRootOverwriteWatch({ logger });

    const folded = rootRule({ Rule: CodexcliRule, content: FOLDED });
    watch.observe({ toolTarget: "codexcli", toolFiles: [folded] });
    watch.observe({
      toolTarget: "zoocode",
      toolFiles: [rootRule({ Rule: ZoocodeRule, content: ROOT_ONLY })],
    });
    const path = resolve(folded.getFilePath());
    const skipped: unknown[] = [];
    const warned = watch.report({
      skip: (params) => {
        skipped.push(params);
        return true;
      },
    });

    expect(logger.warn).not.toHaveBeenCalled();
    expect(warned.size).toBe(0);
    expect(skipped).toEqual([{ path, foldTarget: "codexcli" }]);
  });

  it("should return the paths it warned about", () => {
    const logger = createMockLogger();
    const watch = createFoldRootOverwriteWatch({ logger });

    const folded = rootRule({ Rule: CodexcliRule, content: FOLDED });
    watch.observe({ toolTarget: "codexcli", toolFiles: [folded] });
    watch.observe({
      toolTarget: "zoocode",
      toolFiles: [rootRule({ Rule: ZoocodeRule, content: ROOT_ONLY })],
    });

    expect([...watch.report({ skip: () => false })]).toEqual([resolve(folded.getFilePath())]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("should stay quiet when the fold target comes last", () => {
    const logger = createMockLogger();
    const watch = createFoldRootOverwriteWatch({ logger });

    watch.observe({
      toolTarget: "zoocode",
      toolFiles: [rootRule({ Rule: ZoocodeRule, content: ROOT_ONLY })],
    });
    watch.observe({
      toolTarget: "codexcli",
      toolFiles: [rootRule({ Rule: CodexcliRule, content: FOLDED })],
    });
    watch.report();

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should stay quiet when a later fold target wins the file back", () => {
    const logger = createMockLogger();
    const watch = createFoldRootOverwriteWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      toolFiles: [rootRule({ Rule: CodexcliRule, content: FOLDED })],
    });
    watch.observe({
      toolTarget: "zoocode",
      toolFiles: [rootRule({ Rule: ZoocodeRule, content: ROOT_ONLY })],
    });
    watch.observe({
      toolTarget: "pi",
      toolFiles: [rootRule({ Rule: PiRule, content: FOLDED })],
    });
    watch.report();

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should name the fold target whose content was on disk right before the overwrite", () => {
    const logger = createMockLogger();
    const watch = createFoldRootOverwriteWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      toolFiles: [rootRule({ Rule: CodexcliRule, content: FOLDED })],
    });
    watch.observe({
      toolTarget: "pi",
      toolFiles: [rootRule({ Rule: PiRule, content: FOLDED })],
    });
    watch.observe({
      toolTarget: "zoocode",
      toolFiles: [rootRule({ Rule: ZoocodeRule, content: ROOT_ONLY })],
    });
    watch.report();

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = String(logger.warn.mock.calls[0]?.[0]);
    expect(message).toContain(
      "'pi' folds every non-root rule (and any appended localRoot body) into",
    );
    expect(message).toContain("list 'pi' after 'zoocode'");
  });

  it("should skip a fold target that had nothing to add when naming the loser", () => {
    const logger = createMockLogger();
    const watch = createFoldRootOverwriteWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      toolFiles: [rootRule({ Rule: CodexcliRule, content: FOLDED })],
    });
    watch.observe({
      toolTarget: "pi",
      toolFiles: [rootRule({ Rule: PiRule, content: ROOT_ONLY })],
    });
    watch.observe({
      toolTarget: "zoocode",
      toolFiles: [rootRule({ Rule: ZoocodeRule, content: ROOT_ONLY })],
    });
    watch.report();

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(logger.warn.mock.calls[0]?.[0])).toContain("list 'codexcli' after 'zoocode'");
  });

  it("should treat the same output root as one file however it is spelled", () => {
    const logger = createMockLogger();
    const watch = createFoldRootOverwriteWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      toolFiles: [rootRule({ Rule: CodexcliRule, content: FOLDED, outputRoot: "out" })],
    });
    watch.observe({
      toolTarget: "zoocode",
      toolFiles: [rootRule({ Rule: ZoocodeRule, content: ROOT_ONLY, outputRoot: resolve("out") })],
    });
    watch.report();

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("should stay quiet when the overwrite carries the same content", () => {
    const logger = createMockLogger();
    const watch = createFoldRootOverwriteWatch({ logger });

    // A root rule with no non-root siblings folds into itself.
    watch.observe({
      toolTarget: "codexcli",
      toolFiles: [rootRule({ Rule: CodexcliRule, content: ROOT_ONLY })],
    });
    watch.observe({
      toolTarget: "zoocode",
      toolFiles: [rootRule({ Rule: ZoocodeRule, content: ROOT_ONLY })],
    });
    watch.report();

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should compare output roots separately", () => {
    const logger = createMockLogger();
    const watch = createFoldRootOverwriteWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      toolFiles: [rootRule({ Rule: CodexcliRule, content: FOLDED, outputRoot: resolve("a") })],
    });
    watch.observe({
      toolTarget: "zoocode",
      toolFiles: [rootRule({ Rule: ZoocodeRule, content: ROOT_ONLY, outputRoot: resolve("b") })],
    });
    watch.report();

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should ignore non-root rules and files that are not rules", () => {
    const logger = createMockLogger();
    const watch = createFoldRootOverwriteWatch({ logger });

    watch.observe({
      toolTarget: "codexcli",
      toolFiles: [rootRule({ Rule: CodexcliRule, content: FOLDED })],
    });
    watch.observe({
      toolTarget: "zoocode",
      toolFiles: [
        new ZoocodeRule({
          outputRoot: resolve("out"),
          relativeDirPath: join(".roo", "rules"),
          relativeFilePath: "style.md",
          fileContent: "# Style\n",
          root: false,
          validate: false,
        }),
      ],
    });
    watch.report();

    expect(logger.warn).not.toHaveBeenCalled();
  });
});
