import { join, relative } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ConfigResolver } from "../config/config-resolver.js";
import { RULESYNC_CONFIG_SCHEMA_URL } from "../constants/rulesync-paths.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { CLIError } from "../types/json-output.js";
import { writeFileContent } from "../utils/file.js";
import { ConsoleLogger } from "../utils/logger.js";
import {
  checkSubagentSkillReferences,
  parseSkillReferences,
  resolveSkillReferenceName,
} from "./doctor-subagent-skills.js";
import { doctorCommand } from "./doctor.js";

describe("parseSkillReferences", () => {
  it("accepts a list and a comma-separated string", () => {
    expect(parseSkillReferences(["a", " b ", ""])).toEqual(["a", "b"]);
    expect(parseSkillReferences("a, b,,c")).toEqual(["a", "b", "c"]);
  });

  it("ignores values that are not references", () => {
    expect(parseSkillReferences(undefined)).toEqual([]);
    expect(parseSkillReferences(42)).toEqual([]);
    expect(parseSkillReferences([1, "a"])).toEqual(["a"]);
  });
});

describe("resolveSkillReferenceName", () => {
  it("resolves names and project-relative paths to the skill name", () => {
    expect(resolveSkillReferenceName("api-standards")).toBe("api-standards");
    expect(resolveSkillReferenceName("skills/api-standards")).toBe("api-standards");
    expect(resolveSkillReferenceName("skills/api-standards/")).toBe("api-standards");
    expect(resolveSkillReferenceName(".agents/skills/api-standards/SKILL.md")).toBe(
      "api-standards",
    );
    expect(resolveSkillReferenceName("skills\\api-standards")).toBe("api-standards");
  });

  it("leaves references outside the project unresolved", () => {
    expect(resolveSkillReferenceName("/opt/skills/api-standards")).toBeUndefined();
    expect(resolveSkillReferenceName("~/skills/api-standards")).toBeUndefined();
    expect(resolveSkillReferenceName("C:/skills/api-standards")).toBeUndefined();
    expect(resolveSkillReferenceName("my-plugin:api-standards")).toBeUndefined();
    expect(resolveSkillReferenceName("..")).toBeUndefined();
    expect(resolveSkillReferenceName("../other-repo/skills/x")).toBeUndefined();
    expect(resolveSkillReferenceName("skills/../../x")).toBeUndefined();
  });
});

