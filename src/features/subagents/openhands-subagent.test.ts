import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { OpenhandsSubagent } from "./openhands-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";

describe("OpenhandsSubagent", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  const agentsDir = join(".openhands", "agents");

  beforeEach(async () => {
    const testSetup = await setupTestDirectory();
    testDir = testSetup.testDir;
    cleanup = testSetup.cleanup;
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const createRulesyncSubagent = (frontmatter: Record<string, unknown>, body = "Review code.") =>
    new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "code-reviewer.md",
      frontmatter: { targets: ["*"], name: "code-reviewer", ...frontmatter },
      body,
      validate: true,
    });

  describe("getSettablePaths", () => {
    it("uses .openhands/agents in both scopes", () => {
      expect(OpenhandsSubagent.getSettablePaths()).toEqual({ relativeDirPath: agentsDir });
      expect(OpenhandsSubagent.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: agentsDir,
      });
    });
  });

  describe("fromRulesyncSubagent", () => {
    it("writes name, description and the openhands section", () => {
      const subagent = OpenhandsSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: agentsDir,
        rulesyncSubagent: createRulesyncSubagent({
          description: "Reviews code",
          openhands: {
            tools: ["terminal", "file_editor"],
            model: "inherit",
            skills: ["code-style"],
            max_iteration_per_run: 20,
            permission_mode: "confirm_risky",
          },
        }),
      });

      expect(subagent.getRelativeDirPath()).toBe(agentsDir);
      expect(subagent.getRelativeFilePath()).toBe("code-reviewer.md");
      const { frontmatter, body } = parseFrontmatter(subagent.getFileContent());
      expect(frontmatter).toEqual({
        name: "code-reviewer",
        description: "Reviews code",
        tools: ["terminal", "file_editor"],
        model: "inherit",
        skills: ["code-style"],
        max_iteration_per_run: 20,
        permission_mode: "confirm_risky",
      });
      expect(body.trim()).toBe("Review code.");
    });

    it("does not copy sections of other tools", () => {
      const subagent = OpenhandsSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: agentsDir,
        rulesyncSubagent: createRulesyncSubagent({
          description: "Reviews code",
          claudecode: { model: "opus" },
        }),
      });

      const { frontmatter } = parseFrontmatter(subagent.getFileContent());
      expect(frontmatter).toEqual({ name: "code-reviewer", description: "Reviews code" });
    });

    it("rejects a permission_mode OpenHands would refuse to load", () => {
      expect(() =>
        OpenhandsSubagent.fromRulesyncSubagent({
          outputRoot: testDir,
          relativeDirPath: agentsDir,
          rulesyncSubagent: createRulesyncSubagent({
            openhands: { permission_mode: "yolo" },
          }),
        }),
      ).toThrow();
    });
  });

  describe("fromFile and toRulesyncSubagent", () => {
    it("round-trips OpenHands-specific fields through the openhands section", async () => {
      await writeFileContent(
        join(testDir, agentsDir, "security.md"),
        `---
name: security
description: Security expert
tools: terminal
permission_mode: always_confirm
color: red
---

Look for vulnerabilities.
`,
      );

      const subagent = await OpenhandsSubagent.fromFile({ relativeFilePath: "security.md" });
      const rulesyncSubagent = subagent.toRulesyncSubagent();

      expect(rulesyncSubagent.getFrontmatter()).toEqual({
        targets: ["*"],
        name: "security",
        description: "Security expert",
        openhands: { tools: "terminal", permission_mode: "always_confirm", color: "red" },
      });
      expect(rulesyncSubagent.getBody()).toBe("Look for vulnerabilities.");
      expect(rulesyncSubagent.getRelativeFilePath()).toBe("security.md");
    });

    it("reads from the home-relative directory in global mode", async () => {
      await writeFileContent(
        join(testDir, agentsDir, "helper.md"),
        "---\nname: helper\n---\n\nHelp.\n",
      );

      const subagent = await OpenhandsSubagent.fromFile({
        outputRoot: testDir,
        relativeFilePath: "helper.md",
        global: true,
      });

      expect(subagent.getFilePath()).toBe(join(testDir, agentsDir, "helper.md"));
      expect(subagent.getFrontmatter().name).toBe("helper");
    });

    it.each([false, true])(
      "names an agent without a name after its file (global: %s)",
      async (global) => {
        await writeFileContent(
          join(testDir, agentsDir, "nameless.md"),
          "---\ncolor: red\n---\n\nX\n",
        );

        const subagent = await OpenhandsSubagent.fromFile({
          outputRoot: testDir,
          relativeFilePath: "nameless.md",
          global,
        });

        expect(subagent.toRulesyncSubagent().getFrontmatter()).toEqual({
          targets: ["*"],
          name: "nameless",
          openhands: { color: "red" },
        });
      },
    );

    it("throws on an invalid permission_mode", async () => {
      await writeFileContent(
        join(testDir, agentsDir, "broken.md"),
        "---\nname: broken\npermission_mode: yolo\n---\n\nX\n",
      );

      await expect(OpenhandsSubagent.fromFile({ relativeFilePath: "broken.md" })).rejects.toThrow(
        /Invalid frontmatter/,
      );
    });
  });

  describe("isFileOwned", () => {
    it("leaves README.md out, in any case, like OpenHands", async () => {
      for (const relativeFilePath of ["README.md", "readme.md", "ReadMe.md"]) {
        expect(await OpenhandsSubagent.isFileOwned({ relativeFilePath })).toBe(false);
      }
      expect(await OpenhandsSubagent.isFileOwned({ relativeFilePath: "reviewer.md" })).toBe(true);
    });
  });

  describe("OH_PERSISTENCE_DIR", () => {
    it("warns once in global mode when it points OpenHands elsewhere", () => {
      vi.stubEnv("OH_PERSISTENCE_DIR", join(testDir, "persistence"));
      const logger = createMockLogger();

      for (let i = 0; i < 2; i++) {
        OpenhandsSubagent.fromRulesyncSubagent({
          outputRoot: testDir,
          relativeDirPath: agentsDir,
          rulesyncSubagent: createRulesyncSubagent({}),
          global: true,
          logger,
        });
      }

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(join(testDir, "persistence", "agents")),
      );
    });

    it("does not warn in project mode or when it matches the written directory", () => {
      const logger = createMockLogger();
      vi.stubEnv("OH_PERSISTENCE_DIR", join(testDir, "persistence"));
      OpenhandsSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: agentsDir,
        rulesyncSubagent: createRulesyncSubagent({}),
        logger,
      });
      vi.stubEnv("OH_PERSISTENCE_DIR", join(testDir, ".openhands"));
      OpenhandsSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        relativeDirPath: agentsDir,
        rulesyncSubagent: createRulesyncSubagent({}),
        global: true,
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe("isTargetedByRulesyncSubagent", () => {
    it("honors targets", () => {
      expect(
        OpenhandsSubagent.isTargetedByRulesyncSubagent(createRulesyncSubagent({ targets: ["*"] })),
      ).toBe(true);
      expect(
        OpenhandsSubagent.isTargetedByRulesyncSubagent(
          createRulesyncSubagent({ targets: ["openhands"] }),
        ),
      ).toBe(true);
      expect(
        OpenhandsSubagent.isTargetedByRulesyncSubagent(
          createRulesyncSubagent({ targets: ["claudecode"] }),
        ),
      ).toBe(false);
    });
  });
});
