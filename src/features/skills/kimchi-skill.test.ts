import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { AgentsSkillsSkill } from "./agentsskills-skill.js";
import { KimchiSkill } from "./kimchi-skill.js";
import { RulesyncSkill } from "./rulesync-skill.js";

const GLOBAL_SKILLS_DIR = join(".config", "kimchi", "harness", "skills");

describe("KimchiSkill", () => {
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

  const makeRulesyncSkill = () =>
    new RulesyncSkill({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
      dirName: "lint-fix",
      frontmatter: {
        name: "lint-fix",
        description: "Run the linter",
        targets: ["*"],
        "disable-model-invocation": true,
      },
      body: "Run it.",
      validate: true,
    });

  it("should use the shared project folder and the harness folder", () => {
    expect(KimchiSkill.getSettablePaths().relativeDirPath).toBe(join(".agents", "skills"));
    expect(KimchiSkill.getSettablePaths({ global: true }).relativeDirPath).toBe(GLOBAL_SKILLS_DIR);
  });

  it("should write in a project exactly what the agentsskills target writes", () => {
    const params = { outputRoot: testDir, rulesyncSkill: makeRulesyncSkill() };
    const kimchi = KimchiSkill.fromRulesyncSkill(params);
    const shared = AgentsSkillsSkill.fromRulesyncSkill(params);
    expect(kimchi.getFrontmatter()).toEqual(shared.getFrontmatter());
    expect(kimchi.getRelativeDirPath()).toBe(shared.getRelativeDirPath());
  });

  it("should write the root-level disable-model-invocation in the user folder", () => {
    const skill = KimchiSkill.fromRulesyncSkill({
      outputRoot: testDir,
      rulesyncSkill: makeRulesyncSkill(),
      global: true,
    });
    expect(skill.getFrontmatter()["disable-model-invocation"]).toBe(true);
  });

  it("should read disable-model-invocation back to the root level", async () => {
    await writeFileContent(
      join(testDir, GLOBAL_SKILLS_DIR, "lint-fix", "SKILL.md"),
      "---\nname: lint-fix\ndescription: Run the linter\ndisable-model-invocation: true\n---\nRun it.\n",
    );
    const skill = await KimchiSkill.fromDir({
      outputRoot: testDir,
      dirName: "lint-fix",
      global: true,
    });
    expect(skill.toRulesyncSkill().getFrontmatter()).toMatchObject({
      name: "lint-fix",
      "disable-model-invocation": true,
    });
  });
});
