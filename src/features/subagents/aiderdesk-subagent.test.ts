import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { AiderdeskSubagent } from "./aiderdesk-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";

describe("AiderdeskSubagent", () => {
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

  const makeRulesyncSubagent = (frontmatter: Record<string, unknown> = {}) =>
    new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "code-reviewer.md",
      frontmatter: {
        targets: ["*"],
        name: "Code Reviewer",
        description: "Reviews changes",
        ...frontmatter,
      } as never,
      body: "You review code.",
      validate: true,
    });

  it("should use .aider-desk/agents", () => {
    expect(AiderdeskSubagent.getSettablePaths().relativeDirPath).toBe(
      join(".aider-desk", "agents"),
    );
  });

  it("should write one enabled subagent profile per subagent", () => {
    const subagent = AiderdeskSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: join(".aider-desk", "agents"),
      rulesyncSubagent: makeRulesyncSubagent(),
    }) as AiderdeskSubagent;

    expect(subagent.getRelativeDirPath()).toBe(join(".aider-desk", "agents"));
    expect(subagent.getRelativeFilePath()).toBe(join("code-reviewer", "config.json"));
    expect(JSON.parse(subagent.getFileContent())).toEqual({
      id: "code-reviewer",
      name: "Code Reviewer",
      usePowerTools: true,
      projectDir: resolve(testDir),
      subagent: {
        enabled: true,
        invocationMode: "automatic",
        description: "Reviews changes",
        systemPrompt: "You review code.",
      },
    });
  });

  it("should merge the aiderdesk section, its subagent object key by key", () => {
    const subagent = AiderdeskSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: join(".aider-desk", "agents"),
      rulesyncSubagent: makeRulesyncSubagent({
        aiderdesk: {
          provider: "openai",
          model: "gpt-5",
          usePowerTools: false,
          toolApprovals: { "power---bash": "never" },
          subagent: { invocationMode: "on-demand", color: "#ef4444" },
        },
      }),
    }) as AiderdeskSubagent;

    expect(subagent.getConfig()).toEqual({
      id: "code-reviewer",
      name: "Code Reviewer",
      usePowerTools: false,
      provider: "openai",
      model: "gpt-5",
      toolApprovals: { "power---bash": "never" },
      projectDir: resolve(testDir),
      subagent: {
        enabled: true,
        invocationMode: "on-demand",
        description: "Reviews changes",
        systemPrompt: "You review code.",
        color: "#ef4444",
      },
    });
  });

  it("should import a profile into a rulesync subagent and keep the rest in the section", async () => {
    await writeFileContent(
      join(testDir, ".aider-desk", "agents", "explorer", "config.json"),
      JSON.stringify({
        id: "explorer",
        name: "Explorer",
        provider: "anthropic",
        model: "claude-opus-5",
        projectDir: "/somewhere/else",
        maxIterations: 0,
        minTimeBetweenToolCalls: 0,
        enabledServers: [],
        customInstructions: "",
        toolApprovals: {},
        toolSettings: {},
        usePowerTools: true,
        subagent: {
          enabled: true,
          description: "Explores the codebase",
          systemPrompt: "You explore.",
          invocationMode: "automatic",
          contextMemory: "off",
          color: "#ef4444",
        },
      }),
    );

    const subagent = await AiderdeskSubagent.fromFile({
      outputRoot: testDir,
      relativeFilePath: join("explorer", "config.json"),
    });
    const rulesyncSubagent = subagent.toRulesyncSubagent();

    expect(rulesyncSubagent.getRelativeFilePath()).toBe("explorer.md");
    expect(rulesyncSubagent.getFrontmatter()).toEqual({
      targets: ["*"],
      name: "Explorer",
      description: "Explores the codebase",
      aiderdesk: {
        provider: "anthropic",
        model: "claude-opus-5",
        subagent: { color: "#ef4444" },
      },
    });
    expect(rulesyncSubagent.getBody()).toBe("You explore.");
  });

  it("should keep a different id and a missing usePowerTools on import", async () => {
    await writeFileContent(
      join(testDir, ".aider-desk", "agents", "Planner", "config.json"),
      JSON.stringify({ id: "planner", name: "Planner", subagent: { enabled: true } }),
    );

    const subagent = await AiderdeskSubagent.fromFile({
      outputRoot: testDir,
      relativeFilePath: join("Planner", "config.json"),
    });

    expect(subagent.toRulesyncSubagent().getFrontmatter()).toEqual({
      targets: ["*"],
      name: "Planner",
      aiderdesk: { usePowerTools: false, id: "planner" },
    });
  });

  it("should reject a profile that is not enabled as a subagent", async () => {
    for (const subagent of [undefined, { enabled: false }]) {
      await writeFileContent(
        join(testDir, ".aider-desk", "agents", "mine", "config.json"),
        JSON.stringify({ id: "mine", name: "Mine", ...(subagent && { subagent }) }),
      );

      await expect(
        AiderdeskSubagent.fromFile({
          outputRoot: testDir,
          relativeFilePath: join("mine", "config.json"),
        }),
      ).rejects.toThrow(/not enabled as a subagent/);
    }
  });

  it("should warn when the id is one of AiderDesk's built-in profile ids", () => {
    const warn = vi.fn();
    const logger = { warn } as unknown as Logger;
    for (const id of ["default", "aider", "explorer", "reviewer"]) {
      AiderdeskSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: join(".aider-desk", "agents"),
        rulesyncSubagent: makeRulesyncSubagent({ aiderdesk: { id } }),
        logger,
      });
    }
    AiderdeskSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: join(".aider-desk", "agents"),
      rulesyncSubagent: makeRulesyncSubagent(),
      logger,
    });

    expect(warn).toHaveBeenCalledTimes(4);
    expect(warn.mock.calls[0]?.[0]).toContain('"default"');
  });

  it("should reject a profile that is not valid JSON", async () => {
    await writeFileContent(join(testDir, ".aider-desk", "agents", "bad", "config.json"), "{");

    await expect(
      AiderdeskSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: join("bad", "config.json"),
      }),
    ).rejects.toThrow(/Invalid JSON/);
  });

  it("should build an instance for deletion without reading the file", () => {
    const subagent = AiderdeskSubagent.forDeletion({
      outputRoot: testDir,
      relativeDirPath: join(".aider-desk", "agents"),
      relativeFilePath: join("old", "config.json"),
    });
    expect(subagent.getRelativeFilePath()).toBe(join("old", "config.json"));
  });

  it("should only target aiderdesk or wildcard subagents", () => {
    expect(AiderdeskSubagent.isTargetedByRulesyncSubagent(makeRulesyncSubagent())).toBe(true);
    expect(
      AiderdeskSubagent.isTargetedByRulesyncSubagent(makeRulesyncSubagent({ targets: ["cursor"] })),
    ).toBe(false);
  });
});
