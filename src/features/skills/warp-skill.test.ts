import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SKILL_FILE_NAME } from "../../constants/general.js";
import {
  RULESYNC_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { fallbackLogger } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSkill } from "./rulesync-skill.js";
import { WarpSkill, WarpSkillFrontmatter, WarpSkillFrontmatterSchema } from "./warp-skill.js";

describe("WarpSkill", () => {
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
      const skill = new WarpSkill({
        outputRoot: testDir,
        relativeDirPath: join(".warp", "skills"),
        dirName: "test-skill",
        frontmatter: {
          name: "test-skill",
          description: "Test skill description",
        },
        body: "This is the body of the warp skill.",
        validate: true,
      });

      expect(skill).toBeInstanceOf(WarpSkill);
      expect(skill.getFrontmatter()).toEqual({
        name: "test-skill",
        description: "Test skill description",
      });
      expect(skill.getBody()).toBe("This is the body of the warp skill.");
    });

    it("should throw error for invalid frontmatter when validation is enabled", () => {
      expect(() => {
        new WarpSkill({
          outputRoot: testDir,
          relativeDirPath: join(".warp", "skills"),
          dirName: "test-skill",
          frontmatter: {
            name: 123 as unknown as string,
            description: "",
          },
          body: "Test body",
          validate: true,
        });
      }).toThrow(/Invalid frontmatter/);
    });
  });

  describe("getSettablePaths", () => {
    it("should return the same .warp/skills path for project and global scopes", () => {
      // Warp reads project skills from .warp/skills/ and global skills from
      // ~/.warp/skills/; both share the relative path, with only the output
      // base (project vs. home directory) differing.
      expect(WarpSkill.getSettablePaths().relativeDirPath).toBe(join(".warp", "skills"));
      expect(WarpSkill.getSettablePaths({ global: true }).relativeDirPath).toBe(
        join(".warp", "skills"),
      );
    });

    it("should expose .agents/skills as an import-only discovery root", () => {
      // Warp's recommended skill location is the cross-tool `.agents/skills/`
      // (and `~/.agents/skills/`). It must be `importOnlySkillRoots`, not
      // `alternativeSkillRoots`: the latter is also swept by orphan deletion,
      // which would prune other tools' skills from the shared tree.
      expect(WarpSkill.getSettablePaths().importOnlySkillRoots).toEqual([
        join(".agents", "skills"),
      ]);
      expect(WarpSkill.getSettablePaths().alternativeSkillRoots).toBeUndefined();
      expect(WarpSkill.getSettablePaths({ global: true }).importOnlySkillRoots).toEqual([
        join(".agents", "skills"),
      ]);
    });
  });

  describe("fromRulesyncSkill", () => {
    it("should create instance from RulesyncSkill with name and description", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "test-skill",
          description: "Test skill description",
        },
        body: "Test body",
        validate: true,
      });

      const skill = WarpSkill.fromRulesyncSkill({
        rulesyncSkill,
        global: false,
      });

      expect(skill).toBeInstanceOf(WarpSkill);
      expect(skill.getRelativeDirPath()).toBe(join(".warp", "skills"));
      expect(skill.getFrontmatter()).toEqual({
        name: "test-skill",
        description: "Test skill description",
      });
    });
  });

  describe("toRulesyncSkill", () => {
    it("should convert to RulesyncSkill with name and description", () => {
      const skill = new WarpSkill({
        outputRoot: testDir,
        dirName: "test-skill",
        frontmatter: {
          name: "test-skill",
          description: "Test description",
        },
        body: "Test body",
        validate: true,
      });

      const rulesyncSkill = skill.toRulesyncSkill();

      expect(rulesyncSkill).toBeInstanceOf(RulesyncSkill);
      expect(rulesyncSkill.getFrontmatter().name).toBe("test-skill");
      expect(rulesyncSkill.getFrontmatter().description).toBe("Test description");
    });
    it("should fall back to the directory name and an empty description for a directly built WarpSkill without frontmatter", () => {
      // `fromDir` fills in both fields before construction, so only a skill
      // built directly can reach `toRulesyncSkill` without them; the body is
      // not consulted again here.
      const skill = new WarpSkill({
        outputRoot: testDir,
        dirName: "fallback-skill",
        frontmatter: {},
        body: "# Heading\n\nNot used as a description here.",
        validate: true,
      });

      const rulesyncSkill = skill.toRulesyncSkill();

      expect(rulesyncSkill.getFrontmatter().name).toBe("fallback-skill");
      expect(rulesyncSkill.getFrontmatter().description).toBe("");
    });
  });

  describe("fromDir", () => {
    it("should create instance from valid skill directory", async () => {
      const skillDir = join(testDir, ".warp", "skills", "test-skill");
      await ensureDir(skillDir);
      const skillContent = `---
name: test-skill
description: Test skill description
---

This is the body of the warp skill.
It can be multiline.`;
      await writeFileContent(join(skillDir, SKILL_FILE_NAME), skillContent);

      const skill = await WarpSkill.fromDir({
        outputRoot: testDir,
        dirName: "test-skill",
      });

      expect(skill).toBeInstanceOf(WarpSkill);
      expect(skill.getFrontmatter()).toEqual({
        name: "test-skill",
        description: "Test skill description",
      });
      expect(skill.getBody()).toBe("This is the body of the warp skill.\nIt can be multiline.");
    });

    it("should load a skill from the .agents/skills import root when relativeDirPath is set", async () => {
      const skillDir = join(testDir, ".agents", "skills", "shared-skill");
      await ensureDir(skillDir);
      const skillContent = `---
name: shared-skill
description: Discovered from .agents/skills
---

Shared skill body.`;
      await writeFileContent(join(skillDir, SKILL_FILE_NAME), skillContent);

      const skill = await WarpSkill.fromDir({
        outputRoot: testDir,
        relativeDirPath: join(".agents", "skills"),
        dirName: "shared-skill",
      });

      expect(skill.getRelativeDirPath()).toBe(join(".agents", "skills"));
      expect(skill.getFrontmatter().name).toBe("shared-skill");
      expect(skill.getBody()).toBe("Shared skill body.");
    });

    it("should derive name from dirName and description from the first non-heading paragraph when frontmatter is omitted", async () => {
      const skillDir = join(testDir, ".warp", "skills", "no-fm");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        "# Deploy\n\nDeploys the service\nto production.\n\nSecond paragraph that is not part of the description.",
      );

      const skill = await WarpSkill.fromDir({ outputRoot: testDir, dirName: "no-fm" });

      expect(skill.getFrontmatter()).toEqual({
        name: "no-fm",
        description: "Deploys the service to production.",
      });
      expect(skill.toRulesyncSkill().getFrontmatter()).toMatchObject({
        name: "no-fm",
        description: "Deploys the service to production.",
      });
    });

    it("should derive only missing name from dirName when description is present", async () => {
      const skillDir = join(testDir, ".warp", "skills", "desc-only");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        "---\ndescription: Explicit description\n---\n\nBody text.",
      );

      const skill = await WarpSkill.fromDir({ outputRoot: testDir, dirName: "desc-only" });

      expect(skill.getFrontmatter()).toEqual({
        name: "desc-only",
        description: "Explicit description",
      });
    });

    it("should derive only missing description and drop a trailing incomplete sentence beyond 512 characters", async () => {
      const skillDir = join(testDir, ".warp", "skills", "long-sentence");
      await ensureDir(skillDir);
      const firstSentence = `${"word ".repeat(60).trim()}.`;
      const secondSentence = `${"detail ".repeat(50).trim()} without punctuation at the end`;
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        `---\nname: custom-name\n---\n\n# Heading\n\n${firstSentence} ${secondSentence}\n\nNext paragraph.`,
      );

      const skill = await WarpSkill.fromDir({ outputRoot: testDir, dirName: "long-sentence" });

      expect(skill.getFrontmatter().name).toBe("custom-name");
      expect(skill.getFrontmatter().description).toBe(firstSentence);
    });

    it("should fall back to a word boundary when a derived description exceeds 512 characters without sentence punctuation", async () => {
      const skillDir = join(testDir, ".warp", "skills", "long-words");
      await ensureDir(skillDir);
      // Each token takes 11 code points with its trailing space, so the
      // 512-code-point cut lands inside the 47th token and drops back to the
      // end of the 46th: 46 * 10 letters + 45 spaces = 505 characters.
      const paragraph = Array.from({ length: 60 }, () => "abcdefghij").join(" ");
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        `---\nname: word-cut\n---\n\n${paragraph}`,
      );

      const skill = await WarpSkill.fromDir({ outputRoot: testDir, dirName: "long-words" });

      expect(skill.getFrontmatter().description).toBe(
        Array.from({ length: 46 }, () => "abcdefghij").join(" "),
      );
      expect(skill.getFrontmatter().description).toHaveLength(505);
    });

    it.each(["!", "?"])(
      "should cut a derived description after the last sentence ending in %s, even past an earlier period",
      async (terminator) => {
        const skillDir = join(testDir, ".warp", "skills", "long-terminator");
        await ensureDir(skillDir);
        const first = `${"a ".repeat(50).trim()}.`;
        const second = `${"b ".repeat(100).trim()}${terminator}`;
        const rest = "c ".repeat(200).trim();
        await writeFileContent(
          join(skillDir, SKILL_FILE_NAME),
          `---\nname: terminator\n---\n\n${first} ${second} ${rest}`,
        );

        const skill = await WarpSkill.fromDir({
          outputRoot: testDir,
          dirName: "long-terminator",
        });

        expect(skill.getFrontmatter().description).toBe(`${first} ${second}`);
      },
    );

    it("should count code points, not UTF-16 units, when cutting a derived description", async () => {
      const skillDir = join(testDir, ".warp", "skills", "emoji");
      await ensureDir(skillDir);
      // Each emoji is one code point but two UTF-16 units (a surrogate pair).
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        `---\nname: emoji\n---\n\n${"\u{1F600}".repeat(600)}`,
      );

      const skill = await WarpSkill.fromDir({ outputRoot: testDir, dirName: "emoji" });
      const description = skill.getFrontmatter().description;

      expect(description).toBe("\u{1F600}".repeat(512));
      expect(description).toHaveLength(1024);
    });

    it("should hard-cut a derived description at 512 characters when there is no sentence or word boundary", async () => {
      const skillDir = join(testDir, ".warp", "skills", "long-desc");
      await ensureDir(skillDir);
      const longParagraph = "a".repeat(600);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        `---\nname: custom-name\n---\n\n# Heading\n\n${longParagraph}\n\nNext paragraph.`,
      );

      const skill = await WarpSkill.fromDir({ outputRoot: testDir, dirName: "long-desc" });

      expect(skill.getFrontmatter().name).toBe("custom-name");
      expect(skill.getFrontmatter().description).toBe("a".repeat(512));
    });

    it("should ignore non-string name and description values and trim explicit string values", async () => {
      const nonStringDir = join(testDir, ".warp", "skills", "non-string");
      await ensureDir(nonStringDir);
      await writeFileContent(
        join(nonStringDir, SKILL_FILE_NAME),
        "---\nname: 2024\ndescription: 123\n---\n\nFallback description from body.",
      );

      const nonStringSkill = await WarpSkill.fromDir({
        outputRoot: testDir,
        dirName: "non-string",
      });
      expect(nonStringSkill.getFrontmatter()).toEqual({
        name: "non-string",
        description: "Fallback description from body.",
      });

      const paddedDir = join(testDir, ".warp", "skills", "padded");
      await ensureDir(paddedDir);
      await writeFileContent(
        join(paddedDir, SKILL_FILE_NAME),
        '---\nname: "  trimmed-name  "\ndescription: "  Trimmed description  "\n---\n\nBody.',
      );

      const paddedSkill = await WarpSkill.fromDir({ outputRoot: testDir, dirName: "padded" });
      expect(paddedSkill.getFrontmatter()).toEqual({
        name: "trimmed-name",
        description: "Trimmed description",
      });
      // `toRulesyncSkill` does not trim again; the values `fromDir` trimmed pass through.
      expect(paddedSkill.toRulesyncSkill().getFrontmatter()).toMatchObject({
        name: "trimmed-name",
        description: "Trimmed description",
      });
    });

    it("should fall back from a whitespace-only name and a null description", async () => {
      const skillDir = join(testDir, ".warp", "skills", "blank-values");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        '---\nname: "   "\ndescription:\n---\n\nDescription from body.',
      );

      const skill = await WarpSkill.fromDir({ outputRoot: testDir, dirName: "blank-values" });

      expect(skill.getFrontmatter()).toEqual({
        name: "blank-values",
        description: "Description from body.",
      });
    });

    it("should take the paragraph from the shared extractor, which ends it at a heading", async () => {
      // Warp's own extractor drops `#` lines inside the block and would give
      // "Intro Run it." here; rulesync documents this difference.
      const skillDir = join(testDir, ".warp", "skills", "inline-heading");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        "---\nname: inline-heading\n---\n\nIntro\n## Usage\nRun it.",
      );

      const skill = await WarpSkill.fromDir({ outputRoot: testDir, dirName: "inline-heading" });

      expect(skill.getFrontmatter().description).toBe("Intro");
    });

    it("should derive name and description when loading from the import-only .agents/skills root", async () => {
      const skillDir = join(testDir, ".agents", "skills", "shared-no-fm");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        "# Shared Skill\n\nRuns shared checks.",
      );

      const skill = await WarpSkill.fromDir({
        outputRoot: testDir,
        relativeDirPath: join(".agents", "skills"),
        dirName: "shared-no-fm",
      });

      expect(skill.getFrontmatter()).toEqual({
        name: "shared-no-fm",
        description: "Runs shared checks.",
      });
    });

    it.each([
      ["a headings-only body", "# Title\n\n## Section\n"],
      ["an empty body", "---\nname: empty-skill\n---\n"],
      [
        "an empty description and a headings-only body",
        '---\nname: empty-skill\ndescription: ""\n---\n\n# Title\n',
      ],
    ])(
      "should refuse to import a skill without description and with %s",
      async (_label, content) => {
        const skillDir = join(testDir, ".warp", "skills", "empty-skill");
        await ensureDir(skillDir);
        await writeFileContent(join(skillDir, SKILL_FILE_NAME), content);
        const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});

        await expect(
          WarpSkill.fromDir({ outputRoot: testDir, dirName: "empty-skill" }),
        ).rejects.toThrow(
          /Warp keeps such a skill with an empty description, .*rulesync skips it here rather than import an empty description\. Add a description to the frontmatter\./,
        );
        // No loader says "imports it anyway" about a skill it then refuses.
        expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("imports it anyway"));
      },
    );

    it("should report the empty source description of a skill it imports", async () => {
      // Other clients reading the same file still skip it, so the report stays.
      const skillDir = join(testDir, ".warp", "skills", "empty-desc");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        '---\nname: empty-desc\ndescription: ""\n---\n\nDerived from body.',
      );
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const onEmptyDescription = vi.fn();

      const skill = await WarpSkill.fromDir({
        outputRoot: testDir,
        dirName: "empty-desc",
        onEmptyDescription,
      });

      expect(skill.getFrontmatter().description).toBe("Derived from body.");
      // The loader reports the fact and stays quiet: only the processor knows
      // whether the skill is imported in the end, so the warning is its to give.
      expect(onEmptyDescription).toHaveBeenCalledExactlyOnceWith(join(skillDir, SKILL_FILE_NAME));
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe("isTargetedByRulesyncSkill", () => {
    it.each([
      { targets: ["warp"], expected: true },
      { targets: ["*"], expected: true },
      { targets: ["claudecode", "cursor"], expected: false },
    ])("should return $expected for targets $targets", ({ targets, expected }) => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "test-skill",
        frontmatter: {
          name: "test-skill",
          description: "Test skill description",
          targets: targets as ("*" | "warp")[],
        },
        body: "Test body",
        validate: true,
      });

      expect(WarpSkill.isTargetedByRulesyncSkill(rulesyncSkill)).toBe(expected);
    });
  });

  describe("validation schema", () => {
    it("should allow optional name and description while rejecting invalid types", () => {
      const validFrontmatter: WarpSkillFrontmatter = {
        name: "test-skill",
        description: "Test description",
      };

      expect(v.safeParse(WarpSkillFrontmatterSchema, validFrontmatter).success).toBe(true);
      expect(v.safeParse(WarpSkillFrontmatterSchema, {}).success).toBe(true);
      expect(v.safeParse(WarpSkillFrontmatterSchema, { name: "x" }).success).toBe(true);
      expect(v.safeParse(WarpSkillFrontmatterSchema, { description: "y" }).success).toBe(true);
      expect(v.safeParse(WarpSkillFrontmatterSchema, { name: 123 }).success).toBe(false);
      expect(v.safeParse(WarpSkillFrontmatterSchema, { description: 123 }).success).toBe(false);
    });
  });

  describe("isDirOwned", () => {
    it("should disown a directory matching a rulesync command slug (WarpCommand owns it)", async () => {
      await ensureDir(join(testDir, ".rulesync", "commands"));
      await writeFileContent(
        join(testDir, ".rulesync", "commands", "review-pr.md"),
        "---\ndescription: Review\n---\nReview.",
      );

      await expect(
        WarpSkill.isDirOwned({
          outputRoot: testDir,
          relativeDirPath: join(".warp", "skills"),
          dirName: "review-pr",
          inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        }),
      ).resolves.toBe(false);
      await expect(
        WarpSkill.isDirOwned({
          outputRoot: testDir,
          relativeDirPath: join(".warp", "skills"),
          dirName: "a-real-skill",
          inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        }),
      ).resolves.toBe(true);
    });

    it("should keep a same-named skill in the import-only .agents/skills root (no command lands there)", async () => {
      await ensureDir(join(testDir, ".rulesync", "commands"));
      await writeFileContent(
        join(testDir, ".rulesync", "commands", "deploy.md"),
        "---\ndescription: Deploy\n---\nDeploy.",
      );

      await expect(
        WarpSkill.isDirOwned({
          outputRoot: testDir,
          relativeDirPath: join(".agents", "skills"),
          dirName: "deploy",
          inputRoots: [join(testDir, RULESYNC_RELATIVE_DIR_PATH)],
        }),
      ).resolves.toBe(true);
    });
  });
});
