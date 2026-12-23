import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { stringifyFrontmatter } from "../../utils/frontmatter.js";
import * as v from "../../utils/valibot.js";
import { CursorSubagent } from "./cursor-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";
import {
  SimulatedSubagentFrontmatter,
  SimulatedSubagentFrontmatterSchema,
} from "./simulated-subagent.js";

describe("CursorSubagent", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  const validMarkdownContent = `---
name: Test Cursor Agent
description: Test cursor agent description
---

This is the body of the cursor agent.
It can be multiline.`;

  const invalidMarkdownContent = `---
name: Invalid Agent
readonly: "yes"
---

Body content`;

  const markdownWithoutFrontmatter = `This is just plain content without frontmatter.`;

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

  describe("getSettablePaths", () => {
    it("should return correct paths for cursor subagents", () => {
      const paths = CursorSubagent.getSettablePaths();
      expect(paths).toEqual({
        relativeDirPath: ".cursor/agents",
      });
    });

    it("should return correct paths for global mode", () => {
      const paths = CursorSubagent.getSettablePaths({ global: true });
      expect(paths).toEqual({
        relativeDirPath: ".cursor/agents",
      });
    });
  });

  describe("constructor", () => {
    it("should create instance with valid markdown content", () => {
      const frontmatter = {
        name: "Test Cursor Agent",
        description: "Test cursor agent description",
      };
      const body = "This is the body of the cursor agent.\nIt can be multiline.";
      const subagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "test-agent.md",
        frontmatter,
        body,
        fileContent: stringifyFrontmatter(body, frontmatter),
        validate: true,
      });

      expect(subagent).toBeInstanceOf(CursorSubagent);
      expect(subagent.getBody()).toBe(
        "This is the body of the cursor agent.\nIt can be multiline.",
      );
      expect(subagent.getFrontmatter()).toEqual({
        name: "Test Cursor Agent",
        description: "Test cursor agent description",
      });
    });

    it("should create instance with empty name and description", () => {
      const frontmatter = {
        name: "",
        description: "",
      };
      const body = "This is a cursor agent without name or description.";
      const subagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "test-agent.md",
        frontmatter,
        body,
        fileContent: stringifyFrontmatter(body, frontmatter),
        validate: true,
      });

      expect(subagent.getBody()).toBe("This is a cursor agent without name or description.");
      expect(subagent.getFrontmatter()).toEqual({
        name: "",
        description: "",
      });
    });

    it("should create instance without validation when validate is false", () => {
      const frontmatter = {
        name: "Test Agent",
        description: "Test description",
      };
      const body = "Test body";
      const subagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "test-agent.md",
        frontmatter,
        body,
        fileContent: stringifyFrontmatter(body, frontmatter),
        validate: false,
      });

      expect(subagent).toBeInstanceOf(CursorSubagent);
    });

    it("should throw error for invalid frontmatter when validation is enabled", () => {
      const frontmatter = {
        name: 123,
      } as unknown as SimulatedSubagentFrontmatter;
      const body = "Body content";
      expect(
        () =>
          new CursorSubagent({
            outputRoot: testDir,
            relativeDirPath: ".cursor/agents",
            relativeFilePath: "invalid-agent.md",
            frontmatter,
            body,
            fileContent: stringifyFrontmatter(body, frontmatter),
            validate: true,
          }),
      ).toThrow();
    });
  });

  describe("getBody", () => {
    it("should return the body content", () => {
      const frontmatter = {
        name: "Test Agent",
        description: "Test description",
      };
      const body = "This is the body content.\nWith multiple lines.";
      const subagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "test-agent.md",
        frontmatter,
        body,
        fileContent: stringifyFrontmatter(body, frontmatter),
        validate: true,
      });

      expect(subagent.getBody()).toBe("This is the body content.\nWith multiple lines.");
    });
  });

  describe("getFrontmatter", () => {
    it("should return frontmatter with name and description", () => {
      const frontmatter = {
        name: "Test Cursor Agent",
        description: "Test cursor agent",
      };
      const body = "Test body";
      const subagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "test-agent.md",
        frontmatter,
        body,
        fileContent: stringifyFrontmatter(body, frontmatter),
        validate: true,
      });

      const result = subagent.getFrontmatter();
      expect(result).toEqual({
        name: "Test Cursor Agent",
        description: "Test cursor agent",
      });
    });
  });

  describe("toRulesyncSubagent", () => {
    it("should convert CursorSubagent to RulesyncSubagent", () => {
      const subagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "test-agent.md",
        frontmatter: {
          name: "Test Agent",
          description: "Test description",
        },
        body: "Test body",
        fileContent: "---\nname: Test Agent\ndescription: Test description\n---\n\nTest body",
        validate: true,
      });

      const rulesyncSubagent = subagent.toRulesyncSubagent();
      expect(rulesyncSubagent).toBeInstanceOf(RulesyncSubagent);
      expect(rulesyncSubagent.getFrontmatter().name).toBe("Test Agent");
      expect(rulesyncSubagent.getFrontmatter().description).toBe("Test description");
      expect(rulesyncSubagent.getBody()).toBe("Test body");
    });
  });

  describe("fromRulesyncSubagent", () => {
    it("should create CursorSubagent from RulesyncSubagent", () => {
      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-agent.md",
        frontmatter: {
          targets: ["cursor"],
          name: "Test Agent",
          description: "Test description from rulesync",
        },
        body: "Test agent content",
        validate: true,
      });

      const cursorSubagent = CursorSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        rulesyncSubagent,
        validate: true,
      }) as CursorSubagent;

      expect(cursorSubagent).toBeInstanceOf(CursorSubagent);
      expect(cursorSubagent.getBody()).toBe("Test agent content");
      expect(cursorSubagent.getFrontmatter()).toEqual({
        name: "Test Agent",
        description: "Test description from rulesync",
      });
      expect(cursorSubagent.getRelativeFilePath()).toBe("test-agent.md");
      expect(cursorSubagent.getRelativeDirPath()).toBe(".cursor/agents");
    });

    it("should handle RulesyncSubagent with different file extensions", () => {
      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "complex-agent.txt",
        frontmatter: {
          targets: ["cursor"],
          name: "Complex Agent",
          description: "Complex agent",
        },
        body: "Complex content",
        validate: true,
      });

      const cursorSubagent = CursorSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        rulesyncSubagent,
        validate: true,
      }) as CursorSubagent;

      expect(cursorSubagent.getRelativeFilePath()).toBe("complex-agent.txt");
    });

    it("should handle empty name and description", () => {
      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-agent.md",
        frontmatter: {
          targets: ["cursor"],
          name: "",
          description: "",
        },
        body: "Test content",
        validate: true,
      });

      const cursorSubagent = CursorSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        rulesyncSubagent,
        validate: true,
      }) as CursorSubagent;

      expect(cursorSubagent.getFrontmatter()).toEqual({
        name: "",
        description: "",
      });
    });
  });

  describe("cursor-specific frontmatter fields", () => {
    it("should parse model, readonly and is_background as first-class fields from file", async () => {
      const subagentsDir = join(testDir, ".cursor", "agents");
      const filePath = join(subagentsDir, "cursor-fields-agent.md");
      const fileContent = `---
name: Cursor Fields Agent
description: Agent exercising cursor-specific fields
model: inherit
readonly: true
is_background: false
---

Body content`;
      await writeFileContent(filePath, fileContent);

      const subagent = await CursorSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "cursor-fields-agent.md",
        validate: true,
      });

      expect(subagent.getFrontmatter()).toEqual({
        name: "Cursor Fields Agent",
        description: "Agent exercising cursor-specific fields",
        model: "inherit",
        readonly: true,
        is_background: false,
      });
    });

    it("should round-trip model, readonly and is_background through the cursor section", () => {
      const sourceFrontmatter = {
        name: "Round Trip Agent",
        description: "Round trip description",
        model: "inherit",
        readonly: true,
        is_background: true,
      };
      const cursorSubagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "round-trip-agent.md",
        frontmatter: sourceFrontmatter,
        body: "Round trip body",
        fileContent: stringifyFrontmatter("Round trip body", sourceFrontmatter),
        validate: true,
      });

      // Export: cursor-specific fields land in the namespaced `cursor` section.
      const rulesyncSubagent = cursorSubagent.toRulesyncSubagent();
      expect(rulesyncSubagent.getFrontmatter().cursor).toEqual({
        model: "inherit",
        readonly: true,
        is_background: true,
      });

      // Import: cursor section is re-applied as first-class frontmatter fields.
      const roundTripped = CursorSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        rulesyncSubagent,
        validate: true,
      }) as CursorSubagent;

      expect(roundTripped.getFrontmatter()).toEqual(sourceFrontmatter);
    });

    it("should reject invalid types for cursor-specific fields", () => {
      const frontmatter = {
        name: "Invalid Types Agent",
        description: "Invalid types",
        readonly: "yes",
      } as any;

      expect(
        () =>
          new CursorSubagent({
            outputRoot: testDir,
            relativeDirPath: ".cursor/agents",
            relativeFilePath: "invalid-types-agent.md",
            frontmatter,
            body: "Body",
            fileContent: stringifyFrontmatter("Body", frontmatter),
            validate: true,
          }),
      ).toThrow();
    });
  });

  describe("fromFile", () => {
    it("should load CursorSubagent from file", async () => {
      const subagentsDir = join(testDir, ".cursor", "agents");
      const filePath = join(subagentsDir, "test-file-agent.md");

      await writeFileContent(filePath, validMarkdownContent);

      const subagent = await CursorSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "test-file-agent.md",
        validate: true,
      });

      expect(subagent).toBeInstanceOf(CursorSubagent);
      expect(subagent.getBody()).toBe(
        "This is the body of the cursor agent.\nIt can be multiline.",
      );
      expect(subagent.getFrontmatter()).toEqual({
        name: "Test Cursor Agent",
        description: "Test cursor agent description",
      });
      expect(subagent.getRelativeFilePath()).toBe("test-file-agent.md");
    });

    it("should handle file path with subdirectories", async () => {
      const subagentsDir = join(testDir, ".cursor", "agents", "subdir");
      const filePath = join(subagentsDir, "nested-agent.md");

      await writeFileContent(filePath, validMarkdownContent);

      const subagent = await CursorSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "subdir/nested-agent.md",
        validate: true,
      });

      expect(subagent.getRelativeFilePath()).toBe("subdir/nested-agent.md");
    });

    it("should read an unquoted description containing a colon-space", async () => {
      await writeFileContent(
        join(testDir, ".cursor", "agents", "prober.md"),
        "---\nname: prober\ndescription: Calls every endpoint: happy path, auth and not found.\n---\nBody\n",
      );

      const subagent = await CursorSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "prober.md",
        validate: true,
      });

      expect(subagent.getFrontmatter().description).toBe(
        "Calls every endpoint: happy path, auth and not found.",
      );
      expect(subagent.getBody()).toBe("Body");
    });

    it("should throw error when file does not exist", async () => {
      await expect(
        CursorSubagent.fromFile({
          outputRoot: testDir,
          relativeFilePath: "non-existent-agent.md",
          validate: true,
        }),
      ).rejects.toThrow();
    });

    it("should throw error when file contains invalid frontmatter", async () => {
      const subagentsDir = join(testDir, ".cursor", "agents");
      const filePath = join(subagentsDir, "invalid-agent.md");

      await writeFileContent(filePath, invalidMarkdownContent);

      await expect(
        CursorSubagent.fromFile({
          outputRoot: testDir,
          relativeFilePath: "invalid-agent.md",
          validate: true,
        }),
      ).rejects.toThrow();
    });

    it("should load a file without frontmatter and derive the name from the file name", async () => {
      const subagentsDir = join(testDir, ".cursor", "agents");
      const filePath = join(subagentsDir, "no-frontmatter.md");

      await writeFileContent(filePath, markdownWithoutFrontmatter);

      const subagent = await CursorSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "no-frontmatter.md",
        validate: true,
      });

      expect(subagent.getFrontmatter()).toEqual({});
      const rulesyncSubagent = subagent.toRulesyncSubagent();
      expect(rulesyncSubagent.getFrontmatter().name).toBe("no-frontmatter");
      expect(rulesyncSubagent.getFrontmatter().description).toBeUndefined();
      expect(rulesyncSubagent.getBody()).toBe(markdownWithoutFrontmatter);
    });

    it("should derive the name from the file name when only description is set", async () => {
      const filePath = join(testDir, ".cursor", "agents", "verifier.md");

      await writeFileContent(filePath, "---\ndescription: Verifies changes\n---\n\nVerify.");

      const subagent = await CursorSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "verifier.md",
        validate: true,
      });

      const rulesyncSubagent = subagent.toRulesyncSubagent();
      expect(rulesyncSubagent.getFrontmatter().name).toBe("verifier");
      expect(rulesyncSubagent.getFrontmatter().description).toBe("Verifies changes");
      expect(rulesyncSubagent.getRelativeFilePath()).toBe("verifier.md");
    });

    it("should derive the name from the file name in global scope", async () => {
      const filePath = join(testDir, ".cursor", "agents", "global-helper.md");

      await writeFileContent(filePath, "---\nreadonly: true\n---\n\nHelp.");

      const subagent = await CursorSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "global-helper.md",
        validate: true,
        global: true,
      });

      const rulesyncSubagent = subagent.toRulesyncSubagent();
      expect(rulesyncSubagent.getFrontmatter().name).toBe("global-helper");
      expect(rulesyncSubagent.getFrontmatter().cursor).toEqual({ readonly: true });
    });

    it("should prefer an explicit name over the file name", async () => {
      const filePath = join(testDir, ".cursor", "agents", "file-name.md");

      await writeFileContent(filePath, "---\nname: explicit-name\n---\n\nBody.");

      const subagent = await CursorSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "file-name.md",
        validate: true,
      });

      expect(subagent.toRulesyncSubagent().getFrontmatter().name).toBe("explicit-name");
    });
  });

  describe("validate", () => {
    it("should return success for valid frontmatter", () => {
      const frontmatter = {
        name: "Valid Agent",
        description: "Valid description",
      };
      const body = "Valid body";
      const subagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "valid-agent.md",
        frontmatter,
        body,
        fileContent: stringifyFrontmatter(body, frontmatter),
        validate: false, // Skip validation in constructor to test validate method
      });

      const result = subagent.validate();
      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should handle frontmatter with additional properties", () => {
      const frontmatter = {
        name: "Agent",
        description: "Agent with extra properties",
        // Additional properties should be allowed but not validated
        extra: "property",
      } as any;
      const body = "Body content";
      const subagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "agent-with-extras.md",
        frontmatter,
        body,
        fileContent: stringifyFrontmatter(body, frontmatter),
        validate: false,
      });

      const result = subagent.validate();
      // The validation should pass as long as required fields are present
      expect(result.success).toBe(true);
    });
  });

  describe("SimulatedSubagentFrontmatterSchema", () => {
    it("should validate valid frontmatter with name and description", () => {
      const validFrontmatter = {
        name: "Test Agent",
        description: "Test description",
      };

      const result = v.parse(SimulatedSubagentFrontmatterSchema, validFrontmatter);
      expect(result).toEqual(validFrontmatter);
    });

    it("should throw error for frontmatter without name", () => {
      const invalidFrontmatter = {
        description: "Test description",
      };

      expect(() => v.parse(SimulatedSubagentFrontmatterSchema, invalidFrontmatter)).toThrow();
    });

    it("should accept frontmatter without description (description is optional)", () => {
      const frontmatter = {
        name: "Test Agent",
      };

      const result = v.parse(SimulatedSubagentFrontmatterSchema, frontmatter);
      expect(result.name).toBe("Test Agent");
      expect(result.description).toBeUndefined();
    });

    it("should throw error for frontmatter with invalid types", () => {
      const invalidFrontmatter = {
        name: 123, // Should be string
        description: "Test",
      };

      expect(() => v.parse(SimulatedSubagentFrontmatterSchema, invalidFrontmatter)).toThrow();
    });
  });

  describe("edge cases", () => {
    it("should handle empty body content", () => {
      const frontmatter = {
        name: "Empty Body Agent",
        description: "Agent with empty body",
      };
      const body = "";
      const subagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "empty-body.md",
        frontmatter,
        body,
        fileContent: stringifyFrontmatter(body, frontmatter),
        validate: true,
      });

      expect(subagent.getBody()).toBe("");
      expect(subagent.getFrontmatter()).toEqual({
        name: "Empty Body Agent",
        description: "Agent with empty body",
      });
    });

    it("should handle special characters in content", () => {
      const frontmatter = {
        name: "Special Agent",
        description: "Special characters test",
      };
      const body = "Special characters: @#$%^&*()\nUnicode: 你好世界 🌍\nQuotes: \"Hello 'World'\"";
      const subagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "special-char.md",
        frontmatter,
        body,
        fileContent: stringifyFrontmatter(body, frontmatter),
        validate: true,
      });

      expect(subagent.getBody()).toBe(body);
      expect(subagent.getBody()).toContain("@#$%^&*()");
      expect(subagent.getBody()).toContain("你好世界 🌍");
      expect(subagent.getBody()).toContain("\"Hello 'World'\"");
    });

    it("should handle very long content", () => {
      const frontmatter = {
        name: "Long Agent",
        description: "Long content test",
      };
      const body = "A".repeat(10000);
      const subagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "long-content.md",
        frontmatter,
        body,
        fileContent: stringifyFrontmatter(body, frontmatter),
        validate: true,
      });

      expect(subagent.getBody()).toBe(body);
      expect(subagent.getBody().length).toBe(10000);
    });

    it("should handle multi-line name and description", () => {
      const frontmatter = {
        name: "Multi-line\nAgent Name",
        description: "This is a multi-line\ndescription with\nmultiple lines",
      };
      const body = "Test body";
      const subagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "multiline-fields.md",
        frontmatter,
        body,
        fileContent: stringifyFrontmatter(body, frontmatter),
        validate: true,
      });

      expect(subagent.getFrontmatter()).toEqual({
        name: "Multi-line\nAgent Name",
        description: "This is a multi-line\ndescription with\nmultiple lines",
      });
    });

    it("should handle Windows-style line endings", () => {
      const frontmatter = {
        name: "Windows Agent",
        description: "Test with Windows line endings",
      };
      const body = "Line 1\r\nLine 2\r\nLine 3";
      const subagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "windows-lines.md",
        frontmatter,
        body,
        fileContent: stringifyFrontmatter(body, frontmatter),
        validate: true,
      });

      expect(subagent.getBody()).toBe(body);
    });
  });

  describe("inheritance", () => {
    it("should inherit from ToolSubagent", () => {
      const subagent = new CursorSubagent({
        outputRoot: testDir,
        relativeDirPath: ".cursor/agents",
        relativeFilePath: "test.md",
        frontmatter: {
          name: "Test",
          description: "Test",
        },
        body: "Test",
        fileContent: "---\nname: Test\ndescription: Test\n---\n\nTest",
        validate: true,
      });

      expect(subagent).toBeInstanceOf(CursorSubagent);
      // Test that it can convert to RulesyncSubagent (native support)
      const rulesyncSubagent = subagent.toRulesyncSubagent();
      expect(rulesyncSubagent).toBeInstanceOf(RulesyncSubagent);
    });
  });

  describe("isTargetedByRulesyncSubagent", () => {
    it("should return true when targets includes cursor", () => {
      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-agent.md",
        frontmatter: {
          targets: ["cursor"],
          name: "Test Agent",
          description: "Test description",
        },
        body: "Test content",
        validate: true,
      });

      expect(CursorSubagent.isTargetedByRulesyncSubagent(rulesyncSubagent)).toBe(true);
    });

    it("should return true when targets includes asterisk", () => {
      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-agent.md",
        frontmatter: {
          targets: ["*"],
          name: "Test Agent",
          description: "Test description",
        },
        body: "Test content",
        validate: true,
      });

      expect(CursorSubagent.isTargetedByRulesyncSubagent(rulesyncSubagent)).toBe(true);
    });

    it("should return false when targets array is empty", () => {
      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-agent.md",
        frontmatter: {
          targets: [],
          name: "Test Agent",
          description: "Test description",
        },
        body: "Test content",
        validate: false, // Skip validation to allow empty targets array
      });

      expect(CursorSubagent.isTargetedByRulesyncSubagent(rulesyncSubagent)).toBe(false);
    });

    it("should return false when targets does not include cursor", () => {
      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-agent.md",
        frontmatter: {
          targets: ["copilot", "cline"],
          name: "Test Agent",
          description: "Test description",
        },
        body: "Test content",
        validate: true,
      });

      expect(CursorSubagent.isTargetedByRulesyncSubagent(rulesyncSubagent)).toBe(false);
    });

    it("should return true when targets includes cursor among other targets", () => {
      const rulesyncSubagent = new RulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        relativeFilePath: "test-agent.md",
        frontmatter: {
          targets: ["copilot", "cursor", "cline"],
          name: "Test Agent",
          description: "Test description",
        },
        body: "Test content",
        validate: true,
      });

      expect(CursorSubagent.isTargetedByRulesyncSubagent(rulesyncSubagent)).toBe(true);
    });
  });
});
