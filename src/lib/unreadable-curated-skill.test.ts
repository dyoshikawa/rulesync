import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Config, type ConfigParams } from "../config/config.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { fileExists, removeDirectory, writeFileContent } from "../utils/file.js";
import { generate } from "./generate.js";

describe("the output of a fetched skill that is left out", () => {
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

  const run = async (params: Partial<ConfigParams>): Promise<string[]> => {
    const logger = createMockLogger();
    await generate({
      config: new Config({
        outputRoots: [testDir],
        inputRoots: [join(testDir, ".rulesync")],
        features: ["commands", "skills"],
        verbose: false,
        delete: true,
        ...params,
      }),
      logger,
    });
    return vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
  };
  const curated = (name: string) => join(testDir, ".rulesync", "skills", ".curated", name);
  const writeSkill = async ({ dir, name = dir, extra = "" }: Record<string, string>) =>
    await writeFileContent(
      join(curated(dir!), "SKILL.md"),
      `---\nname: ${name}\ndescription: A skill\n${extra}---\nBody`,
    );
  const exists = async (...path: string[]) => await fileExists(join(testDir, ...path));
  const BAD = 'disable-model-invocation: "true"\n';

  it("survives --delete when a command has the same name", async () => {
    const targets: ToolTarget[] = ["copilot", "antigravity-ide"];
    await writeFileContent(
      join(testDir, ".rulesync", "commands", "p2.md"),
      "---\ndescription: P2\n---\nCommand",
    );
    await run({ targets });
    const outputs = [
      [".github", "skills", "p2", "SKILL.md"],
      [".agents", "skills", "p2", "SKILL.md"],
    ];
    for (const path of outputs)
      await writeFileContent(join(testDir, ...path), "---\nname: p2\n---\nOld");
    await writeSkill({ dir: "p2", extra: BAD });

    const warnings = await run({ targets });

    for (const path of outputs) expect(await exists(...path)).toBe(true);
    expect(warnings).toContainEqual(
      expect.stringContaining(
        'Output already generated from it is kept for every tool, under the name "p2".',
      ),
    );
  });

  it("survives --delete after a broken update, under the name each tool uses", async () => {
    const targets: ToolTarget[] = ["claudecode", "copilot", "junie", "kimi-code", "takt"];
    const outputs = [
      [".claude", "skills", "deploy", "SKILL.md"],
      [".github", "skills", "deploy", "SKILL.md"],
      [".junie", "skills", "Ship-It", "SKILL.md"],
      [".kimi-code", "skills", "deploy", "SKILL.md"],
      [".takt", "facets", "knowledge", "deploy.md"],
    ];
    await writeSkill({ dir: "deploy", name: "Ship-It" });
    await writeFileContent(join(curated("deploy"), "notes.txt"), "Notes\n");
    await writeSkill({ dir: "gone" });
    // Flat files are swept only while a skill is generated beside them.
    await writeSkill({ dir: "other" });
    await run({ targets });
    for (const path of outputs) expect([path, await exists(...path)]).toEqual([path, true]);

    await writeSkill({ dir: "deploy", name: "Ship-It", extra: BAD });
    await removeDirectory(curated("gone"));
    await run({ targets });

    for (const path of outputs) expect([path, await exists(...path)]).toEqual([path, true]);
    expect(await exists(".claude", "skills", "deploy", "notes.txt")).toBe(true);
    // A skill that is really gone is still removed.
    expect(await exists(".claude", "skills", "gone", "SKILL.md")).toBe(false);

    await removeDirectory(curated("deploy"));
    await run({ targets });
    for (const path of outputs) expect([path, await exists(...path)]).toEqual([path, false]);
  });

  it("is kept only for the tools the skill targets, under the names they use", async () => {
    const targets: ToolTarget[] = ["cursor", "claudecode", "copilot", "junie"];
    const config: Partial<ConfigParams> = { targets, features: ["skills"] };
    const outputs = (name: string) =>
      [".cursor", ".claude", ".github", ".junie"].map((dir) => [dir, "skills", name, "SKILL.md"]);
    for (const path of [...outputs("x1"), ...outputs("victim")]) {
      await writeFileContent(join(testDir, ...path), "---\nname: old\n---\nOld");
    }
    await writeSkill({
      dir: "x1",
      name: "victim",
      extra: "targets: [cursor, junie]\npaths: 5\n",
    });

    const warnings = await run(config);

    const kept: string[] = [];
    for (const path of [...outputs("x1"), ...outputs("victim")]) {
      if (await exists(...path)) kept.push(`${path[0]}/${path[2]}`);
    }
    expect(kept).toEqual([".cursor/x1", ".junie/x1", ".junie/victim"]);
    expect(warnings).toContainEqual(
      expect.stringContaining(
        'is kept for cursor, junie, under the name "x1" ("victim" for a tool that uses the skill\'s name).',
      ),
    );
  });
});
