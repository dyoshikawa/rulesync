import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { RovoSubagent } from "./rovo-subagent.js";
import { RovodevSubagent } from "./rovodev-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";

describe("RovoSubagent", () => {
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

  const makeRulesyncSubagent = (targets: string[]) =>
    new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "reviewer.md",
      frontmatter: {
        targets,
        name: "reviewer",
        description: "Review code",
        rovodev: { tools: ["grep"] },
      } as never,
      body: "You are a reviewer.",
    });

  it("should use ~/.rovo/subagents, leaving rovodev on ~/.rovodev/subagents", () => {
    expect(RovoSubagent.getSettablePaths({ global: true }).relativeDirPath).toBe(
      join(".rovo", "subagents"),
    );
    expect(RovodevSubagent.getSettablePaths({ global: true }).relativeDirPath).toBe(
      join(".rovodev", "subagents"),
    );
  });

  it("should write the rovodev section into a ~/.rovo/subagents file", () => {
    const subagent = RovoSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      rulesyncSubagent: makeRulesyncSubagent(["rovo"]),
      global: true,
    });

    expect(subagent).toBeInstanceOf(RovoSubagent);
    expect(subagent.getRelativeDirPath()).toBe(join(".rovo", "subagents"));
    expect(subagent.getFileContent()).toBe(
      "---\nname: reviewer\ndescription: Review code\ntools:\n  - grep\n---\nYou are a reviewer.\n",
    );
  });

  it("should name both the rovodev section and the rovo target when the section is not a mapping", () => {
    const logger = createMockLogger();
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "reviewer.md",
      frontmatter: {
        targets: ["rovo"],
        name: "reviewer",
        description: "Review code",
        rovodev: "oops",
      },
      body: "You are a reviewer.",
      validate: false,
    } as never);

    RovoSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      rulesyncSubagent,
      global: true,
      logger,
    });

    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      'Subagent reviewer.md has a "rovodev" section that is not a mapping; ignoring it for rovo.',
    );
  });

  it("should be targeted by rovo only", () => {
    expect(RovoSubagent.isTargetedByRulesyncSubagent(makeRulesyncSubagent(["rovo"]))).toBe(true);
    expect(RovoSubagent.isTargetedByRulesyncSubagent(makeRulesyncSubagent(["rovodev"]))).toBe(
      false,
    );
    expect(RovodevSubagent.isTargetedByRulesyncSubagent(makeRulesyncSubagent(["rovo"]))).toBe(
      false,
    );
  });

  it("should import a ~/.rovo/subagents file back into the rovodev section", async () => {
    await writeFileContent(
      join(testDir, ".rovo", "subagents", "reviewer.md"),
      "---\nname: reviewer\ndescription: Review code\ntools:\n  - grep\n---\nYou are a reviewer.\n",
    );

    const subagent = await RovoSubagent.fromFile({
      outputRoot: testDir,
      relativeFilePath: "reviewer.md",
      global: true,
    });

    expect(subagent).toBeInstanceOf(RovoSubagent);
    expect(subagent.toRulesyncSubagent().getFrontmatter()).toEqual({
      targets: ["*"],
      name: "reviewer",
      description: "Review code",
      rovodev: { tools: ["grep"] },
    });
  });

  it("should build a RovoSubagent for deletion", () => {
    const subagent = RovoSubagent.forDeletion({
      outputRoot: testDir,
      relativeDirPath: join(".rovo", "subagents"),
      relativeFilePath: "reviewer.md",
    });

    expect(subagent).toBeInstanceOf(RovoSubagent);
  });
});
