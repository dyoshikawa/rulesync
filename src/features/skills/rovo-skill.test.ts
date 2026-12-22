import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { RovoSkill } from "./rovo-skill.js";
import { RovodevSkill } from "./rovodev-skill.js";
import { RulesyncSkill } from "./rulesync-skill.js";

describe("RovoSkill", () => {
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
      dirName: "doc-writer",
      frontmatter: {
        name: "doc-writer",
        description: "Write docs",
        targets,
        rovodev: { "allowed-tools": "grep bash" },
      } as never,
      body: "Write docs.",
      validate: true,
    });

  it("should write ~/.rovo/skills and import ~/.agents/skills, leaving rovodev on ~/.rovodev/skills", () => {
    expect(RovoSkill.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: join(".rovo", "skills"),
      importOnlySkillRoots: [join(".agents", "skills")],
    });
    expect(RovodevSkill.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: join(".rovodev", "skills"),
      alternativeSkillRoots: [join(".agents", "skills")],
    });
  });

  it("should write the rovodev section into a ~/.rovo/skills skill", () => {
    const skill = RovoSkill.fromRulesyncSkill({
      outputRoot: testDir,
      rulesyncSkill: makeRulesyncSkill(["rovo"]),
      global: true,
    });

    expect(skill).toBeInstanceOf(RovoSkill);
    expect(skill.getRelativeDirPath()).toBe(join(".rovo", "skills"));
    expect(skill.getFrontmatter()).toEqual({
      name: "doc-writer",
      description: "Write docs",
      "allowed-tools": "grep bash",
    });
  });

  it("should be targeted by rovo only", () => {
    expect(RovoSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["rovo"]))).toBe(true);
    expect(RovoSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["rovodev"]))).toBe(false);
    expect(RovodevSkill.isTargetedByRulesyncSkill(makeRulesyncSkill(["rovo"]))).toBe(false);
  });

  it("should import a ~/.rovo/skills skill back into the rovodev section", async () => {
    await writeFileContent(
      join(testDir, ".rovo", "skills", "doc-writer", "SKILL.md"),
      "---\nname: doc-writer\ndescription: Write docs\nallowed-tools: grep bash\n---\n\nWrite docs.\n",
    );

    const skill = await RovoSkill.fromDir({
      outputRoot: testDir,
      dirName: "doc-writer",
      global: true,
    });

    expect(skill).toBeInstanceOf(RovoSkill);
    expect(skill.getRelativeDirPath()).toBe(join(".rovo", "skills"));
    expect(skill.toRulesyncSkill().getFrontmatter()).toMatchObject({
      name: "doc-writer",
      targets: ["*"],
      rovodev: { "allowed-tools": "grep bash" },
    });
  });

  it("should build a RovoSkill for deletion", () => {
    const skill = RovoSkill.forDeletion({
      outputRoot: testDir,
      relativeDirPath: join(".rovo", "skills"),
      dirName: "gone",
      global: true,
    });

    expect(skill).toBeInstanceOf(RovoSkill);
    expect(skill.getDirName()).toBe("gone");
  });
});
