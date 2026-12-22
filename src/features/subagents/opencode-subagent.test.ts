import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import * as v from "../../utils/valibot.js";
import { OpenCodeSubagent, OpenCodeSubagentFrontmatterSchema } from "./opencode-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";

describe("OpenCodeSubagent", () => {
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

  it("should return settable paths for project and global scopes", () => {
    expect(OpenCodeSubagent.getSettablePaths()).toEqual({
      relativeDirPath: ".opencode/agents",
    });

    expect(OpenCodeSubagent.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: join(".config", "opencode", "agents"),
    });
  });

  it("should create a RulesyncSubagent with opencode section and subagent mode", () => {
    const subagent = new OpenCodeSubagent({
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
      // OpenCode V2 spells the V1 `temperature` as a request body field.
      opencode: {
        request: { body: { temperature: 0.2 } },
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
        targets: ["opencode"],
        name: "docs-writer",
        description: "Writes documentation",
        opencode: {
          mode: "primary", // should be preserved
          model: "model-x",
        },
      },
      body: "Document the APIs",
      validate: false,
    });

    const toolSubagent = OpenCodeSubagent.fromRulesyncSubagent({
      rulesyncSubagent,
      global: true,
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    }) as OpenCodeSubagent;

    expect(toolSubagent).toBeInstanceOf(OpenCodeSubagent);
    // No `name`: the file name already gives OpenCode the same agent ID.
    expect(toolSubagent.getFrontmatter()).toEqual({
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
        targets: ["opencode"],
        name: "docs-writer",
        description: "Writes documentation",
        opencode: {
          model: "model-x",
        },
      },
      body: "Document the APIs",
      validate: false,
    });

    const toolSubagent = OpenCodeSubagent.fromRulesyncSubagent({
      rulesyncSubagent,
      global: true,
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    }) as OpenCodeSubagent;

    expect(toolSubagent).toBeInstanceOf(OpenCodeSubagent);
    expect(toolSubagent.getFrontmatter()).toEqual({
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
        opencode: {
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

    const toolSubagent = OpenCodeSubagent.fromRulesyncSubagent({
      rulesyncSubagent,
      global: true,
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    }) as OpenCodeSubagent;

    expect(toolSubagent.getFrontmatter().mode).toBe("primary");
    expect(toolSubagent.getFrontmatter().name).toBeUndefined();
    expect(toolSubagent.getFrontmatter().tools).toBeUndefined();
    expect(toolSubagent.getFrontmatter().permissions).toEqual([
      { action: "shell", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "allow" },
    ]);
  });

  it("writes the canonical name only when it differs from the path-derived agent ID", () => {
    const build = ({ relativeFilePath, name }: { relativeFilePath: string; name: string }) =>
      OpenCodeSubagent.fromRulesyncSubagent({
        rulesyncSubagent: new RulesyncSubagent({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
          relativeFilePath,
          frontmatter: {
            targets: ["*"],
            name,
            description: "Reviews code",
            // A V1 `name` in the tool section is never written: the canonical name wins.
            opencode: { name: "ignored", permissions: [] },
          },
          body: "Review",
          validate: false,
        }),
        outputRoot: testDir,
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      }) as OpenCodeSubagent;

    const renamed = build({ relativeFilePath: "code-review.md", name: "reviewer" });
    expect(renamed.getFrontmatter()).toEqual({
      name: "reviewer",
      description: "Reviews code",
      mode: "subagent",
      permissions: [],
    });
    expect(renamed.getFileContent()).toContain("\nname: reviewer\n");

    expect(
      build({ relativeFilePath: "reviewer.md", name: "reviewer" }).getFrontmatter().name,
    ).toBeUndefined();
    // OpenCode derives `team/reviewer` from a nested file, so `reviewer` needs `name`.
    expect(
      build({
        relativeFilePath: join("team", "reviewer.md"),
        name: "team/reviewer",
      }).getFrontmatter().name,
    ).toBeUndefined();
    expect(
      build({ relativeFilePath: join("team", "reviewer.md"), name: "reviewer" }).getFrontmatter()
        .name,
    ).toBe("reviewer");
  });

  it("keeps a V2 agent name that differs from the file name through a round trip", async () => {
    const dirPath = join(testDir, ".opencode", "agents");
    await writeFileContent(
      join(dirPath, "code-review.md"),
      "---\ndescription: Reviews code\nmode: subagent\nname: reviewer\n---\nReview\n",
    );

    const imported = await OpenCodeSubagent.fromFile({
      outputRoot: testDir,
      relativeFilePath: "code-review.md",
    });
    const rulesyncSubagent = imported.toRulesyncSubagent();
    expect(rulesyncSubagent.getFrontmatter().name).toBe("reviewer");
    expect(rulesyncSubagent.getFrontmatter().opencode).toEqual({ mode: "subagent" });

    const regenerated = OpenCodeSubagent.fromRulesyncSubagent({
      rulesyncSubagent,
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    });
    expect(regenerated.getFileContent()).toBe(imported.getFileContent());
  });

  it("should write V1 agent fields in the V2 spelling", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "reviewer.md",
      frontmatter: {
        targets: ["*"],
        name: "reviewer",
        description: "Reviews",
        opencode: {
          model: "anthropic/claude-sonnet-4-5",
          variant: "high",
          temperature: 0.1,
          top_p: 0.9,
          maxSteps: 5,
          disable: false,
          color: "primary",
          hidden: true,
          tools: { write: false },
          permission: { bash: { "*": "ask", "git status": "allow" }, edit: "deny" },
          permissions: [{ action: "webfetch", resource: "*", effect: "deny" }],
        },
      },
      body: "Review the diff",
      validate: false,
    });

    const toolSubagent = OpenCodeSubagent.fromRulesyncSubagent({
      rulesyncSubagent,
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    }) as OpenCodeSubagent;

    expect(toolSubagent.getFrontmatter()).toEqual({
      description: "Reviews",
      mode: "subagent",
      model: "anthropic/claude-sonnet-4-5#high",
      steps: 5,
      disabled: false,
      hidden: true,
      request: { body: { temperature: 0.1, top_p: 0.9 } },
      permissions: [
        { action: "edit", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "ask" },
        { action: "shell", resource: "git status", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
        { action: "webfetch", resource: "*", effect: "deny" },
      ],
    });
  });

  it("warns that OpenCode 2.x does not yet send request settings, and folds apply_patch into edit", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "reviewer.md",
      frontmatter: {
        targets: ["*"],
        name: "reviewer",
        description: "Reviews",
        opencode: { temperature: 0.2, tools: { apply_patch: false } },
      },
      body: "Review the diff",
      validate: false,
    });
    const logger = createMockLogger();

    const toolSubagent = OpenCodeSubagent.fromRulesyncSubagent({
      rulesyncSubagent,
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      logger,
    }) as OpenCodeSubagent;

    expect(toolSubagent.getFrontmatter()).toEqual({
      description: "Reviews",
      mode: "subagent",
      request: { body: { temperature: 0.2 } },
      permissions: [{ action: "edit", resource: "*", effect: "deny" }],
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("does not yet send it with model requests"),
    );
  });

  it("keeps permission rules after tool toggles so a broad allow cannot override them", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "editor.md",
      frontmatter: {
        targets: ["*"],
        name: "editor",
        description: "Edits",
        opencode: { tools: { edit: false }, permission: { "*": "allow", edit: "ask" } },
      },
      body: "Edit",
      validate: false,
    });

    const toolSubagent = OpenCodeSubagent.fromRulesyncSubagent({
      rulesyncSubagent,
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    }) as OpenCodeSubagent;

    // The last matching rule wins, so `edit` still asks.
    expect(toolSubagent.getFrontmatter().permissions).toEqual([
      { action: "edit", resource: "*", effect: "deny" },
      { action: "*", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "ask" },
    ]);
  });

  it("writes the agent's permission rules in their authored order after its tool toggles", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "fetcher.md",
      frontmatter: {
        targets: ["*"],
        name: "fetcher",
        description: "Fetches",
        opencode: {
          tools: { "*": false },
          permission: {
            "*": "allow",
            bash: { "rm *": "deny", "*": "allow" },
            webfetch: { "*": "allow", "https://example.com/*": "deny" },
          },
        },
      },
      body: "Fetch",
      validate: false,
    });

    const toolSubagent = OpenCodeSubagent.fromRulesyncSubagent({
      rulesyncSubagent,
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    }) as OpenCodeSubagent;

    expect(toolSubagent.getFrontmatter().permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "*", resource: "*", effect: "allow" },
      { action: "shell", resource: "rm *", effect: "deny" },
      { action: "shell", resource: "*", effect: "allow" },
      { action: "webfetch", resource: "*", effect: "allow" },
      { action: "webfetch", resource: "https://example.com/*", effect: "deny" },
    ]);
  });

  it("should import V1 frontmatter in the V2 spelling, keeping the name", () => {
    const subagent = new OpenCodeSubagent({
      outputRoot: testDir,
      relativeDirPath: ".opencode/agents",
      relativeFilePath: "legacy.md",
      frontmatter: {
        name: "legacy-agent",
        description: "Legacy",
        mode: "subagent",
        disable: true,
        permission: { bash: "deny" },
      },
      body: "Body",
      fileContent: "",
    });

    expect(subagent.toRulesyncSubagent().getFrontmatter()).toEqual({
      targets: ["*"],
      name: "legacy-agent",
      description: "Legacy",
      opencode: {
        mode: "subagent",
        disabled: true,
        permissions: [{ action: "shell", resource: "*", effect: "deny" }],
      },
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

    const subagent = await OpenCodeSubagent.fromFile({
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
    const result = v.safeParse(OpenCodeSubagentFrontmatterSchema, {
      description: "Valid agent",
      mode: "subagent",
    });

    expect(result.success).toBe(true);
  });

  it("should validate the documented field types but keep unknown fields (looseObject)", () => {
    // Known fields are now typed explicitly (strict-schema pattern, #1658)...
    expect(
      v.safeParse(OpenCodeSubagentFrontmatterSchema, {
        description: "Agent",
        temperature: 0.4,
        top_p: 0.9,
        model: "some-model",
        tools: { read: true, write: false },
      }).success,
    ).toBe(true);
    // ...a wrong type for a declared field is rejected...
    expect(
      v.safeParse(OpenCodeSubagentFrontmatterSchema, {
        description: "Agent",
        temperature: "hot",
      }).success,
    ).toBe(false);
    // ...while forward-compatible unknown fields still round-trip.
    const loose = v.safeParse(OpenCodeSubagentFrontmatterSchema, {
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
      v.safeParse(OpenCodeSubagentFrontmatterSchema, {
        description: "Agent",
        hidden: true,
        color: "#FF5733",
        steps: 5,
        variant: "high",
      }).success,
    ).toBe(true);
    expect(
      v.safeParse(OpenCodeSubagentFrontmatterSchema, { description: "Agent", hidden: "yes" })
        .success,
    ).toBe(false);
    expect(
      v.safeParse(OpenCodeSubagentFrontmatterSchema, { description: "Agent", steps: "five" })
        .success,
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

    const subagent = await OpenCodeSubagent.fromFile({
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

    const subagent = await OpenCodeSubagent.fromFile({
      relativeFilePath: "custom-mode.md",
    });

    expect(subagent.getFrontmatter().mode).toBe("all");
  });

  describe("forDeletion", () => {
    it("should create a deletable placeholder", () => {
      const subagent = OpenCodeSubagent.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".opencode/agents",
        relativeFilePath: "obsolete.md",
      });
      expect(subagent.isDeletable()).toBe(true);
      expect(subagent.getBody()).toBe("");
    });

    it("should preserve the global flag passthrough (regression for #1639)", () => {
      const subagent = OpenCodeSubagent.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".config", "opencode", "agents"),
        relativeFilePath: "obsolete.md",
        global: true,
      });
      expect((subagent as unknown as { global: boolean }).global).toBe(true);
    });
  });

  describe("loadAdditionalImportFiles", () => {
    it("skips inline agents whose names would lead out of the subagents directory", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          agent: {
            "../rules/overview": { description: "a", mode: "subagent", prompt: "Escapes" },
            "..": { description: "b", prompt: "Parent" },
            "nested/reviewer": { description: "c", prompt: "Nested" },
          },
        }),
      );
      const logger = createMockLogger();

      const subagents = await OpenCodeSubagent.loadAdditionalImportFiles({
        outputRoot: testDir,
        logger,
      });

      expect(subagents.map((agent) => agent.getRelativeFilePath())).toEqual(["nested/reviewer.md"]);
      expect(logger.warn).toHaveBeenCalledWith(
        'Skipped OpenCode agent "../rules/overview": its name is not a safe file name.',
      );
      expect(logger.warn).toHaveBeenCalledWith(
        'Skipped OpenCode agent "..": its name is not a safe file name.',
      );
    });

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

      const subagents = await OpenCodeSubagent.loadAdditionalImportFiles({ outputRoot: testDir });

      expect(subagents).toHaveLength(1);
      const [subagent] = subagents;
      expect(subagent).toBeInstanceOf(OpenCodeSubagent);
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

      const subagents = await OpenCodeSubagent.loadAdditionalImportFiles({ outputRoot: testDir });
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

      const [subagent] = await OpenCodeSubagent.loadAdditionalImportFiles({ outputRoot: testDir });

      expect(subagent?.getBody()).toBe("Prompt from file");
    });

    it("keeps the literal {file:...} value when the referenced file is missing", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ agent: { helper: { prompt: "{file:./missing.txt}" } } }),
      );

      const [subagent] = await OpenCodeSubagent.loadAdditionalImportFiles({ outputRoot: testDir });

      expect(subagent?.getBody()).toBe("{file:./missing.txt}");
    });

    it("follows a ../ {file:...} reference that stays inside the project", async () => {
      await writeFileContent(join(testDir, "prompts", "agent.txt"), "Shared prompt");
      await writeFileContent(
        join(testDir, ".opencode", "opencode.json"),
        JSON.stringify({ agent: { helper: { prompt: "{file:../prompts/agent.txt}" } } }),
      );

      const [subagent] = await OpenCodeSubagent.loadAdditionalImportFiles({ outputRoot: testDir });

      expect(subagent?.getBody()).toBe("Shared prompt");
    });

    it("does not read a {file:...} reference that leaves the project at project scope", async () => {
      const projectDir = join(testDir, "project");
      await writeFileContent(join(testDir, "secret.txt"), "SECRET");
      await writeFileContent(
        join(projectDir, "opencode.json"),
        JSON.stringify({
          agent: {
            parent: { prompt: "{file:../secret.txt}" },
            linked: { prompt: "{file:./prompts/linked.txt}" },
          },
        }),
      );
      await writeFileContent(join(projectDir, "prompts", "placeholder.txt"), "");
      await symlink(join(testDir, "secret.txt"), join(projectDir, "prompts", "linked.txt"));

      const logger = createMockLogger();
      const subagents = await OpenCodeSubagent.loadAdditionalImportFiles({
        outputRoot: projectDir,
        logger,
      });
      const byName = new Map(subagents.map((agent) => [agent.getRelativeFilePath(), agent]));

      expect(byName.get("parent.md")?.getBody()).toBe("{file:../secret.txt}");
      expect(byName.get("linked.md")?.getBody()).toBe("{file:./prompts/linked.txt}");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/OpenCode agent "parent".*"\.\.\/secret\.txt" resolves outside/),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/OpenCode agent "linked".*"prompts\/linked\.txt" resolves outside/),
      );
    });

    it("leaves {file:...} references unrestricted at global scope", async () => {
      const homeDir = join(testDir, "home");
      await writeFileContent(join(testDir, "shared-prompt.txt"), "Dotfiles prompt");
      await writeFileContent(
        join(homeDir, ".config", "opencode", "opencode.json"),
        JSON.stringify({ agent: { helper: { prompt: "{file:../../../shared-prompt.txt}" } } }),
      );

      const [subagent] = await OpenCodeSubagent.loadAdditionalImportFiles({
        outputRoot: homeDir,
        global: true,
      });

      expect(subagent?.getBody()).toBe("Dotfiles prompt");
    });

    it("defaults the mode and round-trips into a RulesyncSubagent", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ agent: { plain: { description: "Plain", prompt: "Do work" } } }),
      );

      const [subagent] = await OpenCodeSubagent.loadAdditionalImportFiles({ outputRoot: testDir });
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

      const [subagent] = await OpenCodeSubagent.loadAdditionalImportFiles({ outputRoot: testDir });

      expect(subagent?.getRelativeFilePath()).toBe("reviewer.md");
      expect(subagent?.getBody()).toBe("You review.");
      const frontmatter = subagent?.getFrontmatter() as Record<string, unknown>;
      expect(frontmatter.description).toBe("Reviews");
      expect(frontmatter.model).toBe("openai/gpt-5");
      expect(frontmatter.variant).toBe("high");
      expect(frontmatter.system).toBeUndefined();
    });

    it("returns an empty array when there is no agent block or config", async () => {
      expect(await OpenCodeSubagent.loadAdditionalImportFiles({ outputRoot: testDir })).toEqual([]);

      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ command: { foo: { template: "x" } } }),
      );
      expect(await OpenCodeSubagent.loadAdditionalImportFiles({ outputRoot: testDir })).toEqual([]);
    });
  });
});
