import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { MimocodeSubagent } from "./mimocode-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";

describe("MimocodeSubagent", () => {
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

  describe("permission order", () => {
    const build = (
      permission: Readonly<Record<string, unknown>>,
      tools?: Readonly<Record<string, boolean>>,
    ) => {
      const logger = createMockLogger();
      const subagent = MimocodeSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        rulesyncSubagent: new RulesyncSubagent({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
          relativeFilePath: "reviewer.md",
          frontmatter: {
            targets: ["*"],
            name: "reviewer",
            description: "Reviews changes",
            mimocode: { permission, ...(tools !== undefined && { tools }) },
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

  it("should resolve project and global settable paths under the mimocode dirs", () => {
    expect(MimocodeSubagent.getSettablePaths().relativeDirPath).toBe(join(".mimocode", "agents"));
    expect(MimocodeSubagent.getSettablePaths({ global: true }).relativeDirPath).toBe(
      join(".config", "mimocode", "agents"),
    );
  });

  it("should read the mimocode section and round-trip it on import", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "docs-writer.md",
      frontmatter: {
        targets: ["mimocode"],
        name: "docs-writer",
        description: "Writes documentation",
        mimocode: { model: "model-x" },
        opencode: { model: "ignored" },
      },
      body: "Document the APIs",
      validate: false,
    });

    const subagent = MimocodeSubagent.fromRulesyncSubagent({
      rulesyncSubagent,
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    }) as MimocodeSubagent;

    expect(subagent).toBeInstanceOf(MimocodeSubagent);
    expect(subagent.getFrontmatter()).toMatchObject({ model: "model-x", mode: "subagent" });
    expect(subagent.toRulesyncSubagent().getFrontmatter()).toMatchObject({
      mimocode: { model: "model-x", mode: "subagent" },
    });
  });
});
