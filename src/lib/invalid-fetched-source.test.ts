import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Config, type ConfigParams } from "../config/config.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { fileExists, removeFile, writeFileContent } from "../utils/file.js";
import { generate, type GenerateResult } from "./generate.js";

const CASES = [
  {
    feature: "rules",
    bad: "description: [a, b]",
    output: (name: string) => join(".claude", "rules", `${name}.md`),
  },
  {
    feature: "commands",
    bad: "targets: 5",
    output: (name: string) => join(".claude", "commands", `${name}.md`),
  },
  {
    feature: "subagents",
    bad: "description: 5",
    output: (name: string) => join(".claude", "agents", `${name}.md`),
  },
  {
    feature: "skills",
    bad: "description: [a",
    output: (name: string) => join(".claude", "skills", name, "SKILL.md"),
  },
] as const;

describe("a fetched source with invalid content", () => {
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

  const run = async (
    params: Partial<ConfigParams>,
  ): Promise<{ warnings: string[]; result: GenerateResult }> => {
    const logger = createMockLogger();
    const result = await generate({
      config: new Config({
        targets: ["claudecode"],
        outputRoots: [testDir],
        inputRoots: [join(testDir, ".rulesync")],
        verbose: false,
        delete: true,
        ...params,
      }),
      logger,
    });
    expect(logger.error).not.toHaveBeenCalled();
    return {
      result,
      warnings: vi.mocked(logger.warn).mock.calls.map(([message]) => String(message)),
    };
  };
  const sourcePath = ({
    feature,
    name,
    fetched = true,
  }: {
    feature: string;
    name: string;
    fetched?: boolean;
  }): string =>
    join(
      testDir,
      ".rulesync",
      feature,
      fetched ? ".curated" : "",
      feature === "skills" ? join(name, "SKILL.md") : `${name}.md`,
    );
  const content = (extra: string): string => `---\n${extra}\n---\nBody\n`;
  const valid = (name: string): string => content(`name: ${name}\ndescription: Fine`);
  const exists = async (path: string) => await fileExists(join(testDir, path));

  it.each(CASES)("leaves out one of $feature and keeps its output", async (testCase) => {
    const { feature, bad, output } = testCase;
    for (const name of ["bad", "good"]) {
      await writeFileContent(sourcePath({ feature, name }), valid(name));
    }
    await run({ features: [feature] });
    expect(await exists(output("bad"))).toBe(true);

    await writeFileContent(sourcePath({ feature, name: "bad" }), content(`name: bad\n${bad}`));
    await writeFileContent(sourcePath({ feature, name: "new" }), valid("new"));
    const { warnings, result } = await run({ features: [feature] });

    expect(warnings).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^Skipped source-installed ${feature.slice(0, -1)} ".rulesync/${feature}/.curated/bad`,
        ),
      ),
    );
    expect(result.sourceLoadFailed ?? false).toBe(false);
    for (const name of ["bad", "good", "new"]) {
      expect([name, await exists(output(name))]).toEqual([name, true]);
    }

    // Once the file is really gone, so is its output.
    await removeFile(sourcePath({ feature, name: "bad" }));
    if (feature !== "skills") {
      await run({ features: [feature] });
      expect(await exists(output("bad"))).toBe(false);
    }
  });

  it.each(["rules", "commands", "skills"] as const)(
    "leaves out fetched %s without frontmatter",
    async (feature) => {
      await writeFileContent(sourcePath({ feature, name: "bad" }), "Just a document\n");
      const { warnings } = await run({ features: [feature] });
      expect(warnings).toContainEqual(expect.stringContaining("Missing frontmatter"));
    },
  );

  it("does not hold back the sweep for a document fetched with the subagents", async () => {
    const [, , { output }] = CASES;
    await writeFileContent(sourcePath({ feature: "subagents", name: "README" }), "A document\n");
    await writeFileContent(sourcePath({ feature: "subagents", name: "good" }), valid("good"));
    await writeFileContent(join(testDir, output("stale")), valid("stale"));

    await run({ features: ["subagents"] });

    expect(await exists(output("good"))).toBe(true);
    expect(await exists(output("stale"))).toBe(false);
  });

  it("accepts a left-out rule that the include option names", async () => {
    await writeFileContent(
      sourcePath({ feature: "rules", name: "bad" }),
      content("description: 5"),
    );
    await writeFileContent(sourcePath({ feature: "rules", name: "good" }), valid("good"));
    const features = { rules: { include: ["bad", "good"] } };

    const { warnings } = await run({
      targets: { claudecode: features },
      features: undefined,
    });

    expect(warnings).toContainEqual(expect.stringContaining("Skipped source-installed rule"));
    expect(await exists(join(".claude", "rules", "good.md"))).toBe(true);
  });

  it.each(["rules", "commands", "skills"] as const)("still fails for local %s", async (feature) => {
    await writeFileContent(
      sourcePath({ feature, name: "bad", fetched: false }),
      content("name: bad\ndescription: 5"),
    );
    await expect(run({ features: [feature] })).rejects.toThrow("Invalid frontmatter");
  });
});
