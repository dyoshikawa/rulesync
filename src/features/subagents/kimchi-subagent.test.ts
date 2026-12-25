import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { KimchiSubagent } from "./kimchi-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";

describe("KimchiSubagent", () => {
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

  const makeRulesyncSubagent = (frontmatter: Record<string, unknown>) =>
    new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "auditor.md",
      frontmatter: { targets: ["*"], name: "auditor", ...frontmatter },
      body: "Audit the diff.",
      validate: true,
    });

  it("should use .kimchi/agents and the harness agents folder", () => {
    expect(KimchiSubagent.getSettablePaths().relativeDirPath).toBe(join(".kimchi", "agents"));
    expect(KimchiSubagent.getSettablePaths({ global: true }).relativeDirPath).toBe(
      join(".config", "kimchi", "harness", "agents"),
    );
  });

  it("should write description and the kimchi section, but no name", () => {
    const subagent = KimchiSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: join(".kimchi", "agents"),
      rulesyncSubagent: makeRulesyncSubagent({
        description: "Security: audits diffs",
        kimchi: { name: "ignored", tools: "read, grep", max_turns: 30, prompt_mode: "append" },
        claudecode: { model: "opus" },
      }),
    });

    expect(subagent.getRelativeFilePath()).toBe("auditor.md");
    const { frontmatter, body } = parseFrontmatter(subagent.getFileContent(), "auditor.md");
    expect(frontmatter).toEqual({
      description: "Security: audits diffs",
      tools: "read, grep",
      max_turns: 30,
      prompt_mode: "append",
    });
    expect(body.trim()).toBe("Audit the diff.");
  });

  it("should name an imported agent after its file and keep its other keys", async () => {
    await writeFileContent(
      join(testDir, ".kimchi", "agents", "critic.md"),
      "---\ndescription: Second opinion\nname: other\nthinking: xhigh\n---\nReview the plan.\n",
    );
    const subagent = await KimchiSubagent.fromFile({
      outputRoot: testDir,
      relativeFilePath: "critic.md",
    });
    const rulesync = subagent.toRulesyncSubagent();
    expect(rulesync.getRelativeFilePath()).toBe("critic.md");
    expect(rulesync.getFrontmatter()).toEqual({
      targets: ["*"],
      name: "critic",
      description: "Second opinion",
      kimchi: { thinking: "xhigh" },
    });
    expect(rulesync.getBody()).toBe("Review the plan.");
  });

  it("should import an agent file without a description", async () => {
    await writeFileContent(join(testDir, ".kimchi", "agents", "plain.md"), "Do the work.\n");
    const subagent = await KimchiSubagent.fromFile({
      outputRoot: testDir,
      relativeFilePath: "plain.md",
    });
    expect(subagent.toRulesyncSubagent().getFrontmatter()).toEqual({
      targets: ["*"],
      name: "plain",
    });
  });

  it("should only take subagents that target kimchi", () => {
    expect(
      KimchiSubagent.isTargetedByRulesyncSubagent(makeRulesyncSubagent({ targets: ["kimchi"] })),
    ).toBe(true);
    expect(
      KimchiSubagent.isTargetedByRulesyncSubagent(makeRulesyncSubagent({ targets: ["pi"] })),
    ).toBe(false);
  });
});
