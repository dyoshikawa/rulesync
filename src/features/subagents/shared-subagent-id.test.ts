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
    { toolTarget: "vibe", id: "a_b" },
    { toolTarget: "roo", id: "a-b" },
    { toolTarget: "zoocode", id: "a-b" },
    { toolTarget: "bob", id: "a-b" },
    { toolTarget: "hermesagent", id: "/rulesync-subagent-a-b" },
    { toolTarget: "amp", id: "a_b_subagent" },
    { toolTarget: "codewhale", id: "a_b" },
  ] as const;

  it.each(targets)(
    "should warn naming both source files for $toolTarget",
    async ({ toolTarget, id }) => {
      const { warnings } = await convert({ toolTarget, names: ["a b", "a_b", "other"] });

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('"a b.md"');
      expect(warnings[0]).toContain('"a_b.md"');
      expect(warnings[0]).toContain(id);
    },
  );

  it.each(targets.filter(({ toolTarget }) => toolTarget !== "amp"))(
    "should warn once naming every file for $toolTarget",
    async ({ toolTarget }) => {
      const { warnings } = await convert({ toolTarget, names: ["a b", "a_b", "a+b", "other"] });

      expect(warnings).toEqual([expect.stringContaining('"a b.md", "a_b.md" and "a+b.md"')]);
    },
  );

  it.each([
    { toolTarget: "vibe", text: 'keeps only the prompt of "a+b.md"' },
    { toolTarget: "roo", text: 'only "a+b.md" is written' },
  ] as const)("should name the file that $toolTarget writes last", async ({ toolTarget, text }) => {
    const { files, warnings } = await convert({ toolTarget, names: ["a b", "a_b", "a+b"] });

    expect(warnings).toEqual([expect.stringContaining(text)]);
    expect(files.at(-1)?.getFileContent()).toContain("Body of a+b.");
  });

  it.each(targets)("should not warn about distinct ids for $toolTarget", async ({ toolTarget }) => {
    const { warnings } = await convert({ toolTarget, names: ["a b", "ab", "検証", "設計"] });
    expect(warnings).toEqual([]);
  });

  it("should warn about Codewhale ids that differ only in case", async () => {
    const { warnings } = await convert({ toolTarget: "codewhale", names: ["A b", "a_b"] });
    expect(warnings).toEqual([expect.stringContaining('"A b.md" and "a_b.md"')]);
  });

  it("should warn about Vibe prompt files that differ only in case", async () => {
    const { files, warnings } = await convert({ toolTarget: "vibe", names: ["A b", "a_b"] });
    expect(files.map((file) => file.getRelativeFilePath())).toEqual(
      expect.arrayContaining(["A_b.md", "a_b.md"]),
    );
    expect(warnings).toEqual([
      expect.stringMatching(/"A b\.md" and "a_b\.md" .*only in case\. On macOS and Windows/),
    ]);
  });

  it("should not limit the Vibe warning to macOS and Windows for one and the same name", async () => {
    const { warnings } = await convert({ toolTarget: "vibe", names: ["a b", "a_b"] });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain("macOS");
  });

  it("should warn about Vibe prompt files that are equal and ones that differ in case", async () => {
    const { warnings } = await convert({ toolTarget: "vibe", names: ["a b", "a_b", "A_b"] });
    expect(warnings).toEqual([
      expect.stringContaining('Subagents "a b.md" and "a_b.md" share'),
      expect.stringContaining('"a b.md", "a_b.md" and "A_b.md" have names that differ only'),
    ]);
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
