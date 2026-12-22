import { realpath, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SKILL_FILE_NAME } from "../../constants/general.js";
import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { fallbackLogger } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import {
  OpenCodeSkill,
  OpenCodeSkillFrontmatter,
  OpenCodeSkillFrontmatterSchema,
} from "./opencode-skill.js";
import { RulesyncSkill } from "./rulesync-skill.js";

describe("OpenCodeSkill", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const testSetup = await setupTestDirectory();
    testDir = testSetup.testDir;
    cleanup = testSetup.cleanup;
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  describe("constructor", () => {
    it("should create instance with valid content", () => {
      const skill = new OpenCodeSkill({
        outputRoot: testDir,
        relativeDirPath: join(".opencode", "skills"),
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
          "allowed-tools": ["Bash", "Read"],
        },
        body: "This is the body of the opencode skill.",
        validate: true,
      });

      expect(skill).toBeInstanceOf(OpenCodeSkill);
      expect(skill.getFrontmatter()).toEqual({
        name: "Test Skill",
        description: "Test skill description",
        "allowed-tools": ["Bash", "Read"],
      });
    });

    it("should create instance without validation when validate is false", () => {
      const skill = new OpenCodeSkill({
        outputRoot: testDir,
        relativeDirPath: join(".opencode", "skills"),
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test description",
        },
        body: "Test body",
        validate: false,
      });

      expect(skill.getBody()).toBe("Test body");
    });

    it("should throw error for invalid frontmatter when validation is enabled", () => {
      expect(() => {
        new OpenCodeSkill({
          outputRoot: testDir,
          relativeDirPath: join(".opencode", "skills"),
          dirName: "test-skill",
          frontmatter: {
            name: "",
            description: "",
            "allowed-tools": "invalid" as unknown as string[],
          },
          body: "Test body",
          validate: true,
        });
      }).toThrow(/Invalid frontmatter/);
    });
  });

  describe("getSettablePaths", () => {
    it("should return project and global paths", () => {
      expect(OpenCodeSkill.getSettablePaths()).toEqual({
        relativeDirPath: join(".opencode", "skills"),
        alternativeSkillRoots: [join(".opencode", "skill")],
      });
      expect(OpenCodeSkill.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: join(".config", "opencode", "skills"),
        alternativeSkillRoots: [join(".config", "opencode", "skill")],
      });
    });
  });

  describe("toRulesyncSkill", () => {
    it("should convert to RulesyncSkill and keep allowed-tools", () => {
      const skill = new OpenCodeSkill({
        outputRoot: testDir,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test description",
          "allowed-tools": ["Bash", "Read"],
        },
        body: "Test body",
        validate: true,
      });

      const rulesyncSkill = skill.toRulesyncSkill();

      expect(rulesyncSkill).toBeInstanceOf(RulesyncSkill);
      expect(rulesyncSkill.getFrontmatter().opencode).toEqual({
        "allowed-tools": ["Bash", "Read"],
      });
    });

    it("should carry license/compatibility/metadata into the opencode section", () => {
      const skill = new OpenCodeSkill({
        outputRoot: testDir,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test description",
          license: "MIT",
          compatibility: { opencode: ">=1.0.0" },
          metadata: { author: "rulesync" },
        },
        body: "Test body",
        validate: true,
      });

      const rulesyncSkill = skill.toRulesyncSkill();

      expect(rulesyncSkill.getFrontmatter().opencode).toEqual({
        license: "MIT",
        compatibility: { opencode: ">=1.0.0" },
        metadata: { author: "rulesync" },
      });
    });

    it("should carry a string compatibility into the opencode section (issue #2066)", () => {
      const skill = new OpenCodeSkill({
        outputRoot: testDir,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test description",
          compatibility: "opencode",
        },
        body: "Test body",
        validate: true,
      });

      const rulesyncSkill = skill.toRulesyncSkill();

      expect(rulesyncSkill.getFrontmatter().opencode).toEqual({
        compatibility: "opencode",
      });
    });

    it("should not attach an opencode section when no optional fields exist", () => {
      const skill = new OpenCodeSkill({
        outputRoot: testDir,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test description",
        },
        body: "Test body",
        validate: true,
      });

      const rulesyncSkill = skill.toRulesyncSkill();

      expect(rulesyncSkill.getFrontmatter().opencode).toBeUndefined();
    });
  });

  describe("fromRulesyncSkill", () => {
    it("should create instance from RulesyncSkill with project paths", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
          opencode: {
            "allowed-tools": ["Bash", "Read"],
          },
        },
        body: "Test body",
        validate: true,
      });

      const skill = OpenCodeSkill.fromRulesyncSkill({
        rulesyncSkill,
        global: false,
      });

      expect(skill).toBeInstanceOf(OpenCodeSkill);
      expect(skill.getRelativeDirPath()).toBe(join(".opencode", "skills"));
      expect(skill.getFrontmatter()["allowed-tools"]).toEqual(["Bash", "Read"]);
    });

    it("should create instance from RulesyncSkill and respect global paths", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
          opencode: {
            "allowed-tools": ["Bash", "Read"],
          },
        },
        body: "Test body",
        validate: true,
      });

      const skill = OpenCodeSkill.fromRulesyncSkill({
        rulesyncSkill,
        global: true,
      });

      expect(skill).toBeInstanceOf(OpenCodeSkill);
      expect(skill.getRelativeDirPath()).toBe(join(".config", "opencode", "skills"));
      expect(skill.getFrontmatter()["allowed-tools"]).toEqual(["Bash", "Read"]);
    });

    it("should emit license/compatibility/metadata from the opencode section", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
          opencode: {
            license: "Apache-2.0",
            compatibility: { opencode: ">=1.0.0" },
            metadata: { author: "rulesync" },
          },
        },
        body: "Test body",
        validate: true,
      });

      const skill = OpenCodeSkill.fromRulesyncSkill({ rulesyncSkill, global: false });

      const frontmatter = skill.getFrontmatter();
      expect(frontmatter.license).toBe("Apache-2.0");
      expect(frontmatter.compatibility).toEqual({ opencode: ">=1.0.0" });
      expect(frontmatter.metadata).toEqual({ author: "rulesync" });
    });

    it("should fall back to top-level license/compatibility/metadata (issue #1787)", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
          license: "MIT",
          compatibility: { opencode: ">=2.0.0" },
          metadata: { author: "top-level" },
        },
        body: "Test body",
        validate: true,
      });

      const skill = OpenCodeSkill.fromRulesyncSkill({ rulesyncSkill, global: false });

      const frontmatter = skill.getFrontmatter();
      expect(frontmatter.license).toBe("MIT");
      expect(frontmatter.compatibility).toEqual({ opencode: ">=2.0.0" });
      expect(frontmatter.metadata).toEqual({ author: "top-level" });
    });

    it("should emit a string compatibility from the opencode section (issue #2066)", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
          opencode: {
            compatibility: "opencode",
          },
        },
        body: "Test body",
        validate: true,
      });

      const skill = OpenCodeSkill.fromRulesyncSkill({ rulesyncSkill, global: false });

      expect(skill.getFrontmatter().compatibility).toBe("opencode");
    });

    it("should prefer the opencode section over top-level values", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
          license: "MIT",
          compatibility: "Requires git",
          metadata: { author: "top-level" },
          opencode: {
            license: "Apache-2.0",
            compatibility: { opencode: ">=2.0.0" },
            metadata: { author: "section" },
          },
        },
        body: "Test body",
        validate: true,
      });

      const frontmatter = OpenCodeSkill.fromRulesyncSkill({
        rulesyncSkill,
        global: false,
      }).getFrontmatter();

      expect(frontmatter.license).toBe("Apache-2.0");
      expect(frontmatter.compatibility).toEqual({ opencode: ">=2.0.0" });
      expect(frontmatter.metadata).toEqual({ author: "section" });
    });
    it("should emit the root-level disable-model-invocation", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
          "disable-model-invocation": true,
        },
        body: "Test body",
        validate: true,
      });

      const frontmatter = OpenCodeSkill.fromRulesyncSkill({
        rulesyncSkill,
        global: false,
      }).getFrontmatter();

      expect(frontmatter["disable-model-invocation"]).toBe(true);
    });

    it("should prefer the opencode section disable-model-invocation over the root value", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
          "disable-model-invocation": true,
          opencode: {
            "disable-model-invocation": false,
          },
        },
        body: "Test body",
        validate: true,
      });

      const frontmatter = OpenCodeSkill.fromRulesyncSkill({
        rulesyncSkill,
        global: false,
      }).getFrontmatter();

      expect(frontmatter["disable-model-invocation"]).toBe(false);
    });

    it("should omit disable-model-invocation when neither value is set", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
        },
        body: "Test body",
        validate: true,
      });

      const frontmatter = OpenCodeSkill.fromRulesyncSkill({
        rulesyncSkill,
        global: false,
      }).getFrontmatter();

      expect(frontmatter).not.toHaveProperty("disable-model-invocation");
    });
  });

  describe("fromDir", () => {
    it("should create instance from valid skill directory", async () => {
      const skillDir = join(testDir, ".opencode", "skills", "test-skill");
      await ensureDir(skillDir);
      const skillContent = `---
name: Test Skill
description: Test skill description
allowed-tools:
  - Bash
  - Read
---

This is the body of the opencode skill.
It can be multiline.`;
      await writeFileContent(join(skillDir, SKILL_FILE_NAME), skillContent);

      const skill = await OpenCodeSkill.fromDir({
        outputRoot: testDir,
        dirName: "test-skill",
      });

      expect(skill).toBeInstanceOf(OpenCodeSkill);
      expect(skill.getFrontmatter()).toEqual({
        name: "Test Skill",
        description: "Test skill description",
        "allowed-tools": ["Bash", "Read"],
      });
      expect(skill.getBody()).toBe("This is the body of the opencode skill.\nIt can be multiline.");
    });

    it("should round-trip license/compatibility/metadata through fromDir and toRulesyncSkill", async () => {
      const skillDir = join(testDir, ".opencode", "skills", "test-skill");
      await ensureDir(skillDir);
      const skillContent = `---
name: Test Skill
description: Test skill description
license: MIT
compatibility:
  opencode: ">=1.0.0"
metadata:
  author: rulesync
---

Body content.`;
      await writeFileContent(join(skillDir, SKILL_FILE_NAME), skillContent);

      const skill = await OpenCodeSkill.fromDir({
        outputRoot: testDir,
        dirName: "test-skill",
      });

      const frontmatter = skill.getFrontmatter();
      expect(frontmatter.license).toBe("MIT");
      expect(frontmatter.compatibility).toEqual({ opencode: ">=1.0.0" });
      expect(frontmatter.metadata).toEqual({ author: "rulesync" });

      expect(skill.toRulesyncSkill().getFrontmatter().opencode).toEqual({
        license: "MIT",
        compatibility: { opencode: ">=1.0.0" },
        metadata: { author: "rulesync" },
      });
    });

    it("should import disable-model-invocation into the opencode section", async () => {
      const skillDir = join(testDir, ".opencode", "skills", "test-skill");
      await ensureDir(skillDir);
      const skillContent = `---
name: Test Skill
description: Test skill description
disable-model-invocation: true
---

Body content.`;
      await writeFileContent(join(skillDir, SKILL_FILE_NAME), skillContent);

      const skill = await OpenCodeSkill.fromDir({
        outputRoot: testDir,
        dirName: "test-skill",
      });

      expect(skill.getFrontmatter()["disable-model-invocation"]).toBe(true);
      const rulesyncFrontmatter = skill.toRulesyncSkill().getFrontmatter();
      expect(rulesyncFrontmatter.opencode).toEqual({ "disable-model-invocation": true });
      expect(rulesyncFrontmatter).not.toHaveProperty("disable-model-invocation");
    });

    it.each([
      ["yes", true],
      ["On", true],
      ['"1"', true],
      ["1", true],
      ["no", false],
      ["OFF", false],
      ['"false"', false],
      ["0", false],
    ])(
      "should coerce the OpenCode V2 spelling disable-model-invocation: %s to %s",
      async (spelling, expected) => {
        const skillDir = join(testDir, ".opencode", "skills", "test-skill");
        await ensureDir(skillDir);
        await writeFileContent(
          join(skillDir, SKILL_FILE_NAME),
          `---\nname: Test Skill\ndescription: Test skill description\ndisable-model-invocation: ${spelling}\n---\n\nBody content.`,
        );

        const skill = await OpenCodeSkill.fromDir({
          outputRoot: testDir,
          dirName: "test-skill",
        });

        expect(skill.getFrontmatter()["disable-model-invocation"]).toBe(expected);
        expect(skill.toRulesyncSkill().getFrontmatter().opencode).toEqual({
          "disable-model-invocation": expected,
        });
      },
    );

    it("should drop an unreadable disable-model-invocation with a warning instead of failing", async () => {
      const skillDir = join(testDir, ".opencode", "skills", "test-skill");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        `---\nname: Test Skill\ndescription: Test skill description\ndisable-model-invocation: maybe\n---\n\nBody content.`,
      );
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});

      try {
        const skill = await OpenCodeSkill.fromDir({
          outputRoot: testDir,
          dirName: "test-skill",
        });

        expect(skill.getFrontmatter()).not.toHaveProperty("disable-model-invocation");
        expect(skill.toRulesyncSkill().getFrontmatter()).not.toHaveProperty("opencode");
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('ignoring unreadable "disable-model-invocation" value "maybe"'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("should import the documented `compatibility: opencode` string form (issue #2066)", async () => {
      const skillDir = join(testDir, ".opencode", "skills", "git-release");
      await ensureDir(skillDir);
      const skillContent = `---
name: git-release
description: Create consistent releases and changelogs
license: MIT
compatibility: opencode
metadata:
  audience: maintainers
---

Body content.`;
      await writeFileContent(join(skillDir, SKILL_FILE_NAME), skillContent);

      const skill = await OpenCodeSkill.fromDir({
        outputRoot: testDir,
        dirName: "git-release",
      });

      const frontmatter = skill.getFrontmatter();
      expect(frontmatter.compatibility).toBe("opencode");

      expect(skill.toRulesyncSkill().getFrontmatter().opencode).toEqual({
        license: "MIT",
        compatibility: "opencode",
        metadata: { audience: "maintainers" },
      });
    });
  });

  describe("isTargetedByRulesyncSkill", () => {
    it("should return true when targets include opencode", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
          targets: ["opencode"],
        },
        body: "Test body",
        validate: true,
      });

      expect(OpenCodeSkill.isTargetedByRulesyncSkill(rulesyncSkill)).toBe(true);
    });

    it("should return true when targets include wildcard", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
          targets: ["*"],
        },
        body: "Test body",
        validate: true,
      });

      expect(OpenCodeSkill.isTargetedByRulesyncSkill(rulesyncSkill)).toBe(true);
    });

    it("should return false when targets do not include opencode or wildcard", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "Test Skill",
          description: "Test skill description",
          targets: ["claudecode", "cursor"],
        },
        body: "Test body",
        validate: true,
      });

      expect(OpenCodeSkill.isTargetedByRulesyncSkill(rulesyncSkill)).toBe(false);
    });
  });

  describe("validation schema", () => {
    it("should validate allowed-tools as optional array", () => {
      const validFrontmatter: OpenCodeSkillFrontmatter = {
        name: "Test Skill",
        description: "Test description",
        "allowed-tools": ["Bash"],
      };

      const result = v.safeParse(OpenCodeSkillFrontmatterSchema, validFrontmatter);
      expect(result.success).toBe(true);
    });

    it("should accept packaging metadata shapes a typed schema would reject", () => {
      const result = v.safeParse(OpenCodeSkillFrontmatterSchema, {
        name: "Test Skill",
        description: "Test description",
        license: 2024,
        compatibility: ["opencode", "claude-code"],
        metadata: "platform-team",
      });

      expect(result.success).toBe(true);
    });
  });
  describe("getConfiguredImportRoots", () => {
    it("returns the skills.paths entries opencode.json configures", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ skills: { paths: ["docs/skills", "vendor/skills"] } }),
      );

      await expect(
        OpenCodeSkill.getConfiguredImportRoots({ outputRoot: testDir }),
      ).resolves.toEqual([
        { outputRoot: testDir, relativeDirPath: "docs/skills" },
        { outputRoot: testDir, relativeDirPath: "vendor/skills" },
      ]);
    });

    it("returns the path entries of a flat V2 skills array", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ skills: ["docs/skills", "https://example.com/.well-known/skills/"] }),
      );

      await expect(
        OpenCodeSkill.getConfiguredImportRoots({ outputRoot: testDir }),
      ).resolves.toEqual([{ outputRoot: testDir, relativeDirPath: "docs/skills" }]);
    });

    it("drops absolute paths and paths escaping the output root", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          skills: { paths: ["/etc/skills", "../outside", "", 42, "ok/skills"] },
        }),
      );

      await expect(
        OpenCodeSkill.getConfiguredImportRoots({ outputRoot: testDir }),
      ).resolves.toEqual([{ outputRoot: testDir, relativeDirPath: "ok/skills" }]);
    });

    it.skipIf(process.platform === "win32")(
      "drops a relative path that is a symbolic link pointing outside the config directory",
      async () => {
        // Spelled inside the project, so the lexical test passes; resolved, it
        // is the tree above the project and must not be read. The link's target
        // is the parent directory so that nothing is written outside `testDir`.
        await symlink(dirname(testDir), join(testDir, "linked-skills"), "dir");
        await writeFileContent(
          join(testDir, "opencode.json"),
          JSON.stringify({ skills: { paths: ["linked-skills", "ok/skills"] } }),
        );

        await expect(
          OpenCodeSkill.getConfiguredImportRoots({ outputRoot: testDir }),
        ).resolves.toEqual([{ outputRoot: testDir, relativeDirPath: "ok/skills" }]);
      },
    );

    it.skipIf(process.platform === "win32")(
      "keeps a relative path that is a symbolic link staying inside the config directory",
      async () => {
        await ensureDir(join(testDir, "real-skills"));
        await symlink(join(testDir, "real-skills"), join(testDir, "linked-skills"), "dir");
        await writeFileContent(
          join(testDir, "opencode.json"),
          JSON.stringify({ skills: { paths: ["linked-skills"] } }),
        );

        await expect(
          OpenCodeSkill.getConfiguredImportRoots({ outputRoot: testDir }),
        ).resolves.toEqual([{ outputRoot: testDir, relativeDirPath: "linked-skills" }]);
      },
    );

    it("keeps a relative path that does not exist under a config directory that resolves to its own spelling", async () => {
      // Nothing to resolve, so the entry is compared as spelled against the
      // resolved config directory. It is kept only when that directory is its
      // own resolution, so the config directory is pinned to its real path here
      // rather than to a checkout path that may run through a symbolic link
      // (in which case the entry is dropped instead). Either outcome yields no
      // skills: the scan finds no directory under it and moves on.
      const realTestDir = await realpath(testDir);
      vi.spyOn(process, "cwd").mockReturnValue(realTestDir);
      await writeFileContent(
        join(realTestDir, "opencode.json"),
        JSON.stringify({ skills: { paths: ["missing/skills"] } }),
      );

      await expect(
        OpenCodeSkill.getConfiguredImportRoots({ outputRoot: realTestDir }),
      ).resolves.toEqual([{ outputRoot: realTestDir, relativeDirPath: "missing/skills" }]);
    });

    it("resolves a global root against the config dir, not the home directory", async () => {
      const configDir = join(testDir, ".config", "opencode");
      await ensureDir(configDir);
      await writeFileContent(
        join(configDir, "opencode.json"),
        JSON.stringify({ skills: { paths: ["custom-skills"] } }),
      );

      await expect(
        OpenCodeSkill.getConfiguredImportRoots({ outputRoot: testDir, global: true }),
      ).resolves.toEqual([{ outputRoot: configDir, relativeDirPath: "custom-skills" }]);
    });

    it("returns nothing when the config has no skills.paths", async () => {
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ skills: {} }));
      await expect(
        OpenCodeSkill.getConfiguredImportRoots({ outputRoot: testDir }),
      ).resolves.toEqual([]);

      await expect(
        OpenCodeSkill.getConfiguredImportRoots({ outputRoot: join(testDir, "nowhere") }),
      ).resolves.toEqual([]);
    });
  });
});
