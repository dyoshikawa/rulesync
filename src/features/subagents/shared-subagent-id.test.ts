import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";
import { SubagentsProcessor } from "./subagents-processor.js";

describe("subagents that get one id", () => {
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

  const convert = async ({
    toolTarget,
    names,
    sections = {},
  }: {
    toolTarget: ToolTarget;
    names: string[];
    sections?: Record<string, Record<string, unknown>>;
  }) => {
    const logger = createMockLogger();
    const files = await new SubagentsProcessor({
      outputRoot: testDir,
      toolTarget,
      logger,
    }).convertRulesyncFilesToToolFiles(
      names.map(
        (name) =>
          new RulesyncSubagent({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
            relativeFilePath: `${name}.md`,
            frontmatter: {
              targets: ["*"],
              name,
              amp: { model: "openai/gpt-5.5" },
              ...sections[name],
            },
            body: `Body of ${name}.`,
          }),
      ),
    );
    return { files, warnings: logger.warn.mock.calls.map(([message]) => String(message)) };
  };

  const targets = [
    { toolTarget: "vibe", extension: "md", id: "a_b" },
    { toolTarget: "roo", extension: "md", id: "a-b" },
    { toolTarget: "zoocode", extension: "md", id: "a-b" },
    { toolTarget: "bob", extension: "md", id: "a-b" },
    { toolTarget: "hermesagent", extension: "md", id: "/rulesync-subagent-a-b" },
    { toolTarget: "amp", extension: "md", id: "a_b_subagent" },
    { toolTarget: "codewhale", extension: "toml", id: "a_b" },
  ] as const;

  it.each(targets)(
    "should warn naming both files for $toolTarget",
    async ({ toolTarget, extension, id }) => {
      const { warnings } = await convert({ toolTarget, names: ["a b", "a_b", "other"] });

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`"a b.${extension}"`);
      expect(warnings[0]).toContain(`"a_b.${extension}"`);
      expect(warnings[0]).toContain(id);
    },
  );

  it.each(targets)("should not warn about distinct ids for $toolTarget", async ({ toolTarget }) => {
    const { warnings } = await convert({ toolTarget, names: ["a b", "ab", "検証", "設計"] });
    expect(warnings).toEqual([]);
  });

  it("should warn about Codewhale ids that differ only in case", async () => {
    const { warnings } = await convert({ toolTarget: "codewhale", names: ["A b", "a_b"] });
    expect(warnings).toEqual([expect.stringContaining('"A b.toml" and "a_b.toml"')]);
  });

  it("should warn about two Hermes Agent spec files with one command", async () => {
    const { files, warnings } = await convert({ toolTarget: "hermesagent", names: ["a-b", "a_b"] });
    expect(files.map((file) => file.getRelativeFilePath())).toEqual(
      expect.arrayContaining(["a-b.json", "a_b.json"]),
    );
    expect(warnings).toEqual([expect.stringContaining('"a-b.md" and "a_b.md"')]);
  });

  it("should let an explicit Roo slug keep both subagents", async () => {
    const { warnings } = await convert({
      toolTarget: "roo",
      names: ["a b", "a_b"],
      sections: { a_b: { roo: { slug: "a-b-2" } } },
    });
    expect(warnings).toEqual([]);
  });
});
