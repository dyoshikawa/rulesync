import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { OpenCodeSubagentFrontmatterSchema } from "./opencode-subagent.js";
import { Opencodev1Subagent } from "./opencodev1-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";

describe("Opencodev1Subagent", () => {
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

  describe("permission order", () => {
    const build = (
      permission: Readonly<Record<string, unknown>>,
      tools?: Readonly<Record<string, boolean>>,
    ) => {
      const logger = createMockLogger();
      const subagent = Opencodev1Subagent.fromRulesyncSubagent({
        outputRoot: testDir,
        rulesyncSubagent: new RulesyncSubagent({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
          relativeFilePath: "reviewer.md",
          frontmatter: {
            targets: ["*"],
            name: "reviewer",
            description: "Reviews changes",
            opencodev1: { permission, ...(tools !== undefined && { tools }) },
          },
          body: "You review changes.",
          validate: false,
        }),
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        logger,
      });
      return { subagent, logger };
    };

    it("compares the key order of its permission and tools maps when checking for changes", () => {
      expect(build({ bash: "ask" }).subagent.getOrderedKeyPaths()).toEqual([
        ["permission"],
        ["tools"],
      ]);
    });

    const permissionOf = (subagent: { getFileContent(): string }) =>
      parseFrontmatter(subagent.getFileContent()).frontmatter.permission as Record<
        string,
        Record<string, string>
      >;

    it("writes a deny or ask after the looser rule of its key that overrides it, with a warning", () => {
      const { subagent, logger } = build({ bash: { "rm *": "deny", "*": "allow" } });

      expect(Object.entries(permissionOf(subagent).bash ?? {})).toEqual([
        ["*", "allow"],
        ["rm *", "deny"],
      ]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('subagent "reviewer.md": '));
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("bash: rm * were moved after the looser rules of their key"),
      );
    });

    it("writes a broad key before the narrower keys it matches", () => {
      const { subagent } = build({ read: { "**/.ssh/**": "deny" }, "read*": "allow" });

      expect(Object.keys(permissionOf(subagent))).toEqual(["read*", "read"]);
    });

    it("writes the tools toggles a later permission key would override into permission", () => {
      const { subagent, logger } = build({ "*": "allow" }, { bash: false });
      const { frontmatter } = parseFrontmatter(subagent.getFileContent());

      expect(frontmatter.tools).toBeUndefined();
      expect(Object.entries(frontmatter.permission as object)).toEqual([
        ["*", "allow"],
        ["bash", "deny"],
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('the "tools" toggles were written into "permission"'),
      );
    });

    it("leaves an agent whose rules are in a safe order as written, without a warning", () => {
      for (const [permission, tools] of [
        [{ bash: { "*": "allow", "rm *": "deny" } }, undefined],
        [{ bash: { "*": "deny", "git *": "allow" } }, undefined],
        [{ bash: "allow" }, { write: false }],
      ] as const) {
        const { subagent, logger } = build(permission, tools);
        const { frontmatter } = parseFrontmatter(subagent.getFileContent());

        expect(frontmatter.permission).toEqual(permission);
        expect(Object.keys(frontmatter.permission as object)).toEqual(Object.keys(permission));
        expect(frontmatter.tools).toEqual(tools);
        expect(logger.warn).not.toHaveBeenCalled();
      }
    });
  });

  it("should return settable paths for project and global scopes", () => {
    expect(Opencodev1Subagent.getSettablePaths()).toEqual({
      relativeDirPath: ".opencode/agents",
    });

    expect(Opencodev1Subagent.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: join(".config", "opencode", "agents"),
    });
  });

  it("should create a RulesyncSubagent with opencode section and subagent mode", () => {
    const subagent = new Opencodev1Subagent({
      outputRoot: testDir,
      relativeDirPath: ".opencode/agents",
      relativeFilePath: "review.md",
      frontmatter: {
        description: "Reviews code",
        mode: "subagent",
        temperature: 0.2,
      },
      body: "Review the provided changes",
      fileContent: "",
      validate: true,
    });

    const rulesync = subagent.toRulesyncSubagent();
    expect(rulesync.getFrontmatter()).toEqual({
      targets: ["*"],
      name: "review",
      description: "Reviews code",
      opencodev1: {
        temperature: 0.2,
        mode: "subagent",
      },
    });
    expect(rulesync.getBody()).toBe("Review the provided changes");
  });

  it("should build OpenCode subagent from Rulesync subagent and preserve mode", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "docs-writer.md",
      frontmatter: {
        targets: ["opencodev1"],
        name: "docs-writer",
        description: "Writes documentation",
        opencodev1: {
          mode: "primary", // should be preserved
          model: "model-x",
        },
      },
      body: "Document the APIs",
      validate: false,
    });

    const toolSubagent = Opencodev1Subagent.fromRulesyncSubagent({
      rulesyncSubagent,
      global: true,
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    }) as Opencodev1Subagent;

    expect(toolSubagent).toBeInstanceOf(Opencodev1Subagent);
    expect(toolSubagent.getFrontmatter()).toEqual({
      name: "docs-writer",
      description: "Writes documentation",
      model: "model-x",
      mode: "primary",
    });
    expect(toolSubagent.getRelativeDirPath()).toBe(join(".config", "opencode", "agents"));
  });

  it("should build OpenCode subagent with default mode when not specified", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "docs-writer.md",
      frontmatter: {
        targets: ["opencodev1"],
        name: "docs-writer",
        description: "Writes documentation",
        opencodev1: {
          model: "model-x",
        },
      },
      body: "Document the APIs",
      validate: false,
    });

    const toolSubagent = Opencodev1Subagent.fromRulesyncSubagent({
      rulesyncSubagent,
      global: true,
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    }) as Opencodev1Subagent;

    expect(toolSubagent).toBeInstanceOf(Opencodev1Subagent);
    expect(toolSubagent.getFrontmatter()).toEqual({
      name: "docs-writer",
      description: "Writes documentation",
      model: "model-x",
      mode: "subagent",
    });
    expect(toolSubagent.getRelativeDirPath()).toBe(join(".config", "opencode", "agents"));
  });

  it("should preserve primary mode for OpenCode subagent", () => {
    // Regression test for: opencode.mode was hardcoded to 'subagent' instead of being preserved
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "primary-agent.md",
      frontmatter: {
        targets: ["*"],
        name: "primary-agent",
        description: "A primary mode agent",
        opencodev1: {
          mode: "primary",
          hidden: false,
          tools: {
            bash: true,
            edit: true,
          },
        },
      },
      body: "Test body for primary agent",
      validate: false,
    });

    const toolSubagent = Opencodev1Subagent.fromRulesyncSubagent({
      rulesyncSubagent,
      global: true,
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    }) as Opencodev1Subagent;

    expect(toolSubagent.getFrontmatter().mode).toBe("primary");
    expect(toolSubagent.getFrontmatter().name).toBe("primary-agent");
    expect(toolSubagent.getFrontmatter().tools).toEqual({
      bash: true,
      edit: true,
    });
  });

  it("should load from file and validate frontmatter", async () => {
    const dirPath = join(testDir, ".opencode", "agents");
    const filePath = join(dirPath, "general.md");

    await writeFileContent(
      filePath,
      `---
description: General purpose helper
mode: subagent
temperature: 0.1
---
Assist with any tasks`,
    );

    const subagent = await Opencodev1Subagent.fromFile({
      relativeFilePath: "general.md",
    });

    expect(subagent.getFrontmatter()).toEqual({
      description: "General purpose helper",
      mode: "subagent",
      temperature: 0.1,
    });
    expect(subagent.getBody()).toBe("Assist with any tasks");
  });

  it("should expose schema for direct validation", () => {
    const result = OpenCodeSubagentFrontmatterSchema.safeParse({
      description: "Valid agent",
      mode: "subagent",
    });

    expect(result.success).toBe(true);
  });

  it("should validate the documented field types but keep unknown fields (looseObject)", () => {
    // Known fields are now typed explicitly (strict-schema pattern, #1658)...
    expect(
      OpenCodeSubagentFrontmatterSchema.safeParse({
        description: "Agent",
        temperature: 0.4,
        top_p: 0.9,
        model: "some-model",
        tools: { read: true, write: false },
      }).success,
    ).toBe(true);
    // ...a wrong type for a declared field is rejected...
    expect(
      OpenCodeSubagentFrontmatterSchema.safeParse({
        description: "Agent",
        temperature: "hot",
      }).success,
    ).toBe(false);
    // ...while forward-compatible unknown fields still round-trip.
    const loose = OpenCodeSubagentFrontmatterSchema.safeParse({
      description: "Agent",
      futureOpenCodeField: "kept",
    });
    expect(loose.success).toBe(true);
    expect(loose.success && (loose.data as Record<string, unknown>).futureOpenCodeField).toBe(
      "kept",
    );
  });

  it("should type the hidden, color, steps, and variant agent fields", () => {
    expect(
      OpenCodeSubagentFrontmatterSchema.safeParse({
        description: "Agent",
        hidden: true,
        color: "#FF5733",
        steps: 5,
        variant: "high",
      }).success,
    ).toBe(true);
    expect(
      OpenCodeSubagentFrontmatterSchema.safeParse({ description: "Agent", hidden: "yes" }).success,
    ).toBe(false);
    expect(
      OpenCodeSubagentFrontmatterSchema.safeParse({ description: "Agent", steps: "five" }).success,
    ).toBe(false);
  });

  it("should apply default mode 'subagent' when mode is omitted", async () => {
    const dirPath = join(testDir, ".opencode", "agents");
    const filePath = join(dirPath, "no-mode.md");

    await writeFileContent(
      filePath,
      `---
description: Agent without explicit mode
temperature: 0.5
---
Body content`,
    );

    const subagent = await Opencodev1Subagent.fromFile({
      relativeFilePath: "no-mode.md",
    });

    expect(subagent.getFrontmatter().mode).toBe("subagent");
  });

  it("should preserve custom mode value when explicitly set", async () => {
    const dirPath = join(testDir, ".opencode", "agents");
    const filePath = join(dirPath, "custom-mode.md");

    await writeFileContent(
      filePath,
      `---
description: Agent with custom mode
mode: all
---
Body content`,
    );

    const subagent = await Opencodev1Subagent.fromFile({
      relativeFilePath: "custom-mode.md",
    });

    expect(subagent.getFrontmatter().mode).toBe("all");
  });

  describe("forDeletion", () => {
    it("should create a deletable placeholder", () => {
      const subagent = Opencodev1Subagent.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".opencode/agents",
        relativeFilePath: "obsolete.md",
      });
      expect(subagent.isDeletable()).toBe(true);
      expect(subagent.getBody()).toBe("");
    });

    it("should preserve the global flag passthrough (regression for #1639)", () => {
      const subagent = Opencodev1Subagent.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".config", "opencode", "agents"),
        relativeFilePath: "obsolete.md",
        global: true,
      });
      expect((subagent as unknown as { global: boolean }).global).toBe(true);
    });
  });

  describe("loadAdditionalImportFiles", () => {
    it("imports inline agents from opencode.json", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          agent: {
            reviewer: {
              description: "Reviews code",
              mode: "subagent",
              model: "anthropic/claude-3-5-sonnet-20241022",
              prompt: "You are a careful code reviewer.",
              temperature: 0.2,
            },
          },
        }),
      );

      const subagents = await Opencodev1Subagent.loadAdditionalImportFiles({ outputRoot: testDir });

      expect(subagents).toHaveLength(1);
      const [subagent] = subagents;
      expect(subagent).toBeInstanceOf(Opencodev1Subagent);
      expect(subagent?.getRelativeFilePath()).toBe("reviewer.md");
      expect(subagent?.getBody()).toBe("You are a careful code reviewer.");
      const frontmatter = subagent?.getFrontmatter() as Record<string, unknown>;
      expect(frontmatter.description).toBe("Reviews code");
      expect(frontmatter.mode).toBe("subagent");
      expect(frontmatter.model).toBe("anthropic/claude-3-5-sonnet-20241022");
      expect(frontmatter.temperature).toBe(0.2);
      expect(frontmatter.prompt).toBeUndefined();
    });

    it("merges inline agents from .opencode/opencode.json over the root config", async () => {
      await writeFileContent(join(testDir, ".opencode", "prompts", "agent.txt"), "Dot prompt");
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          agent: {
            reviewer: { description: "Root", mode: "subagent", prompt: "Root prompt" },
            keeper: { description: "Keeps its prompt", prompt: "Kept prompt" },
          },
        }),
      );
      await writeFileContent(
        join(testDir, ".opencode", "opencode.json"),
        JSON.stringify({
          agent: {
            // Resolved against `.opencode/`, the directory of this file.
            reviewer: { description: "Dot", prompt: "{file:./prompts/agent.txt}" },
            keeper: { temperature: 0.1 },
          },
        }),
      );

      const subagents = await Opencodev1Subagent.loadAdditionalImportFiles({ outputRoot: testDir });
      const byName = new Map(subagents.map((agent) => [agent.getRelativeFilePath(), agent]));

      const reviewer = byName.get("reviewer.md");
      expect(reviewer?.getBody()).toBe("Dot prompt");
      expect(reviewer?.getFrontmatter()).toMatchObject({ description: "Dot", mode: "subagent" });
      const keeper = byName.get("keeper.md");
      expect(keeper?.getBody()).toBe("Kept prompt");
      expect(keeper?.getFrontmatter()).toMatchObject({
        description: "Keeps its prompt",
        temperature: 0.1,
      });
    });

    it("resolves a {file:./path} prompt reference relative to the config dir", async () => {
      await writeFileContent(join(testDir, "prompts", "agent.txt"), "Prompt from file");
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          agent: { helper: { description: "Helper", prompt: "{file:./prompts/agent.txt}" } },
        }),
      );

      const [subagent] = await Opencodev1Subagent.loadAdditionalImportFiles({
        outputRoot: testDir,
      });

      expect(subagent?.getBody()).toBe("Prompt from file");
    });

    it("keeps the literal {file:...} value when the referenced file is missing", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ agent: { helper: { prompt: "{file:./missing.txt}" } } }),
      );

      const [subagent] = await Opencodev1Subagent.loadAdditionalImportFiles({
        outputRoot: testDir,
      });

      expect(subagent?.getBody()).toBe("{file:./missing.txt}");
    });

    it("defaults the mode and round-trips into a RulesyncSubagent", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ agent: { plain: { description: "Plain", prompt: "Do work" } } }),
      );

      const [subagent] = await Opencodev1Subagent.loadAdditionalImportFiles({
        outputRoot: testDir,
      });
      expect(subagent).toBeDefined();
      expect((subagent?.getFrontmatter() as Record<string, unknown>)?.mode).toBe("subagent");

      const rulesyncSubagent = subagent?.toRulesyncSubagent();
      expect(rulesyncSubagent).toBeInstanceOf(RulesyncSubagent);
      expect(rulesyncSubagent?.getBody()).toBe("Do work");
      expect(rulesyncSubagent?.getRelativeFilePath()).toBe("plain.md");
    });

    it("imports V2 agents entries from opencode.json", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          agents: {
            reviewer: { description: "Reviews", system: "You review.", model: "openai/gpt-5#high" },
          },
        }),
      );

      const [subagent] = await Opencodev1Subagent.loadAdditionalImportFiles({
        outputRoot: testDir,
      });

      expect(subagent?.getRelativeFilePath()).toBe("reviewer.md");
      expect(subagent?.getBody()).toBe("You review.");
      const frontmatter = subagent?.getFrontmatter() as Record<string, unknown>;
      expect(frontmatter.description).toBe("Reviews");
      expect(frontmatter.model).toBe("openai/gpt-5");
      expect(frontmatter.variant).toBe("high");
      expect(frontmatter.system).toBeUndefined();
    });

    it("returns an empty array when there is no agent block or config", async () => {
      expect(await Opencodev1Subagent.loadAdditionalImportFiles({ outputRoot: testDir })).toEqual(
        [],
      );

      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ command: { foo: { template: "x" } } }),
      );
      expect(await Opencodev1Subagent.loadAdditionalImportFiles({ outputRoot: testDir })).toEqual(
        [],
      );
    });
  });
});