describe("checkSubagentSkillReferences", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  const toDisplayPath = (absolutePath: string) => relative(testDir, absolutePath);

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  const writeConfig = async (config: Record<string, unknown>) => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({ $schema: RULESYNC_CONFIG_SCHEMA_URL, ...config }),
    );
  };

  const writeSubagent = async (frontmatter: string, relativeFilePath = "api-implementer.md") => {
    await writeFileContent(
      join(testDir, ".rulesync", "subagents", relativeFilePath),
      `---\nname: api-implementer\ndescription: Implements approved API changes.\n${frontmatter}\n---\n\nBody\n`,
    );
  };

  const writeSkill = async ({
    name,
    targets,
    extra = "",
  }: {
    name: string;
    targets?: string[];
    extra?: string;
  }) => {
    await writeFileContent(
      join(testDir, ".rulesync", "skills", name, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${name} skill\n${
        targets === undefined ? "" : `targets: ${JSON.stringify(targets)}\n`
      }${extra}---\n\nBody\n`,
    );
  };

  const check = async () =>
    checkSubagentSkillReferences({
      config: await ConfigResolver.resolve(
        { silent: true },
        { logger: new ConsoleLogger({ silent: true }) },
      ),
      toDisplayPath,
    });

  it("reports nothing for a valid multi-target config", async () => {
    await writeConfig({
      targets: ["claudecode", "antigravity-cli", "codexcli"],
      features: ["subagents", "skills"],
    });
    await writeSubagent(
      [
        'targets: ["claudecode", "antigravity-cli", "codexcli"]',
        "claudecode:",
        '  skills: ["api-standards"]',
        "antigravity-cli:",
        '  skills: ["skills/api-standards"]',
        "codexcli:",
        '  skills: "api-standards"',
      ].join("\n"),
    );
    await writeSkill({ name: "api-standards" });
    // An unrelated optional skill is not a problem either.
    await writeSkill({ name: "unrelated", targets: ["cursor"] });

    expect(await check()).toEqual([]);
  });

  it("reports, as info only, a target whose subagent carries no skills list", async () => {
    await writeConfig({ targets: ["claudecode", "cursor"], features: ["subagents", "skills"] });
    await writeSubagent('claudecode:\n  skills: ["api-standards"]');
    await writeSkill({ name: "api-standards" });

    expect(await check()).toEqual([
      expect.objectContaining({
        severity: "info",
        code: "subagents/skills-not-attached",
        file: join(".rulesync", "subagents", "api-implementer.md"),
        message: expect.stringContaining(
          "lists skills in 'claudecode.skills', but the subagent rulesync generates for 'cursor' carries no skills list",
        ),
      }),
    ]);
  });

  it("reports no attachment gap when no target lists skills", async () => {
    await writeConfig({ targets: ["claudecode", "cursor"], features: ["subagents", "skills"] });
    await writeSubagent('targets: ["*"]');
    await writeSkill({ name: "api-standards" });

    expect(await check()).toEqual([]);
  });

  it("reports a reference to a skill that does not exist", async () => {
    await writeConfig({ targets: ["claudecode"], features: ["subagents", "skills"] });
    await writeSubagent('claudecode:\n  skills: "api-standards, missing-skill"');
    await writeSkill({ name: "api-standards" });

    expect(await check()).toEqual([
      expect.objectContaining({
        severity: "warning",
        code: "subagents/skill-not-found",
        file: join(".rulesync", "subagents", "api-implementer.md"),
        message: expect.stringContaining("'missing-skill' in 'claudecode.skills'"),
        hint: expect.stringContaining(".rulesync/skills/missing-skill/SKILL.md"),
      }),
    ]);
  });

  it("accepts a skill that already exists in the target's own skill directory", async () => {
    await writeConfig({ targets: ["claudecode"], features: ["subagents", "skills"] });
    await writeSubagent('claudecode:\n  skills: ["hand-written"]');
    await writeFileContent(
      join(testDir, ".claude", "skills", "hand-written", "SKILL.md"),
      "---\nname: hand-written\ndescription: Hand-written skill\n---\n\nBody\n",
    );

    expect(await check()).toEqual([]);
  });

  it("reports a skill whose targets exclude the referencing target", async () => {
    await writeConfig({ targets: ["claudecode"], features: ["subagents", "skills"] });
    await writeSubagent('claudecode:\n  skills: ["api-standards"]');
    await writeSkill({ name: "api-standards", targets: ["cursor"] });

    expect(await check()).toEqual([
      expect.objectContaining({
        severity: "warning",
        code: "subagents/skill-excluded-from-target",
        hint: expect.stringContaining("Add 'claudecode' to the 'targets'"),
      }),
    ]);
  });

  it("still reports an excluded skill when an earlier generate left a copy behind", async () => {
    await writeConfig({ targets: ["claudecode"], features: ["subagents", "skills"] });
    await writeSubagent('claudecode:\n  skills: ["api-standards"]');
    await writeSkill({ name: "api-standards", targets: ["cursor"] });
    await writeFileContent(
      join(testDir, ".claude", "skills", "api-standards", "SKILL.md"),
      "---\nname: api-standards\ndescription: Stale copy\n---\n\nBody\n",
    );

    expect(await check()).toEqual([
      expect.objectContaining({ code: "subagents/skill-excluded-from-target" }),
    ]);
  });

  it("reports a skill for a target rulesync generates no skills for", async () => {
    await writeConfig({ targets: ["openhands"], features: ["subagents", "skills"] });
    await writeSubagent('openhands:\n  skills: ["api-standards"]');
    await writeSkill({ name: "api-standards" });

    expect(await check()).toEqual([
      expect.objectContaining({
        severity: "warning",
        code: "subagents/skill-target-unsupported",
        message: expect.stringContaining(
          `'${join(".rulesync", "skills", "api-standards").replaceAll("\\", "/")}'`,
        ),
      }),
    ]);
  });

  it("skips a target whose per-target features leave subagents out", async () => {
    await writeConfig({ targets: { claudecode: ["skills"] } });
    await writeSubagent('claudecode:\n  skills: ["missing"]');

    expect(await check()).toEqual([]);
  });

  it("checks the simulated agentsmd target only when simulateSubagents is on", async () => {
    // agentsmd writes the shared `.agents/agents/` file, whose frontmatter
    // comes from the Antigravity sections.
    await writeSubagent('antigravity-cli:\n  skills: ["missing"]');

    await writeConfig({ targets: ["agentsmd"], features: ["subagents", "skills"] });
    expect(await check()).toEqual([]);

    await writeConfig({
      targets: ["agentsmd"],
      features: ["subagents", "skills"],
      simulateSubagents: true,
    });
    expect(await check()).toEqual([expect.objectContaining({ code: "subagents/skill-not-found" })]);
  });

  it("checks the section a target actually reads", async () => {
    // claudecode-plugin reads the `claudecode` section.
    await writeConfig({ targets: ["claudecode-plugin"], features: ["subagents", "skills"] });
    await writeSubagent('claudecode:\n  skills: ["missing"]');

    expect(await check()).toEqual([
      expect.objectContaining({
        code: "subagents/skill-not-found",
        message: expect.stringContaining("'claudecode-plugin.skills'"),
      }),
    ]);
  });

  it("checks the merged sections of the shared .agents/agents/ file", async () => {
    await writeConfig({ targets: ["antigravity-cli"], features: ["subagents", "skills"] });
    await writeSubagent('antigravity-ide:\n  skills: ["skills/missing"]');

    expect(await check()).toEqual([expect.objectContaining({ code: "subagents/skill-not-found" })]);
  });

  it("checks only the winning section when several set skills", async () => {
    await writeConfig({ targets: ["antigravity-cli"], features: ["subagents", "skills"] });
    await writeSubagent(
      [
        "antigravity-ide:",
        '  skills: ["skills/missing"]',
        "antigravity-cli:",
        '  skills: ["skills/api-standards"]',
      ].join("\n"),
    );
    await writeSkill({ name: "api-standards" });

    expect(await check()).toEqual([]);
  });

  it("reports a skill that is not generated because the skills feature is off", async () => {
    await writeConfig({ targets: ["claudecode"], features: ["subagents"] });
    await writeSubagent('claudecode:\n  skills: ["api-standards"]');
    await writeSkill({ name: "api-standards" });

    expect(await check()).toEqual([
      expect.objectContaining({ severity: "warning", code: "subagents/skill-feature-disabled" }),
    ]);
  });

  it("accepts a hand-written copy of a skill when the skills feature is off", async () => {
    // With the feature off, `generate` never sweeps the target's skill
    // directory, so the hand-placed copy stays and the tool loads it.
    await writeConfig({ targets: ["claudecode"], features: ["subagents"] });
    await writeSubagent('claudecode:\n  skills: ["api-standards"]');
    await writeSkill({ name: "api-standards" });
    await writeFileContent(
      join(testDir, ".claude", "skills", "api-standards", "SKILL.md"),
      "---\nname: api-standards\ndescription: Hand-placed copy\n---\n\nBody\n",
    );

    expect(await check()).toEqual([]);
  });

  it("ignores a hand-written copy in a skill directory another target sweeps", async () => {
    // `.agents/skills/` is shared: codexcli, with the skills feature on, does
    // not generate the skill there, so `generate --delete` removes the copy.
    await writeConfig({ targets: { "antigravity-cli": ["subagents"], codexcli: ["skills"] } });
    await writeSubagent('antigravity-cli:\n  skills: ["skills/api-standards"]');
    await writeSkill({ name: "api-standards", targets: ["antigravity-cli"] });
    await writeFileContent(
      join(testDir, ".agents", "skills", "api-standards", "SKILL.md"),
      "---\nname: api-standards\ndescription: Hand-placed copy\n---\n\nBody\n",
    );

    expect(await check()).toEqual([
      expect.objectContaining({ code: "subagents/skill-feature-disabled" }),
    ]);

    // Once codexcli generates the skill into the shared directory, it stays.
    await writeSkill({ name: "api-standards", targets: ["antigravity-cli", "codexcli"] });
    expect(await check()).toEqual([]);
  });

  it("reports a scheduled-task skill rather than the disabled skills feature", async () => {
    await writeConfig({ targets: ["claudecode"], features: ["subagents"] });
    await writeSubagent('claudecode:\n  skills: ["nightly-report"]');
    await writeSkill({ name: "nightly-report", extra: "claudecode:\n  scheduled-task: true\n" });

    expect(await check()).toEqual([
      expect.objectContaining({ code: "subagents/skill-scheduled-task" }),
    ]);
  });

  it("checks only the subagents junie reads at its nesting limits", async () => {
    // Junie reads one subdirectory level and never `skills/`.
    await writeConfig({ targets: ["junie"], features: ["subagents", "skills"] });
    await writeSubagent('junie:\n  skills: ["missing"]', join("review", "deep", "a.md"));
    await writeSubagent('junie:\n  skills: ["missing"]', join("skills", "b.md"));
    expect(await check()).toEqual([]);

    await writeSubagent('junie:\n  skills: ["missing"]', join("review", "c.md"));
    expect(await check()).toEqual([expect.objectContaining({ code: "subagents/skill-not-found" })]);
  });

  it("reports a reference to a Claude Code scheduled-task skill", async () => {
    await writeConfig({ targets: ["claudecode"], features: ["subagents", "skills"] });
    await writeSubagent('claudecode:\n  skills: ["nightly-report"]');
    await writeSkill({ name: "nightly-report", extra: "claudecode:\n  scheduled-task: true\n" });

    expect(await check()).toEqual([
      expect.objectContaining({ severity: "warning", code: "subagents/skill-scheduled-task" }),
    ]);
  });

  it("looks for hand-written skills only in the tool's own skill directory", async () => {
    // `.claude/scheduled-tasks/` is a Claude Code import root, but not where
    // Claude Code loads skills from.
    await writeConfig({ targets: ["claudecode"], features: ["subagents", "skills"] });
    await writeSubagent('claudecode:\n  skills: ["task-only"]');
    await writeFileContent(
      join(testDir, ".claude", "scheduled-tasks", "task-only", "SKILL.md"),
      "---\nname: task-only\ndescription: Scheduled task\n---\n\nBody\n",
    );

    expect(await check()).toEqual([expect.objectContaining({ code: "subagents/skill-not-found" })]);
  });

  it("matches skill names case-sensitively", async () => {
    await writeConfig({ targets: ["claudecode"], features: ["subagents", "skills"] });
    await writeSubagent('claudecode:\n  skills: ["API-Standards"]');
    await writeSkill({ name: "api-standards" });

    expect(await check()).toEqual([
      expect.objectContaining({
        code: "subagents/skill-not-found",
        message: expect.stringContaining("'API-Standards'"),
      }),
    ]);
  });

  it("skips a nested subagent the target does not generate", async () => {
    // codexcli reads a flat agents directory, so `generate` skips the nested
    // source; claudecode reads nested paths and is still checked.
    await writeConfig({ targets: ["codexcli", "claudecode"], features: ["subagents", "skills"] });
    await writeSubagent(
      ['codexcli:\n  skills: ["missing"]', 'claudecode:\n  skills: ["missing"]'].join("\n"),
      join("review", "api-implementer.md"),
    );

    expect(await check()).toEqual([
      expect.objectContaining({
        code: "subagents/skill-not-found",
        message: expect.stringContaining("'claudecode.skills'"),
      }),
    ]);
  });

  it("reports references outside the project as info only", async () => {
    await writeConfig({ targets: ["claudecode"], features: ["subagents", "skills"] });
    await writeSubagent('claudecode:\n  skills: ["my-plugin:review", "~/skills/x"]');

    const diagnostics = await check();
    expect(diagnostics.map((d) => [d.severity, d.code])).toEqual([
      ["info", "subagents/skill-reference-external"],
      ["info", "subagents/skill-reference-external"],
    ]);
  });

  it("skips sections of targets the subagent or the config does not enable", async () => {
    await writeConfig({ targets: ["claudecode", "cursor"], features: ["subagents", "skills"] });
    await writeSubagent(
      [
        'targets: ["cursor"]',
        "claudecode:",
        '  skills: ["missing"]',
        "antigravity-cli:",
        '  skills: ["skills/missing"]',
      ].join("\n"),
    );

    expect(await check()).toEqual([]);
  });

  describe("global mode", () => {
    let homeDir: string;
    let cleanupHome: () => Promise<void>;

    beforeEach(async () => {
      ({ testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true }));
      vi.stubEnv("HOME_DIR", homeDir);
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      await cleanupHome();
    });

    it("resolves a skill in the home directory's tool skill directory", async () => {
      await writeConfig({ targets: ["claudecode"], features: ["subagents"], global: true });
      await writeSubagent('claudecode:\n  skills: ["home-skill", "missing-skill"]');
      await writeFileContent(
        join(homeDir, ".claude", "skills", "home-skill", "SKILL.md"),
        "---\nname: home-skill\ndescription: Home skill\n---\n\nBody\n",
      );

      expect(await check()).toEqual([
        expect.objectContaining({
          code: "subagents/skill-not-found",
          message: expect.stringContaining("'missing-skill'"),
        }),
      ]);
    });

    it("reports a scheduled-task skill in global mode too", async () => {
      // Global scope writes it to ~/.claude/scheduled-tasks/, not a skill directory.
      await writeConfig({
        targets: ["claudecode"],
        features: ["subagents", "skills"],
        global: true,
      });
      await writeSubagent('claudecode:\n  skills: ["nightly-report"]');
      await writeSkill({
        name: "nightly-report",
        extra: "claudecode:\n  scheduled-task: true\n",
      });

      expect(await check()).toEqual([
        expect.objectContaining({ code: "subagents/skill-scheduled-task" }),
      ]);
    });

    it("skips a target that writes no subagents in global mode", async () => {
      await writeConfig({ targets: ["kiro"], features: ["subagents", "skills"], global: true });
      await writeSubagent('kiro:\n  skills: ["missing"]');

      expect(await check()).toEqual([]);
    });
  });

  it("makes doctor --strict fail on a dangling reference", async () => {
    await writeConfig({ targets: ["claudecode"], features: ["subagents", "skills"] });
    await writeSubagent('claudecode:\n  skills: ["missing-skill"]');
    const logger = createMockLogger();

    await doctorCommand(logger, {});
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("subagents/skill-not-found"));
    await expect(doctorCommand(logger, { strict: true })).rejects.toThrow(CLIError);
  });

  it("resolves the config once for every generated-output check", async () => {
    await writeConfig({ targets: ["claudecode", "codexcli"], features: ["subagents", "rules"] });
    const resolveSpy = vi.spyOn(ConfigResolver, "resolve");

    await doctorCommand(createMockLogger(), {});
    expect(resolveSpy).toHaveBeenCalledTimes(1);
  });
});
