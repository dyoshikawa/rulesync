import { join } from "node:path";

import * as smolToml from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { CodewhaleSubagent } from "./codewhale-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";

const buildRulesyncSubagent = ({
  relativeFilePath = "planner.md",
  frontmatter = {},
  body = "Plan the work.",
}: {
  relativeFilePath?: string;
  frontmatter?: Record<string, unknown>;
  body?: string;
} = {}): RulesyncSubagent =>
  new RulesyncSubagent({
    outputRoot: ".",
    relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    relativeFilePath,
    frontmatter: {
      targets: ["*"],
      name: "Planner",
      description: "Plans tasks",
      ...frontmatter,
    } as any,
    body,
    validate: false,
  });

describe("CodewhaleSubagent", () => {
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
    it("should return .codewhale/agents for both scopes", () => {
      expect(CodewhaleSubagent.getSettablePaths().relativeDirPath).toBe(
        join(".codewhale", "agents"),
      );
      expect(CodewhaleSubagent.getSettablePaths({ global: true }).relativeDirPath).toBe(
        join(".codewhale", "agents"),
      );
    });
  });

  describe("fromRulesyncSubagent", () => {
    it("should write a TOML profile with id, display_name, description and instructions", () => {
      const subagent = CodewhaleSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: join(".codewhale", "agents"),
        rulesyncSubagent: buildRulesyncSubagent({
          frontmatter: { codewhale: { model: "deepseek-chat", reasoning_effort: "high" } },
          body: "Plan the work.\nThen report.",
        }),
      });

      expect(subagent.getRelativeFilePath()).toBe("planner.toml");
      expect(smolToml.parse(subagent.getFileContent())).toEqual({
        id: "planner",
        display_name: "Planner",
        description: "Plans tasks",
        model: "deepseek-chat",
        reasoning_effort: "high",
        instructions: { text: "Plan the work.\nThen report." },
      });
    });

    it("should sanitize the profile id to Codewhale's token characters", () => {
      const subagent = CodewhaleSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: join(".codewhale", "agents"),
        rulesyncSubagent: buildRulesyncSubagent({ relativeFilePath: "code reviewer+.md" }),
      });

      expect(smolToml.parse(subagent.getFileContent()).id).toBe("code_reviewer_");
    });

    it("should give subagents with non-ASCII file names their own profile ids", () => {
      const ids = ["検証.md", "設計.md"].map((relativeFilePath) => {
        const subagent = CodewhaleSubagent.fromRulesyncSubagent({
          outputRoot: testDir,
          relativeDirPath: join(".codewhale", "agents"),
          rulesyncSubagent: buildRulesyncSubagent({ relativeFilePath }),
        });
        return smolToml.parse(subagent.getFileContent()).id;
      });

      expect(ids).toEqual(["__-30f9a0e7", "__-19f4b272"]);
    });

    it("should drop codewhale section keys Codewhale would reject, with a warning", () => {
      const logger = createMockLogger();
      const subagent = CodewhaleSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: join(".codewhale", "agents"),
        rulesyncSubagent: buildRulesyncSubagent({
          frontmatter: { codewhale: { model: "m", tools: { allow: ["*"] }, unknown: 1 } },
        }),
        logger,
      });

      const parsed = smolToml.parse(subagent.getFileContent());
      expect(parsed.model).toBe("m");
      expect(parsed).not.toHaveProperty("tools");
      expect(parsed).not.toHaveProperty("unknown");
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("tools.allow, unknown"));
    });

    it("should write the narrowing-only [tools] and [permissions] entries", () => {
      const logger = createMockLogger();
      const subagent = CodewhaleSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: join(".codewhale", "agents"),
        rulesyncSubagent: buildRulesyncSubagent({
          frontmatter: {
            codewhale: {
              base_role: "explore",
              tools: { posture: " read_only " },
              permissions: { allow_shell: false, trust: false, approval_required: true },
            },
          },
        }),
        logger,
      });

      expect(smolToml.parse(subagent.getFileContent())).toEqual({
        id: "planner",
        display_name: "Planner",
        description: "Plans tasks",
        base_role: "explore",
        tools: { posture: "read_only" },
        permissions: { allow_shell: false, trust: false, approval_required: true },
        instructions: { text: "Plan the work." },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should drop [tools] and [permissions] values that would widen access", () => {
      const logger = createMockLogger();
      const subagent = CodewhaleSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: join(".codewhale", "agents"),
        rulesyncSubagent: buildRulesyncSubagent({
          frontmatter: {
            codewhale: {
              tools: { posture: "full" },
              permissions: {
                allow_shell: true,
                trust: true,
                approval_required: false,
                network: false,
              },
            },
          },
        }),
        logger,
      });

      const parsed = smolToml.parse(subagent.getFileContent());
      expect(parsed).not.toHaveProperty("tools");
      expect(parsed).not.toHaveProperty("permissions");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          ": tools.posture, permissions.allow_shell, permissions.trust, permissions.approval_required, permissions.network.",
        ),
      );
    });

    it("should keep the narrowing entries of a table and drop a non-table value", () => {
      const logger = createMockLogger();
      const subagent = CodewhaleSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: join(".codewhale", "agents"),
        rulesyncSubagent: buildRulesyncSubagent({
          frontmatter: {
            codewhale: {
              tools: "read-only",
              permissions: { allow_shell: false, trust: true, toString: "x" },
            },
          },
        }),
        logger,
      });

      const parsed = smolToml.parse(subagent.getFileContent());
      expect(parsed).not.toHaveProperty("tools");
      expect(parsed.permissions).toEqual({ allow_shell: false });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(": tools, permissions.trust, permissions.toString."),
      );
    });

    it("should normalize Codewhale's alias spellings to the canonical keys", () => {
      const logger = createMockLogger();
      const subagent = CodewhaleSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: join(".codewhale", "agents"),
        rulesyncSubagent: buildRulesyncSubagent({
          frontmatter: {
            codewhale: { model_hint: "m", reasoning_effort: "high", thinking: "low" },
          },
        }),
        logger,
      });

      const parsed = smolToml.parse(subagent.getFileContent());
      expect(parsed.model).toBe("m");
      expect(parsed.reasoning_effort).toBe("high");
      expect(parsed).not.toHaveProperty("model_hint");
      expect(parsed).not.toHaveProperty("thinking");
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(": thinking."));
    });

    it("should report the user's spelling for a dropped alias and a duplicate alias", () => {
      const logger = createMockLogger();
      const subagent = CodewhaleSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: join(".codewhale", "agents"),
        rulesyncSubagent: buildRulesyncSubagent({
          frontmatter: { codewhale: { model_hint: "a", model_id: "b", reasoning: 3 } },
        }),
        logger,
      });

      const parsed = smolToml.parse(subagent.getFileContent());
      expect(parsed.model).toBe("a");
      expect(parsed).not.toHaveProperty("reasoning_effort");
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(": model_id, reasoning."));
    });

    it("should drop non-string section values, with a warning", () => {
      const logger = createMockLogger();
      const subagent = CodewhaleSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: join(".codewhale", "agents"),
        rulesyncSubagent: buildRulesyncSubagent({
          frontmatter: { codewhale: { model: 4.1, provider: "deepseek" } },
        }),
        logger,
      });

      const parsed = smolToml.parse(subagent.getFileContent());
      expect(parsed).not.toHaveProperty("model");
      expect(parsed.provider).toBe("deepseek");
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("model"));
    });

    it("should fall back to an escaped string for control characters and a trailing quote", () => {
      for (const body of ["a\n\u001b[1mb", "a\nit's"]) {
        const subagent = CodewhaleSubagent.fromRulesyncSubagent({
          outputRoot: testDir,
          relativeDirPath: join(".codewhale", "agents"),
          rulesyncSubagent: buildRulesyncSubagent({ body }),
        });
        expect(smolToml.parse(subagent.getFileContent())).toMatchObject({
          instructions: { text: body },
        });
      }
    });

    it("should fall back to an escaped string when the body contains a triple quote", () => {
      const subagent = CodewhaleSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: join(".codewhale", "agents"),
        rulesyncSubagent: buildRulesyncSubagent({ body: "a\n'''\nb" }),
      });

      expect(smolToml.parse(subagent.getFileContent())).toMatchObject({
        instructions: { text: "a\n'''\nb" },
      });
    });
  });

  describe("fromFile and toRulesyncSubagent", () => {
    it("should import a profile, preferring display_name and [instructions] text", async () => {
      await writeFileContent(
        join(testDir, ".codewhale", "agents", "planner.toml"),
        [
          'id = "planner"',
          'display_name = "Planner"',
          'description = "Plans tasks"',
          'reasoning_effort = "high"',
          'persona = "legacy"',
          "",
          "[instructions]",
          'text = "Plan the work."',
        ].join("\n"),
      );

      const subagent = await CodewhaleSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "planner.toml",
      });
      const rulesyncSubagent = subagent.toRulesyncSubagent();

      expect(rulesyncSubagent.getRelativeFilePath()).toBe("planner.md");
      expect(rulesyncSubagent.getFrontmatter()).toMatchObject({
        name: "Planner",
        description: "Plans tasks",
        codewhale: { reasoning_effort: "high" },
      });
      expect(rulesyncSubagent.getBody()).toBe("Plan the work.");
    });

    it("should fall back to persona and the id when newer keys are absent", async () => {
      await writeFileContent(
        join(testDir, ".codewhale", "agents", "old.toml"),
        'id = "old"\npersona = "Legacy persona"\n',
      );

      const subagent = await CodewhaleSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "old.toml",
      });
      const rulesyncSubagent = subagent.toRulesyncSubagent();

      expect(rulesyncSubagent.getFrontmatter().name).toBe("old");
      expect(rulesyncSubagent.getBody()).toBe("Legacy persona");
    });

    it("should import Codewhale's alias spellings under the canonical keys", async () => {
      await writeFileContent(
        join(testDir, ".codewhale", "agents", "scout.toml"),
        'id = "scout"\nmodel_id = "deepseek-v4"\nthinking = "high"\n',
      );

      const subagent = await CodewhaleSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "scout.toml",
      });

      expect(subagent.toRulesyncSubagent().getFrontmatter().codewhale).toEqual({
        model: "deepseek-v4",
        reasoning_effort: "high",
      });
    });

    it("should import the narrowing-only [tools] and [permissions] entries", async () => {
      await writeFileContent(
        join(testDir, ".codewhale", "agents", "reasoner.toml"),
        [
          'base_role = "explore"',
          "",
          "[tools]",
          'posture = "read-only"',
          "",
          "[permissions]",
          "allow_shell = false",
          "trust = false",
          "approval_required = false",
        ].join("\n"),
      );

      const subagent = await CodewhaleSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "reasoner.toml",
      });

      expect(subagent.toRulesyncSubagent().getFrontmatter().codewhale).toEqual({
        base_role: "explore",
        tools: { posture: "read-only" },
        permissions: { allow_shell: false, trust: false },
      });
    });

    it("should reject invalid TOML", async () => {
      await writeFileContent(join(testDir, ".codewhale", "agents", "bad.toml"), "id = ");

      await expect(
        CodewhaleSubagent.fromFile({ outputRoot: testDir, relativeFilePath: "bad.toml" }),
      ).rejects.toThrow(/Invalid TOML/);
    });
  });

  describe("Markdown profiles", () => {
    it("should import a Markdown profile, mapping tools to the role Codewhale derives", async () => {
      await writeFileContent(
        join(testDir, ".codewhale", "agents", "reviewer.md"),
        [
          "---",
          "name: reviewer",
          "description: Inspect changes for regressions",
          "tools: Read, Grep",
          "model: deepseek-v4",
          "reasoning_effort: high",
          "color: blue",
          "---",
          "Review the changed behavior and cite the relevant source.",
          "",
        ].join("\n"),
      );

      const subagent = await CodewhaleSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "reviewer.md",
      });
      const rulesyncSubagent = subagent.toRulesyncSubagent();

      expect(rulesyncSubagent.getRelativeFilePath()).toBe("reviewer.md");
      expect(rulesyncSubagent.getFrontmatter()).toEqual({
        targets: ["*"],
        name: "reviewer",
        description: "Inspect changes for regressions",
        codewhale: { base_role: "explore", model: "deepseek-v4", reasoning_effort: "high" },
      });
      expect(rulesyncSubagent.getBody()).toBe(
        "Review the changed behavior and cite the relevant source.",
      );
    });

    it.each([
      { tools: "Read, Edit", role: "implement" },
      { tools: "Bash", role: "test" },
      { tools: "[Read, Glob]", role: "explore" },
    ])("should map tools $tools to base_role $role", async ({ tools, role }) => {
      await writeFileContent(
        join(testDir, ".codewhale", "agents", "agent.md"),
        `---\ntools: ${tools}\n---\nDo it.\n`,
      );

      const subagent = await CodewhaleSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "agent.md",
      });

      expect(subagent.toRulesyncSubagent().getFrontmatter().codewhale).toEqual({
        base_role: role,
      });
    });

    it("should fall back to the file stem and drop a model Codewhale ignores", async () => {
      await writeFileContent(
        join(testDir, ".codewhale", "agents", "helper.md"),
        "---\nmodel: sonnet\n---\nHelp.\n",
      );

      const subagent = await CodewhaleSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "helper.md",
      });
      const frontmatter = subagent.toRulesyncSubagent().getFrontmatter();

      expect(frontmatter.name).toBe("helper");
      expect(frontmatter.codewhale).toBeUndefined();
    });

    it("should reject a Markdown file without frontmatter", async () => {
      await writeFileContent(join(testDir, ".codewhale", "agents", "notes.md"), "# Notes\n");

      await expect(
        CodewhaleSubagent.fromFile({ outputRoot: testDir, relativeFilePath: "notes.md" }),
      ).rejects.toThrow(/Invalid Markdown profile/);
    });

    it("should own TOML files and only Markdown files that open with frontmatter", async () => {
      const dir = join(".codewhale", "agents");
      await writeFileContent(join(testDir, dir, "notes.md"), "# Notes\n");
      await writeFileContent(join(testDir, dir, "reviewer.md"), "---\nname: reviewer\n---\n");

      const owned = (relativeFilePath: string) =>
        CodewhaleSubagent.isFileOwned({
          outputRoot: testDir,
          relativeDirPath: dir,
          relativeFilePath,
        });

      expect(await owned("planner.toml")).toBe(true);
      expect(await owned("reviewer.md")).toBe(true);
      expect(await owned("notes.md")).toBe(false);
    });

    it("should warn when a generated profile id is taken by a Markdown profile", async () => {
      const dir = join(testDir, ".codewhale", "agents");
      await writeFileContent(join(dir, "review.md"), "---\nname: Planner\n---\nReview.\n");
      await writeFileContent(join(dir, "other.md"), "---\nname: other\n---\nOther.\n");
      await writeFileContent(join(dir, "notes.md"), "# planner\n");
      const logger = createMockLogger();

      await CodewhaleSubagent.warnAboutConflictingFiles({
        toolSubagents: [
          CodewhaleSubagent.fromRulesyncSubagent({
            outputRoot: testDir,
            relativeDirPath: join(".codewhale", "agents"),
            rulesyncSubagent: buildRulesyncSubagent(),
          }),
          CodewhaleSubagent.fromRulesyncSubagent({
            outputRoot: testDir,
            relativeDirPath: join(".codewhale", "agents"),
            rulesyncSubagent: buildRulesyncSubagent({ relativeFilePath: "builder.md" }),
          }),
        ],
        logger,
      });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `profile id "planner" of ${join(".codewhale", "agents", "planner.toml")} is also declared by the Markdown profile ${join(".codewhale", "agents", "review.md")}`,
        ),
      );
    });

    it("should read frontmatter values as strings the way Codewhale does", async () => {
      await writeFileContent(
        join(testDir, ".codewhale", "agents", "123.md"),
        [
          "---",
          "Name: 123",
          "description: Use when: reviewing",
          "tools:",
          "  - Read",
          "  - Edit",
          "---",
          "Review.",
        ].join("\n"),
      );

      const subagent = await CodewhaleSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "123.md",
      });
      const rulesyncSubagent = subagent.toRulesyncSubagent();

      expect(rulesyncSubagent.getFrontmatter()).toEqual({
        targets: ["*"],
        name: "123",
        description: "Use when: reviewing",
        codewhale: { base_role: "implement" },
      });
    });

    it("should not write a base_role for an empty tools list", async () => {
      await writeFileContent(
        join(testDir, ".codewhale", "agents", "agent.md"),
        '---\ntools: ""\n---\nDo it.\n',
      );

      const subagent = await CodewhaleSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "agent.md",
      });

      expect(subagent.toRulesyncSubagent().getFrontmatter().codewhale).toBeUndefined();
    });

    it("should name the rulesync file after a name that is a valid profile id", async () => {
      await writeFileContent(
        join(testDir, ".codewhale", "agents", "foo.md"),
        "---\nname: reviewer\n---\nReview.\n",
      );

      const subagent = await CodewhaleSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "foo.md",
      });
      const rulesyncSubagent = subagent.toRulesyncSubagent();

      expect(rulesyncSubagent.getRelativeFilePath()).toBe("reviewer.md");
      expect(
        CodewhaleSubagent.fromRulesyncSubagent({
          outputRoot: testDir,
          relativeDirPath: join(".codewhale", "agents"),
          rulesyncSubagent,
        }).getRelativeFilePath(),
      ).toBe("reviewer.toml");
    });

    it.each(["..", ".", "a/b", "two words"])(
      "should keep the file stem for the name %j and warn that the id changes",
      async (name) => {
        const dir = join(".codewhale", "agents");
        await writeFileContent(
          join(testDir, dir, "foo.md"),
          `---\nname: ${JSON.stringify(name)}\n---\nReview.\n`,
        );
        const logger = createMockLogger();

        expect(
          await CodewhaleSubagent.isFileOwned({
            outputRoot: testDir,
            relativeDirPath: dir,
            relativeFilePath: "foo.md",
            logger,
          }),
        ).toBe(true);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('the regenerated profile id is "foo"'),
        );

        const subagent = await CodewhaleSubagent.fromFile({
          outputRoot: testDir,
          relativeFilePath: "foo.md",
        });
        const rulesyncSubagent = subagent.toRulesyncSubagent();
        expect(rulesyncSubagent.getRelativeFilePath()).toBe("foo.md");
        expect(rulesyncSubagent.getFrontmatter().name).toBe(name);
      },
    );

    it("should warn about frontmatter keys Codewhale refuses, matching keys case-insensitively", async () => {
      const dir = join(".codewhale", "agents");
      await writeFileContent(
        join(testDir, dir, "reviewer.md"),
        "---\nNAME: reviewer\nDescription: Reviews\nskills: x\nHooks: plan\n---\nReview.\n",
      );
      const logger = createMockLogger();

      expect(
        await CodewhaleSubagent.isFileOwned({
          outputRoot: testDir,
          relativeDirPath: dir,
          relativeFilePath: "reviewer.md",
          logger,
        }),
      ).toBe(true);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("frontmatter keys hooks, skills"),
      );
    });

    it("should keep decoded control characters of a profile out of the warnings", async () => {
      const dir = join(".codewhale", "agents");
      await writeFileContent(
        join(testDir, dir, "reviewer.md"),
        `---\nname: "a\\e[2J\\nfake line"\nba\u001b[31md: x\n---\nReview.\n`,
      );
      const logger = createMockLogger();

      expect(
        await CodewhaleSubagent.isFileOwned({
          outputRoot: testDir,
          relativeDirPath: dir,
          relativeFilePath: "reviewer.md",
          logger,
        }),
      ).toBe(true);
      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      expect(warnings).toHaveLength(2);
      for (const warning of warnings) {
        // oxlint-disable-next-line no-control-regex
        expect(warning).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      }
      expect(warnings[1]).toContain("is not a valid profile id");
    });

    it("should warn about a value Codewhale cannot read and still import the profile", async () => {
      const dir = join(".codewhale", "agents");
      await writeFileContent(
        join(testDir, dir, "reviewer.md"),
        "---\nname: reviewer\ntools: [Read, 1]\n---\nReview.\n",
      );
      const logger = createMockLogger();

      expect(
        await CodewhaleSubagent.isFileOwned({
          outputRoot: testDir,
          relativeDirPath: dir,
          relativeFilePath: "reviewer.md",
          logger,
        }),
      ).toBe(true);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("frontmatter `tools` sequence items must be strings"),
      );
    });

    it("should import a Claude-style multi-line description without a false key warning", async () => {
      const dir = join(".codewhale", "agents");
      await writeFileContent(
        join(testDir, dir, "reviewer.md"),
        [
          "---",
          "description: Use this agent when",
          "the user asks.",
          "<example>Context: foo</example>",
          "tools: Read",
          "---",
          "Review.",
        ].join("\n"),
      );
      const logger = createMockLogger();

      expect(
        await CodewhaleSubagent.isFileOwned({
          outputRoot: testDir,
          relativeDirPath: dir,
          relativeFilePath: "reviewer.md",
          logger,
        }),
      ).toBe(true);
      expect(logger.warn).not.toHaveBeenCalled();
      const subagent = await CodewhaleSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "reviewer.md",
      });
      expect(subagent.toRulesyncSubagent().getFrontmatter()).toMatchObject({
        description: "Use this agent when\nthe user asks.\n<example>Context: foo</example>",
        codewhale: { base_role: "explore" },
      });
    });

    it("should leave out a Markdown profile without a closing fence, with a warning", async () => {
      const dir = join(".codewhale", "agents");
      await writeFileContent(join(testDir, dir, "broken.md"), "---\nname: broken\nBody.\n");
      const logger = createMockLogger();

      expect(
        await CodewhaleSubagent.isFileOwned({
          outputRoot: testDir,
          relativeDirPath: dir,
          relativeFilePath: "broken.md",
          logger,
        }),
      ).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("missing frontmatter closing delimiter"),
      );
    });

    it("should detect a clash with a profile a YAML parser could not read, or one without a closing fence", async () => {
      const dir = join(testDir, ".codewhale", "agents");
      await writeFileContent(
        join(dir, "review.md"),
        "---\nname: planner\ndescription: Use when: planning\n---\nPlan.\n",
      );
      await writeFileContent(join(dir, "builder.md"), "---\nname: other\nno closing fence\n");
      const logger = createMockLogger();

      await CodewhaleSubagent.warnAboutConflictingFiles({
        toolSubagents: [
          CodewhaleSubagent.fromRulesyncSubagent({
            outputRoot: testDir,
            relativeDirPath: join(".codewhale", "agents"),
            rulesyncSubagent: buildRulesyncSubagent(),
          }),
          CodewhaleSubagent.fromRulesyncSubagent({
            outputRoot: testDir,
            relativeDirPath: join(".codewhale", "agents"),
            rulesyncSubagent: buildRulesyncSubagent({ relativeFilePath: "builder.md" }),
          }),
        ],
        logger,
      });

      // The two clashes, and the unreadable profile itself.
      expect(logger.warn).toHaveBeenCalledTimes(3);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('profile id "planner"'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('profile id "builder"'));
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `${join(".codewhale", "agents", "builder.md")} opens a frontmatter`,
        ),
      );
    });

    it("should warn about a Markdown profile whose frontmatter is never closed", async () => {
      const dir = join(testDir, ".codewhale", "agents");
      await writeFileContent(join(dir, "broken.md"), "---\nname: broken\ndescription: x\n\nBody\n");
      await writeFileContent(join(dir, "fine.md"), "---\nname: fine\n---\nBody\n");
      await writeFileContent(join(dir, "README.md"), "# Notes\n");
      const logger = createMockLogger();

      await CodewhaleSubagent.warnAboutConflictingFiles({
        toolSubagents: [
          CodewhaleSubagent.fromRulesyncSubagent({
            outputRoot: testDir,
            relativeDirPath: join(".codewhale", "agents"),
            rulesyncSubagent: buildRulesyncSubagent(),
          }),
        ],
        logger,
      });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        `The Codewhale Markdown profile ${join(".codewhale", "agents", "broken.md")} opens a frontmatter block but has no closing \`---\` line. Codewhale cannot read it: it leaves the profile out, and refuses to save any agent profile in ${join(".codewhale", "agents")} while the file is there. Close the frontmatter, or remove the file.`,
      );
    });

    it("should not warn when the agents directory does not exist", async () => {
      const logger = createMockLogger();

      await CodewhaleSubagent.warnAboutConflictingFiles({
        toolSubagents: [
          CodewhaleSubagent.fromRulesyncSubagent({
            outputRoot: testDir,
            relativeDirPath: join(".codewhale", "agents"),
            rulesyncSubagent: buildRulesyncSubagent(),
          }),
        ],
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe("isTargetedByRulesyncSubagent", () => {
    it("should honor the codewhale target and the wildcard", () => {
      expect(
        CodewhaleSubagent.isTargetedByRulesyncSubagent(
          buildRulesyncSubagent({ frontmatter: { targets: ["codewhale"] } }),
        ),
      ).toBe(true);
      expect(
        CodewhaleSubagent.isTargetedByRulesyncSubagent(
          buildRulesyncSubagent({ frontmatter: { targets: ["cursor"] } }),
        ),
      ).toBe(false);
    });
  });
});
