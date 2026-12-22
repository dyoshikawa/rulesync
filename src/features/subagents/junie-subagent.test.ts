import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { stringifyFrontmatter } from "../../utils/frontmatter.js";
import * as v from "../../utils/valibot.js";
import {
  JunieSubagent,
  type JunieSubagentFrontmatter,
  JunieSubagentFrontmatterSchema,
  normalizeJunieName,
} from "./junie-subagent.js";
import { RulesyncSubagent, type RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";

describe("JunieSubagentFrontmatterSchema", () => {
  it("should accept valid frontmatter with required fields only", () => {
    const validFrontmatter = {
      description: "A test agent",
    };

    expect(() => v.parse(JunieSubagentFrontmatterSchema, validFrontmatter)).not.toThrow();
  });

  it("should accept valid frontmatter without name", () => {
    const frontmatter = {
      description: "test-agent",
    };

    expect(() => v.parse(JunieSubagentFrontmatterSchema, frontmatter)).not.toThrow();
    const result = v.parse(JunieSubagentFrontmatterSchema, frontmatter);
    expect(result.name).toBeUndefined();
  });

  it("should accept frontmatter missing description (optional upstream)", () => {
    const missingDescription = {
      name: "A test agent",
    };
    expect(() => v.parse(JunieSubagentFrontmatterSchema, missingDescription)).not.toThrow();
  });

  it("should reject non-string name", () => {
    const invalidName = { name: 123, description: "A test agent" };
    expect(() => v.parse(JunieSubagentFrontmatterSchema, invalidName)).toThrow();
  });

  it("should accept the full documented field set", () => {
    const frontmatter = {
      description: "Review a change and propose a safe patch",
      name: "code-review-helper",
      tools: ["Read", "Grep", "Edit"],
      disallowedTools: ["Bash", "WebSearch"],
      mcpServers: ["github"],
      model: "sonnet",
      reasoningLevel: "high",
      maxTurns: 20,
      skills: ["kotlin", "writerside"],
      allowPromptArgument: true,
      permissionMode: "acceptEdits",
    };

    expect(() => v.parse(JunieSubagentFrontmatterSchema, frontmatter)).not.toThrow();
    const result = v.parse(JunieSubagentFrontmatterSchema, frontmatter);
    expect(result.tools).toEqual(["Read", "Grep", "Edit"]);
    expect(result.maxTurns).toBe(20);
    expect(result.allowPromptArgument).toBe(true);
    expect(result.reasoningLevel).toBe("high");
    expect(result.permissionMode).toBe("acceptEdits");
  });

  it("should reject a non-numeric maxTurns and non-boolean allowPromptArgument", () => {
    expect(() =>
      v.parse(JunieSubagentFrontmatterSchema, { description: "x", maxTurns: "twenty" }),
    ).toThrow();
    expect(() =>
      v.parse(JunieSubagentFrontmatterSchema, { description: "x", allowPromptArgument: "yes" }),
    ).toThrow();
  });
});

describe("normalizeJunieName", () => {
  it.each([
    ["Code Reviewer", "code-reviewer"],
    ["Code  Reviewer", "code-reviewer"],
    ["Code\tReviewer", "code-reviewer"],
    ["Code \t\n Reviewer", "code-reviewer"],
    ["  Code Reviewer ", "code-reviewer"],
    ["\tReviewer\n", "reviewer"],
    ["", ""],
    ["   ", ""],
    ["\t\n", ""],
  ])("should normalize %j to %j", (input, expected) => {
    expect(normalizeJunieName(input)).toBe(expected);
  });

  it.each(["code-reviewer", "reviewer_2", "a", "0-agent"])(
    "should leave the already-normalized name %j unchanged",
    (name) => {
      expect(normalizeJunieName(name)).toBe(name);
    },
  );
});

describe("JunieSubagent", () => {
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

  it("should return settable paths", () => {
    expect(JunieSubagent.getSettablePaths()).toEqual({
      relativeDirPath: join(".junie", "agents"),
      importDirPaths: [".agents"],
    });
  });

  it("should return the same .junie/agents path for global mode", () => {
    // Junie subagents support global mode (~/.junie/agents/); the relative path is
    // identical to project mode, only the resolved outputRoot differs.
    expect(JunieSubagent.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: join(".junie", "agents"),
      importDirPaths: [".agents"],
    });
  });

  describe("constructor", () => {
    it("should create instance with valid parameters", () => {
      const frontmatter: JunieSubagentFrontmatter = {
        name: "test-agent",
        description: "A test agent",
      };

      const subagent = new JunieSubagent({
        outputRoot: testDir,
        relativeDirPath: ".junie/agents",
        relativeFilePath: "test-agent.md",
        frontmatter,
        body: "Test agent body content",
        fileContent: stringifyFrontmatter("Test agent body content", frontmatter),
        validate: true,
      });

      expect(subagent).toBeInstanceOf(JunieSubagent);
      expect(subagent.getFrontmatter()).toEqual(frontmatter);
      expect(subagent.getBody()).toBe("Test agent body content");
    });

    it("should throw error with invalid frontmatter when validation enabled", () => {
      const invalidFrontmatter = { description: 123 } as any;

      expect(() => {
        // oxlint-disable-next-line eslint/no-new
        new JunieSubagent({
          outputRoot: testDir,
          relativeDirPath: ".junie/agents",
          relativeFilePath: "test-agent.md",
          frontmatter: invalidFrontmatter,
          body: "body",
          fileContent: "",
          validate: true,
        });
      }).toThrow();
    });

    it("should not validate when validation is disabled", () => {
      const invalidFrontmatter = { name: 123, description: "desc" } as any;

      expect(() => {
        // oxlint-disable-next-line eslint/no-new
        new JunieSubagent({
          outputRoot: testDir,
          relativeDirPath: ".junie/agents",
          relativeFilePath: "test-agent.md",
          frontmatter: invalidFrontmatter,
          body: "body",
          fileContent: "",
          validate: false,
        });
      }).not.toThrow();
    });
  });

  describe("toRulesyncSubagent", () => {
    it("should convert to RulesyncSubagent without extra fields", () => {
      const frontmatter: JunieSubagentFrontmatter = {
        name: "test-agent",
        description: "A test agent",
      };

      const body = "Agent body content";
      const subagent = new JunieSubagent({
        outputRoot: testDir,
        relativeDirPath: ".junie/agents",
        relativeFilePath: "test-agent.md",
        frontmatter,
        body,
        fileContent: stringifyFrontmatter(body, frontmatter),
      });

      const rulesyncSubagent = subagent.toRulesyncSubagent();

      expect(rulesyncSubagent).toBeInstanceOf(RulesyncSubagent);

      const rulesyncFrontmatter = rulesyncSubagent.getFrontmatter();
      expect(rulesyncFrontmatter.targets).toEqual(["*"]);
      expect(rulesyncFrontmatter.name).toBe("test-agent");
      expect(rulesyncFrontmatter.description).toBe("A test agent");
      expect(rulesyncFrontmatter.junie).toBeUndefined();
      expect(rulesyncSubagent.getBody()).toBe(body);
      expect(rulesyncSubagent.getRelativeDirPath()).toBe(RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH);
      expect(rulesyncSubagent.getRelativeFilePath()).toBe("test-agent.md");
    });
  });

  describe("effort alias", () => {
    it.each([
      { label: "only effort", extra: { effort: "high" } },
      {
        label: "both, effort winning as Junie does",
        extra: { reasoningLevel: "low", effort: "high" },
      },
    ])("folds effort into reasoningLevel on import ($label)", ({ extra }) => {
      const frontmatter: JunieSubagentFrontmatter = { name: "a", description: "d", ...extra };
      const subagent = new JunieSubagent({
        outputRoot: testDir,
        relativeDirPath: ".junie/agents",
        relativeFilePath: "a.md",
        frontmatter,
        body: "b",
        fileContent: stringifyFrontmatter("b", frontmatter),
      });
      expect(subagent.toRulesyncSubagent().getFrontmatter().junie).toEqual({
        reasoningLevel: "high",
      });
    });
  });

  describe("fromRulesyncSubagent", () => {
    it("should convert from RulesyncSubagent", () => {
      const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
        targets: ["junie"],
        name: "test-agent",
        description: "A test agent",
      };

      const body = "Agent body content";
      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-agent.md",
        frontmatter: rulesyncFrontmatter,
        body,
      });

      const junieSubagent = JunieSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: JunieSubagent.getSettablePaths().relativeDirPath,
        rulesyncSubagent,
        validate: true,
      }) as JunieSubagent;

      expect(junieSubagent).toBeInstanceOf(JunieSubagent);
      expect(junieSubagent.getFrontmatter().name).toBe("test-agent");
      expect(junieSubagent.getFrontmatter().description).toBe("A test agent");
      expect(junieSubagent.getBody()).toBe(body);
      expect(junieSubagent.getRelativeDirPath()).toBe(join(".junie", "agents"));
      expect(junieSubagent.getRelativeFilePath()).toBe("test-agent.md");
    });

    it("round-trips the documented fields through the junie section", () => {
      const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
        targets: ["junie"],
        name: "code-review-helper",
        description: "Review a change",
        junie: {
          tools: ["Read", "Grep"],
          disallowedTools: ["Bash"],
          mcpServers: ["github"],
          model: "sonnet",
          reasoningLevel: "high",
          maxTurns: 20,
          skills: ["kotlin"],
          allowPromptArgument: true,
        },
      };

      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "code-review-helper.md",
        frontmatter: rulesyncFrontmatter,
        body: "body",
      });

      const junieSubagent = JunieSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: JunieSubagent.getSettablePaths().relativeDirPath,
        rulesyncSubagent,
        validate: true,
      }) as JunieSubagent;

      const fm = junieSubagent.getFrontmatter();
      expect(fm.tools).toEqual(["Read", "Grep"]);
      expect(fm.mcpServers).toEqual(["github"]);
      expect(fm.reasoningLevel).toBe("high");
      expect(fm.maxTurns).toBe(20);
      expect(fm.allowPromptArgument).toBe(true);

      // Round-trips back into the rulesync junie section.
      const back = junieSubagent.toRulesyncSubagent().getFrontmatter().junie as Record<
        string,
        unknown
      >;
      expect(back.tools).toEqual(["Read", "Grep"]);
      expect(back.maxTurns).toBe(20);
    });

    it("should not allow junie section to overwrite top-level name and description", () => {
      const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
        targets: ["junie"],
        name: "rulesync-name",
        description: "rulesync-description",
        junie: {
          name: "junie-name",
          description: "junie-description",
          // other fields should be preserved
          extraField: "value",
        },
      };

      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-agent.md",
        frontmatter: rulesyncFrontmatter,
        body: "body",
      });

      const junieSubagent = JunieSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: join(".junie", "agents"),
        rulesyncSubagent,
        validate: true,
      }) as JunieSubagent;

      const junieFrontmatter = junieSubagent.getFrontmatter();
      expect(junieFrontmatter.name).toBe("rulesync-name");
      expect(junieFrontmatter.description).toBe("rulesync-description");
      expect((junieFrontmatter as any).extraField).toBe("value");
    });

    it("should use default outputRoot when not provided", () => {
      const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
        targets: ["junie"],
        name: "test-agent",
        description: "A test agent",
      };

      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-agent.md",
        frontmatter: rulesyncFrontmatter,
        body: "content",
      });

      const junieSubagent = JunieSubagent.fromRulesyncSubagent({
        rulesyncSubagent,
        relativeDirPath: JunieSubagent.getSettablePaths().relativeDirPath,
      });

      expect(junieSubagent.getOutputRoot()).toBe(testDir);
    });
  });

  describe("isTargetedByRulesyncSubagent", () => {
    it("should return true for wildcard target", () => {
      const rulesyncSubagent = new RulesyncSubagent({
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: { targets: ["*"], name: "Test", description: "Test" },
        body: "Body",
      });

      expect(JunieSubagent.isTargetedByRulesyncSubagent(rulesyncSubagent)).toBe(true);
    });

    it("should return true for junie target", () => {
      const rulesyncSubagent = new RulesyncSubagent({
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: { targets: ["junie"], name: "Test", description: "Test" },
        body: "Body",
      });

      expect(JunieSubagent.isTargetedByRulesyncSubagent(rulesyncSubagent)).toBe(true);
    });

    it("should return false for different target", () => {
      const rulesyncSubagent = new RulesyncSubagent({
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test.md",
        frontmatter: { targets: ["claudecode"], name: "Test", description: "Test" },
        body: "Body",
      });

      expect(JunieSubagent.isTargetedByRulesyncSubagent(rulesyncSubagent)).toBe(false);
    });
  });

  describe("fromFile", () => {
    it.each([
      ["explicit.md", { name: "Code Reviewer" }],
      ["Code Reviewer.md", {}],
      ["Code Reviewer.agent.md", {}],
      ["padded.md", { name: "  Code\tReviewer " }],
      [" Code  Reviewer .md", {}],
      ["Code Reviewer.md", { name: "" }],
      ["Code Reviewer.md", { name: "   " }],
    ])("should import the normalized Junie name from %s", async (relativeFilePath, frontmatter) => {
      await writeFileContent(
        join(testDir, ".junie", "agents", relativeFilePath),
        stringifyFrontmatter("Review code changes.", frontmatter),
      );

      const subagent = await JunieSubagent.fromFile({ outputRoot: testDir, relativeFilePath });
      const rulesyncSubagent = subagent.toRulesyncSubagent();

      expect(rulesyncSubagent.getFrontmatter().name).toBe("code-reviewer");
      const regenerated = JunieSubagent.fromRulesyncSubagent({
        rulesyncSubagent,
        relativeDirPath: join(".junie", "agents"),
      }) as JunieSubagent;
      expect(regenerated.getFrontmatter().name).toBe("code-reviewer");
    });

    it("should load subagent from file", async () => {
      const frontmatter: JunieSubagentFrontmatter = {
        name: "file-test-agent",
        description: "An agent loaded from file",
      };

      const body = "This is the agent content from file";
      const fileContent = stringifyFrontmatter(body, frontmatter);

      const agentsDir = join(testDir, ".junie", "agents");
      const filePath = join(agentsDir, "file-test-agent.md");

      await writeFileContent(filePath, fileContent);

      const subagent = await JunieSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "file-test-agent.md",
        validate: true,
      });

      expect(subagent).toBeInstanceOf(JunieSubagent);
      expect(subagent.getFrontmatter()).toEqual(frontmatter);
      expect(subagent.getBody()).toBe(body);
      expect(subagent.getRelativeFilePath()).toBe("file-test-agent.md");
      expect(subagent.getRelativeDirPath()).toBe(join(".junie", "agents"));
      expect(subagent.getOutputRoot()).toBe(testDir);
    });

    it("should derive a missing description from the first non-heading paragraph", async () => {
      const fileContent = stringifyFrontmatter(
        "# Reviewer\n\nReviews pull requests\nfor style.\n\nMore text.",
        { name: "no-description" },
      );
      await writeFileContent(join(testDir, ".junie", "agents", "no-description.md"), fileContent);

      const subagent = await JunieSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "no-description.md",
        validate: true,
      });

      expect(subagent.getFrontmatter().description).toBe("Reviews pull requests for style.");
    });

    it.each([
      ["a YAML null", "---\nname: nullish\ndescription:\n---\n"],
      ["a blank string", '---\nname: nullish\ndescription: "  "\n---\n'],
    ])("should treat %s description as missing and derive it", async (_label, header) => {
      await writeFileContent(
        join(testDir, ".junie", "agents", "nullish.md"),
        `${header}Derived from the body.\n`,
      );

      const subagent = await JunieSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "nullish.md",
        validate: true,
      });

      expect(subagent.getFrontmatter().description).toBe("Derived from the body.");
    });

    it("should truncate a derived description to 1,024 characters", async () => {
      const longParagraph = "a".repeat(1500);
      await writeFileContent(join(testDir, ".junie", "agents", "long.md"), longParagraph);

      const subagent = await JunieSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "long.md",
        validate: true,
      });

      expect(subagent.getFrontmatter().description).toBe("a".repeat(1024));
    });

    it("should import a file without frontmatter or paragraph and no description", async () => {
      await writeFileContent(
        join(testDir, ".junie", "agents", "bare.agent.md"),
        "# Only a title\n",
      );

      const subagent = await JunieSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "bare.agent.md",
        validate: true,
      });

      expect(subagent.getFrontmatter().description).toBeUndefined();
      const rulesyncFrontmatter = subagent.toRulesyncSubagent().getFrontmatter();
      // Junie strips `.agent.md` as well as `.md` when deriving the name.
      expect(rulesyncFrontmatter.name).toBe("bare");
      expect(rulesyncFrontmatter.description).toBeUndefined();
    });

    it("should trim body content", async () => {
      const frontmatter: JunieSubagentFrontmatter = {
        name: "trim-agent",
        description: "Test trimming",
      };

      const bodyWithWhitespace = "\n\n  body content  \n\n";
      const fileContent = stringifyFrontmatter(bodyWithWhitespace, frontmatter);

      const agentsDir = join(testDir, ".junie", "agents");
      const filePath = join(agentsDir, "trim-agent.md");

      await writeFileContent(filePath, fileContent);

      const subagent = await JunieSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "trim-agent.md",
        validate: true,
      });

      expect(subagent.getBody()).toBe("body content");
    });

    it("should load subagent from the .agents import root when relativeDirPath is given", async () => {
      // Junie also discovers subagents from the cross-tool `.agents/` directory.
      const frontmatter: JunieSubagentFrontmatter = {
        name: "shared-agent",
        description: "An agent loaded from the shared .agents directory",
      };

      const body = "Shared agent body";
      const fileContent = stringifyFrontmatter(body, frontmatter);

      const filePath = join(testDir, ".agents", "shared-agent.md");
      await writeFileContent(filePath, fileContent);

      const subagent = await JunieSubagent.fromFile({
        outputRoot: testDir,
        relativeDirPath: ".agents",
        relativeFilePath: "shared-agent.md",
        validate: true,
      });

      expect(subagent).toBeInstanceOf(JunieSubagent);
      expect(subagent.getFrontmatter()).toEqual(frontmatter);
      expect(subagent.getBody()).toBe(body);
      expect(subagent.getRelativeDirPath()).toBe(".agents");
    });
  });
});
