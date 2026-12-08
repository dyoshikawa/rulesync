import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { OmpSkill } from "./omp-skill.js";
import { RulesyncSkill } from "./rulesync-skill.js";

describe("OmpSkill", () => {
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

  const makeRulesyncSkill = (targets: string[]) =>
    new RulesyncSkill({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
      dirName: "test-skill",
      frontmatter: {
        name: "test-skill",
        description: "Test skill description",
        targets,
        omp: { "allowed-tools": ["Bash"], license: "MIT" },
        pi: { "allowed-tools": ["Read"] },
      } as never,
      body: "Test body",
      validate: true,
    });

  it("should resolve project and global settable paths under the omp dirs", () => {
    expect(OmpSkill.getSettablePaths().relativeDirPath).toBe(join(".omp", "skills"));
    expect(OmpSkill.getSettablePaths({ global: true }).relativeDirPath).toBe(
      join(".omp", "agent", "skills"),
    );
  });

  it("should be targeted by omp and wildcard skills only", () => {
    expect(OmpSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["omp"]))).toBe(true);
    expect(OmpSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["*"]))).toBe(true);
    expect(OmpSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["pi"]))).toBe(false);
  });

  it("should read the omp section and round-trip it on import", () => {
    const skill = OmpSkill.fromRulesyncSkill({ rulesyncSkill: makeRulesyncSkill(["omp"]) });

    expect(skill).toBeInstanceOf(OmpSkill);
    expect(skill.getRelativeDirPath()).toBe(join(".omp", "skills"));
    // Pi (and so oh-my-pi) writes `allowed-tools` as the Agent Skills string form.
    expect(skill.getFrontmatter()["allowed-tools"]).toBe("Bash");
    expect(skill.getFrontmatter().license).toBe("MIT");
    expect(skill.toRulesyncSkill().getFrontmatter().omp).toEqual({
      "allowed-tools": ["Bash"],
      license: "MIT",
    });
  });

  it("should load a skill directory from .omp/skills", async () => {
    await writeFileContent(
      join(testDir, ".omp", "skills", "test-skill", "SKILL.md"),
      "---\nname: test-skill\ndescription: Test skill description\n---\nTest body\n",
    );

    const skill = await OmpSkill.fromDir({ outputRoot: testDir, dirName: "test-skill" });

    expect(skill).toBeInstanceOf(OmpSkill);
    expect(skill.getRelativeDirPath()).toBe(join(".omp", "skills"));
    expect(skill.getBody()).toBe("Test body");
  });
});

describe("OmpSkill with a relocated agent directory", () => {
  const originalProfile = process.env.OMP_PROFILE;
  const originalHomeDir = process.env.HOME_DIR;

  beforeEach(() => {
    process.env.HOME_DIR = "/rulesync-home";
  });

  afterEach(() => {
    if (originalProfile === undefined) delete process.env.OMP_PROFILE;
    else process.env.OMP_PROFILE = originalProfile;
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
  });

  it("writes skills under the relocated agent directory and imports into the rulesync home", () => {
    process.env.OMP_PROFILE = "work";
    expect(OmpSkill.getSettablePaths({ global: true }).relativeDirPath).toBe("skills");

    const skill = new OmpSkill({
      outputRoot: "/rulesync-home/.omp/profiles/work/agent",
      relativeDirPath: "skills",
      dirName: "demo",
      frontmatter: { name: "demo", description: "Demo" },
      body: "Body",
      validate: true,
      global: true,
    });
    expect(skill.toRulesyncSkill().getOutputRoot()).toBe("/rulesync-home");
  });
});
