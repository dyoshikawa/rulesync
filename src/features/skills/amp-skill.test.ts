import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SKILL_FILE_NAME } from "../../constants/general.js";
import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { AmpSkill } from "./amp-skill.js";
import { RulesyncSkill } from "./rulesync-skill.js";

describe("AmpSkill", () => {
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

  describe("getSettablePaths", () => {
    it("uses .agents/skills in project mode", () => {
      const expected = { relativeDirPath: join(".agents", "skills") };
      expect(AmpSkill.getSettablePaths()).toEqual(expected);
      expect(AmpSkill.getSettablePaths({ global: false })).toEqual(expected);
    });

    it("uses .config/agents/skills in global mode", () => {
      expect(AmpSkill.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: join(".config", "agents", "skills"),
        importOnlySkillRoots: [join(".agents", "skills"), join(".config", "amp", "skills")],
      });
    });
  });

  describe("resolveSettablePaths", () => {
    const settingsPath = (fileName: string) => join(testDir, ".config", "amp", fileName);

    it("uses .config/amp/skills in global mode when the user settings disable the agent roots", async () => {
      await writeFileContent(
        settingsPath("settings.json"),
        '{ "amp.skills.disableGlobalAgentsSkills": true }',
      );
      const logger = createMockLogger();
      expect(
        await AmpSkill.resolveSettablePaths({ outputRoot: testDir, global: true, logger }),
      ).toEqual({ relativeDirPath: join(".config", "amp", "skills") });
      expect(logger.info).toHaveBeenCalledTimes(1);
      expect(logger.info.mock.calls[0]?.[0]).toContain("settings.json");
    });

    it("reads settings.jsonc ahead of settings.json", async () => {
      await writeFileContent(
        settingsPath("settings.json"),
        '{ "amp.skills.disableGlobalAgentsSkills": true }',
      );
      await writeFileContent(
        settingsPath("settings.jsonc"),
        '{ "amp.skills.disableGlobalAgentsSkills": false }',
      );
      expect(
        await AmpSkill.resolveSettablePaths({
          outputRoot: testDir,
          global: true,
          logger: createMockLogger(),
        }),
      ).toEqual(AmpSkill.getSettablePaths({ global: true }));
    });

    it("falls back to the static paths when the settings path cannot be read", async () => {
      await ensureDir(settingsPath("settings.jsonc"));
      await writeFileContent(
        settingsPath("settings.json"),
        '{ "amp.skills.disableGlobalAgentsSkills": true }',
      );
      expect(
        await AmpSkill.resolveSettablePaths({
          outputRoot: testDir,
          global: true,
          logger: createMockLogger(),
        }),
      ).toEqual(AmpSkill.getSettablePaths({ global: true }));
    });

    it("ignores the setting in project mode", async () => {
      await writeFileContent(
        settingsPath("settings.json"),
        '{ "amp.skills.disableGlobalAgentsSkills": true }',
      );
      expect(
        await AmpSkill.resolveSettablePaths({
          outputRoot: testDir,
          global: false,
          logger: createMockLogger(),
        }),
      ).toEqual(AmpSkill.getSettablePaths({ global: false }));
    });
  });

  describe("fromRulesyncSkill", () => {
    it("honours a resolved relativeDirPath", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "my-skill",
        frontmatter: { name: "my-skill", description: "Does a thing" },
        body: "Skill body",
        validate: true,
      });
      const ampSkill = AmpSkill.fromRulesyncSkill({
        rulesyncSkill,
        global: true,
        relativeDirPath: join(".config", "amp", "skills"),
      });
      expect(ampSkill.getRelativeDirPath()).toBe(join(".config", "amp", "skills"));
    });

    it("emits a SKILL.md with name/description frontmatter under .agents/skills", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "my-skill",
        frontmatter: { name: "my-skill", description: "Does a thing" },
        body: "Skill body",
        validate: true,
      });

      const ampSkill = AmpSkill.fromRulesyncSkill({ rulesyncSkill, validate: true });
      expect(ampSkill.getRelativeDirPath()).toBe(join(".agents", "skills"));
      expect(ampSkill.getFrontmatter()).toEqual({ name: "my-skill", description: "Does a thing" });
      expect(ampSkill.getBody()).toBe("Skill body");
    });

    it("emits under .config/agents/skills in global mode", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "my-skill",
        frontmatter: { name: "my-skill", description: "Does a thing" },
        body: "Skill body",
        validate: true,
      });

      const ampSkill = AmpSkill.fromRulesyncSkill({ rulesyncSkill, validate: true, global: true });
      expect(ampSkill.getRelativeDirPath()).toBe(join(".config", "agents", "skills"));
    });

    it("writes the amp section's keys back to the top level without letting it shadow name/description", () => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "my-skill",
        frontmatter: {
          name: "my-skill",
          description: "Does a thing",
          amp: {
            mcpServers: { docs: { command: "npx", args: ["-y", "docs-mcp"] } },
            name: "shadowed",
          },
        },
        body: "Skill body",
        validate: true,
      });

      const ampSkill = AmpSkill.fromRulesyncSkill({ rulesyncSkill, validate: true });
      expect(ampSkill.getFrontmatter()).toEqual({
        name: "my-skill",
        description: "Does a thing",
        mcpServers: { docs: { command: "npx", args: ["-y", "docs-mcp"] } },
      });
    });
  });

  describe("isTargetedByRulesyncSkill", () => {
    it.each([
      [["*"], true],
      [["amp"], true],
      [["claudecode"], false],
    ] as const)("targets %j -> %s", (targets, expected) => {
      const rulesyncSkill = new RulesyncSkill({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        dirName: "s",
        frontmatter: { name: "s", description: "d", targets: [...targets] },
        body: "b",
        validate: true,
      });
      expect(AmpSkill.isTargetedByRulesyncSkill(rulesyncSkill)).toBe(expected);
    });
  });

  describe("fromDir / toRulesyncSkill round-trip", () => {
    it("loads a SKILL.md directory and converts back to a RulesyncSkill", async () => {
      const skillDir = join(testDir, ".agents", "skills", "my-skill");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        `---\nname: my-skill\ndescription: Does a thing\n---\n\nSkill body.`,
      );

      const ampSkill = await AmpSkill.fromDir({ outputRoot: testDir, dirName: "my-skill" });
      const rulesyncSkill = ampSkill.toRulesyncSkill();
      expect(rulesyncSkill.getFrontmatter()).toEqual({
        name: "my-skill",
        description: "Does a thing",
        targets: ["*"],
      });
      expect(rulesyncSkill.getBody()).toBe("Skill body.");
    });

    it("preserves a frontmatter key beyond the schema across a full round-trip", async () => {
      const skillDir = join(testDir, ".agents", "skills", "my-skill");
      await ensureDir(skillDir);
      await writeFileContent(
        join(skillDir, SKILL_FILE_NAME),
        `---\nname: my-skill\ndescription: Does a thing\nmcpServers:\n  docs:\n    command: npx\n---\n\nSkill body.`,
      );

      const rulesyncSkill = (
        await AmpSkill.fromDir({ outputRoot: testDir, dirName: "my-skill" })
      ).toRulesyncSkill();
      expect(rulesyncSkill.getFrontmatter()).toEqual({
        name: "my-skill",
        description: "Does a thing",
        targets: ["*"],
        amp: { mcpServers: { docs: { command: "npx" } } },
      });

      const regenerated = AmpSkill.fromRulesyncSkill({ rulesyncSkill, validate: true });
      expect(regenerated.getFrontmatter()).toEqual({
        name: "my-skill",
        description: "Does a thing",
        mcpServers: { docs: { command: "npx" } },
      });
    });
  });
});
