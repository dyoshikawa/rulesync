import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { FxSubagent } from "./fx-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";

const makeRulesyncSubagent = ({
  fileName = "reviewer.md",
  frontmatter = {},
  body = "Review the diff carefully.",
}: {
  fileName?: string;
  frontmatter?: Record<string, unknown>;
  body?: string;
} = {}) =>
  new RulesyncSubagent({
    outputRoot: ".",
    relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    relativeFilePath: fileName,
    frontmatter: {
      targets: ["*"],
      name: "reviewer",
      description: "Reviews changes without editing files",
      ...frontmatter,
    },
    body,
    validate: true,
  });

describe("FxSubagent", () => {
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

  it("should use .fx/agents for both scopes", () => {
    expect(FxSubagent.getSettablePaths().relativeDirPath).toBe(join(".fx", "agents"));
    expect(FxSubagent.getSettablePaths({ global: true }).relativeDirPath).toBe(
      join(".fx", "agents"),
    );
  });

  it("should write profile.json and prompt.md in a folder named after the subagent", () => {
    const files = FxSubagent.fromRulesyncSubagents({
      outputRoot: testDir,
      rulesyncSubagents: [
        makeRulesyncSubagent({ frontmatter: { fx: { tools: ["read_file"], effort: "high" } } }),
      ],
    });

    expect(files.map((file) => file.getRelativeFilePath())).toEqual([
      join("reviewer", "profile.json"),
      join("reviewer", "prompt.md"),
    ]);
    expect(JSON.parse(files[0]!.getFileContent())).toEqual({
      description: "Reviews changes without editing files",
      tools: ["read_file"],
      effort: "high",
    });
    expect(files[1]!.isPromptFile()).toBe(true);
    expect(files[1]!.getFileContent()).toBe("Review the diff carefully.\n");
  });

  it("should write an empty prompt.md for an empty body, so a stale prompt cannot survive", () => {
    const files = FxSubagent.fromRulesyncSubagents({
      outputRoot: testDir,
      rulesyncSubagents: [makeRulesyncSubagent({ body: "" })],
    });
    expect(files.map((file) => file.getRelativeFilePath())).toEqual([
      join("reviewer", "profile.json"),
      join("reviewer", "prompt.md"),
    ]);
    expect(files[1]!.getFileContent()).toBe("");
  });

  it("should drop permission_mode in project scope and keep it in global scope", () => {
    const logger = createMockLogger();
    const rulesyncSubagent = makeRulesyncSubagent({
      frontmatter: { fx: { permission_mode: "ask" } },
    });

    const project = FxSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      rulesyncSubagent,
      logger,
    });
    expect(project.getProfile()).not.toHaveProperty("permission_mode");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("permission_mode"));

    const global = FxSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      rulesyncSubagent,
      global: true,
    });
    expect(global.getProfile()?.permission_mode).toBe("ask");
  });

  it("should fall back to the name when there is no description", () => {
    const logger = createMockLogger();
    const subagent = FxSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      rulesyncSubagent: makeRulesyncSubagent({ frontmatter: { description: undefined } }),
      logger,
    });
    expect(subagent.getProfile()?.description).toBe("reviewer");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("no description"));
  });

  it("should skip invalid and reserved profile names", () => {
    const logger = createMockLogger();
    const files = FxSubagent.fromRulesyncSubagents({
      outputRoot: testDir,
      rulesyncSubagents: [
        makeRulesyncSubagent({ fileName: "Code Reviewer.md" }),
        makeRulesyncSubagent({ fileName: "main.md" }),
      ],
      logger,
    });
    expect(files).toEqual([]);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it("should import profile.json together with its prompt.md", async () => {
    await writeFileContent(
      join(testDir, ".fx", "agents", "planner", "profile.json"),
      JSON.stringify({ description: "Plans tasks", tools: ["*", "!shell"], prompt: "replace" }),
    );
    await writeFileContent(
      join(testDir, ".fx", "agents", "planner", "prompt.md"),
      "Break down tasks.\n",
    );

    const subagent = await FxSubagent.fromFile({
      outputRoot: testDir,
      relativeFilePath: join("planner", "profile.json"),
    });
    const rulesyncSubagent = subagent.toRulesyncSubagent();

    expect(rulesyncSubagent.getRelativeFilePath()).toBe("planner.md");
    expect(rulesyncSubagent.getFrontmatter()).toMatchObject({
      name: "planner",
      description: "Plans tasks",
      fx: { tools: ["*", "!shell"], prompt: "replace" },
    });
    expect(rulesyncSubagent.getBody()).toBe("Break down tasks.");
  });

  it("should reject a profile that is not valid JSON", async () => {
    await writeFileContent(join(testDir, ".fx", "agents", "bad", "profile.json"), "{");
    await expect(
      FxSubagent.fromFile({ outputRoot: testDir, relativeFilePath: join("bad", "profile.json") }),
    ).rejects.toThrow("Invalid JSON");
  });

  it("should build deletable instances for both files", () => {
    for (const fileName of ["profile.json", "prompt.md"]) {
      const subagent = FxSubagent.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".fx", "agents"),
        relativeFilePath: join("orphan", fileName),
      });
      expect(subagent.isDeletable()).toBe(true);
      expect(subagent.isPromptFile()).toBe(fileName === "prompt.md");
    }
  });

  it("should only target fx or wildcard subagents", () => {
    expect(FxSubagent.isTargetedByRulesyncSubagent(makeRulesyncSubagent())).toBe(true);
    expect(
      FxSubagent.isTargetedByRulesyncSubagent(
        makeRulesyncSubagent({ frontmatter: { targets: ["cursor"] } }),
      ),
    ).toBe(false);
  });
});
