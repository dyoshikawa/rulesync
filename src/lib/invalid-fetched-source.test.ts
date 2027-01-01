import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Config, type ConfigParams } from "../config/config.js";
import { CLINE_COMMANDS_DIR_PATH, CLINERULES_DIR } from "../constants/cline-paths.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { fileExists, readFileContent, removeFile, writeFileContent } from "../utils/file.js";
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

  it("is not deleted by the sweep of another feature", async () => {
    const config = { targets: ["cline"], features: ["rules", "commands"] } as const;
    const params = { targets: [...config.targets], features: [...config.features] };
    const root = content("root: true");
    await writeFileContent(sourcePath({ feature: "rules", name: "r", fetched: false }), root);
    await writeFileContent(sourcePath({ feature: "commands", name: "c" }), valid("c"));
    const output = join(".clinerules", "workflows", "c.md");
    await run(params);
    expect(await exists(output)).toBe(true);
    await writeFileContent(
      sourcePath({ feature: "commands", name: "c" }),
      content("description: [a"),
    );

    for (const preview of [{ dryRun: true }, { check: true }, {}]) {
      const { result } = await run({ ...params, ...preview });
      expect([preview, result.hasDiff]).toEqual([preview, false]);
      expect(Object.values(result.deletedPathsByFeature ?? {}).flat()).toEqual([]);
      expect(await exists(output)).toBe(true);
    }
  });

  it("removes a deleted Cline command while a fetched rule is broken", async () => {
    const config = {
      targets: ["cline", "cursor"],
      features: ["rules", "commands"],
    } satisfies Partial<ConfigParams>;
    const rule = sourcePath({ feature: "rules", name: "workflows/c" });
    const command = sourcePath({ feature: "commands", name: "c", fetched: false });
    const workflow = join(CLINE_COMMANDS_DIR_PATH, "c.md");
    await writeFileContent(rule, valid("c"));
    await writeFileContent(command, valid("c"));
    await run(config);
    expect(await exists(workflow)).toBe(true);

    await writeFileContent(rule, content("description: [a"));
    await removeFile(command);
    const { warnings } = await run(config);

    const warning = warnings.find((message) => message.startsWith("Skipped source-installed rule"));
    expect(warning).toContain(".rulesync/rules/.curated/workflows/c.md");
    expect(warning).toContain("The Cline rules sweep removes no rule files");
    expect(warning).not.toContain("is kept");
    expect(warnings).toContainEqual(
      expect.stringContaining("A file generated from it alone is kept"),
    );
    expect(await exists(join(".cursor", "rules", "workflows", "c.mdc"))).toBe(true);
    expect(await exists(workflow)).toBe(false);
  });

  it("warns that generated AGENTS.md content omits a broken fetched root rule in workflows", async () => {
    const params = { targets: ["cline"], features: ["rules"] } satisfies Partial<ConfigParams>;
    const fetchedRoot = sourcePath({ feature: "rules", name: "workflows/fetched" });
    const agents = join(testDir, "AGENTS.md");
    await writeFileContent(fetchedRoot, content("root: true"));
    await run(params);
    expect(await readFileContent(agents)).toContain("Body");

    await writeFileContent(fetchedRoot, content("description: [a"));
    await writeFileContent(
      sourcePath({ feature: "rules", name: "local", fetched: false }),
      "---\nroot: true\n---\nLocal root\n",
    );
    const { warnings } = await run(params);

    expect(warnings).toContainEqual(
      expect.stringContaining(
        "If AGENTS.md is written, its generated content leaves this rule out.",
      ),
    );
    const output = await readFileContent(agents);
    expect(output).toContain("Local root");
    expect(output).not.toContain("Body");
  });

  it("keeps earlier mixed-case Cline rule output while the fetched rule is broken", async () => {
    const params = { targets: ["cline"], features: ["rules"] } satisfies Partial<ConfigParams>;
    await writeFileContent(
      sourcePath({ feature: "rules", name: "Workflows/bad" }),
      content("description: [a"),
    );
    const stale = join(testDir, CLINERULES_DIR, "Workflows", "bad.md");
    const ordinaryStale = join(testDir, CLINERULES_DIR, "team", "stale.md");
    await writeFileContent(stale, "Earlier rule\n");
    await writeFileContent(ordinaryStale, "Stale rule\n");

    const { warnings } = await run(params);

    expect(warnings).toContainEqual(
      expect.stringContaining("The Cline rules sweep removes no rule files"),
    );
    expect(await readFileContent(stale)).toBe("Earlier rule\n");
    expect(await readFileContent(ordinaryStale)).toBe("Stale rule\n");
    expect(await exists("AGENTS.md")).toBe(false);
  });

  it("keeps Cline non-rule files and sweeps a generated nested rule", async () => {
    const params = { targets: ["cline"], features: ["rules"] } satisfies Partial<ConfigParams>;
    const reserved = ["workflows/c.md", "hooks/notes.md", "skills/s/SKILL.md"];
    for (const name of reserved) {
      await writeFileContent(join(testDir, CLINERULES_DIR, name), "Hand written\n");
    }
    const source = sourcePath({ feature: "rules", name: "team/skills/notes", fetched: false });
    const output = join(CLINERULES_DIR, "team", "skills", "notes.md");
    await writeFileContent(source, valid("notes"));
    await run(params);
    expect(await exists(output)).toBe(true);

    await removeFile(source);
    await run(params);

    expect(await exists(output)).toBe(false);
    for (const name of reserved) {
      expect(await readFileContent(join(testDir, CLINERULES_DIR, name))).toBe("Hand written\n");
    }
  });

  it("skips reserved Cline rule outputs and checks the workflow as a command", async () => {
    const params = {
      targets: ["cline", "cursor"],
      features: ["rules", "commands"],
    } satisfies Partial<ConfigParams>;
    for (const name of ["workflows/c", "hooks/note", "skills/s"]) {
      await writeFileContent(sourcePath({ feature: "rules", name, fetched: false }), valid("rule"));
    }
    await writeFileContent(
      sourcePath({ feature: "rules", name: "root", fetched: false }),
      content("root: true"),
    );
    await writeFileContent(
      sourcePath({ feature: "commands", name: "c", fetched: false }),
      "---\ndescription: Fine\n---\nCommand\n",
    );

    const { warnings } = await run(params);

    const skips = warnings.filter((message) => message.startsWith("Skipping rule"));
    expect(skips).toHaveLength(3);
    for (const directory of ["workflows", "hooks", "skills"]) {
      expect(skips).toContainEqual(
        expect.stringContaining(
          `.clinerules/${directory}/ is reserved for other Cline features. The rules feature does not remove earlier output there.`,
        ),
      );
      expect(await readFileContent(join(testDir, "AGENTS.md"))).not.toContain(
        `.clinerules/${directory}/`,
      );
    }
    expect(await exists(join(CLINERULES_DIR, "hooks", "note.md"))).toBe(false);
    expect(await exists(join(CLINERULES_DIR, "skills", "s.md"))).toBe(false);
    expect(await exists(join(".cursor", "rules", "skills", "s.mdc"))).toBe(true);
    expect(await readFileContent(join(testDir, CLINE_COMMANDS_DIR_PATH, "c.md"))).toContain(
      "Command",
    );
    expect((await run({ ...params, check: true })).result.hasDiff).toBe(false);
  });

  it("warns that --delete can sweep a separate Cline Workflows directory", async () => {
    const params = { targets: ["cline"], features: ["rules"] } satisfies Partial<ConfigParams>;
    const source = sourcePath({ feature: "rules", name: "Workflows/u", fetched: false });
    await writeFileContent(source, valid("u"));
    const warning = expect.stringContaining(
      'With --delete, earlier output in ".clinerules/Workflows/" can be removed if it is a separate directory.',
    );
    const commandsWarning = expect.stringContaining(
      "With commands enabled and --delete, the commands sweep can remove earlier output in .clinerules/workflows/.",
    );

    const output = join(CLINERULES_DIR, "Workflows", "u.md");
    expect((await run(params)).warnings).toContainEqual(warning);
    expect(await exists(output)).toBe(false);

    await writeFileContent(join(testDir, output), "Earlier rule\n");
    const isReserved = await exists(join(CLINE_COMMANDS_DIR_PATH, "u.md"));
    expect((await run({ ...params, delete: false })).warnings).toEqual(
      expect.arrayContaining([warning, commandsWarning]),
    );
    expect(await exists(output)).toBe(true);

    expect((await run(params)).warnings).toContainEqual(warning);
    expect(await exists(output)).toBe(isReserved);

    const workflow = join(CLINE_COMMANDS_DIR_PATH, "earlier.md");
    await writeFileContent(join(testDir, workflow), "Earlier rule\n");
    const withCommands = {
      ...params,
      features: ["rules", "commands"],
    } satisfies Partial<ConfigParams>;
    expect((await run({ ...withCommands, delete: false })).warnings).toContainEqual(
      commandsWarning,
    );
    expect(await exists(workflow)).toBe(true);
    expect((await run(withCommands)).warnings).toContainEqual(commandsWarning);
    expect(await exists(workflow)).toBe(false);
    expect(await fileExists(source)).toBe(true);
  });

  it("is left out of a combined file, and its warning says so", async () => {
    const bodies = async () => await readFileContent(join(testDir, ".goosehints"));
    const write = async (name: string, extra: string) =>
      await writeFileContent(
        sourcePath({ feature: "rules", name, fetched: name !== "root" }),
        `---\n${extra}\n---\nBody of ${name}\n`,
      );
    await write("root", "root: true");
    await write("bad", "description: Fine");
    await write("good", "description: Fine");
    const params = { targets: ["goose" as const], features: ["rules" as const] };
    await run(params);
    expect(await bodies()).toContain("Body of bad");

    await write("bad", "description: 5");
    const { warnings } = await run(params);

    expect(await bodies()).toContain("Body of good");
    expect(await bodies()).not.toContain("Body of bad");
    expect(warnings).toContainEqual(
      expect.stringContaining("a file that combines several sources is written without it"),
    );
  });

  it.each(CASES)("still overrides one of $feature in an earlier root", async (testCase) => {
    const { feature, bad, output } = testCase;
    const overlay = join(testDir, ".overlay");
    const inputRoots = [join(testDir, ".rulesync"), overlay];
    const inOverlay = sourcePath({ feature, name: "x" }).replace(
      join(testDir, ".rulesync"),
      overlay,
    );
    await writeFileContent(
      sourcePath({ feature, name: "x" }),
      valid("x").replace("Body", "Earlier"),
    );
    await writeFileContent(inOverlay, valid("x").replace("Body", "Later"));
    await run({ features: [feature], inputRoots });

    await writeFileContent(inOverlay, content(`name: x\n${bad}`));
    await run({ features: [feature], inputRoots });

    expect(await readFileContent(join(testDir, output("x")))).toContain("Later");
  });

  it("does not hold back the sweep for a rule that include does not select", async () => {
    await writeFileContent(
      sourcePath({ feature: "rules", name: "bad" }),
      content("description: 5"),
    );
    await writeFileContent(sourcePath({ feature: "rules", name: "good" }), valid("good"));
    const stale = join(".claude", "rules", "stale.md");
    await writeFileContent(join(testDir, stale), "Stale\n");

    const { warnings } = await run({
      targets: { claudecode: { rules: { include: ["good"] } } },
      features: undefined,
    });

    expect(await exists(stale)).toBe(false);
    expect(warnings.join("\n")).not.toContain("Skipped source-installed");
  });

  it.each(["rules", "commands", "subagents", "skills"] as const)(
    "names the broken one of %s once",
    async (feature) => {
      await writeFileContent(sourcePath({ feature, name: "bad" }), content("description: [a"));
      const { warnings } = await run({ features: [feature] });
      const warning = warnings.find((text) => text.startsWith("Skipped source-installed"));
      expect(warning).not.toContain(testDir);
      expect(warning).not.toContain("..");
      expect(warning?.split("bad.md").length ?? 0).toBeLessThanOrEqual(2);
    },
  );

  it.each(["rules", "commands", "skills"] as const)("still fails for local %s", async (feature) => {
    await writeFileContent(
      sourcePath({ feature, name: "bad", fetched: false }),
      content("name: bad\ndescription: 5"),
    );
    await expect(run({ features: [feature] })).rejects.toThrow("Invalid frontmatter");
  });
});
