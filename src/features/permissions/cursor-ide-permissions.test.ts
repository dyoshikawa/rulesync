import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import type { PermissionsConfig } from "../../types/permissions.js";
import { readFileContent, writeFileContent } from "../../utils/file.js";
import {
  createCursorIdePermissionsFile,
  deriveCursorIdeAllowlists,
} from "./cursor-ide-permissions.js";

describe("Cursor IDE permissions.json", () => {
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

  const filePath = (): string => join(testDir, ".cursor", "permissions.json");

  const optedIn = (permission: PermissionsConfig["permission"]): PermissionsConfig => ({
    permission,
    cursor: { ideAllowlists: true },
  });

  describe("deriveCursorIdeAllowlists", () => {
    it("maps bash allow rules to command prefixes", () => {
      const logger = createMockLogger();
      const result = deriveCursorIdeAllowlists({
        config: {
          permission: { bash: { "git status *": "allow", ls: "allow", "npm *": "allow" } },
        },
        logger,
      });
      expect(result.terminalAllowlist).toEqual(["git status", "ls", "npm"]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("skips the catch-all and non-prefix globs with a warning", () => {
      const logger = createMockLogger();
      const result = deriveCursorIdeAllowlists({
        config: { permission: { bash: { "*": "allow", "git * push": "allow", "*.sh": "allow" } } },
        logger,
      });
      expect(result.terminalAllowlist).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("not a command prefix"));
    });

    it.each(["git:push", "git:"])(
      "skips %s, which Cursor would read as a base:argsGlob entry",
      (pattern) => {
        const logger = createMockLogger();
        const result = deriveCursorIdeAllowlists({
          config: { permission: { bash: { [pattern]: "allow", "git push *": "deny" } } },
          logger,
        });
        expect(result.terminalAllowlist).toEqual([]);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("not a command prefix"));
      },
    );

    it("withholds allows that overlap a bash deny or ask at prefix width", () => {
      const logger = createMockLogger();
      const result = deriveCursorIdeAllowlists({
        config: {
          permission: {
            bash: {
              git: "allow",
              "pnpm *": "allow",
              "ls *": "allow",
              "git push *": "deny",
              "pnpm publish *": "ask",
            },
          },
        },
        logger,
      });
      expect(result.terminalAllowlist).toEqual(["ls"]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("withheld 2 'bash'"));
    });

    it("withholds every allow under an all-tools catch-all restriction", () => {
      const result = deriveCursorIdeAllowlists({
        config: {
          permission: {
            "*": { "*": "ask" },
            bash: { "git *": "allow" },
            mcp__github__list_issues: { "*": "allow" },
          },
        },
        logger: createMockLogger(),
      });
      expect(result).toEqual({ terminalAllowlist: [], mcpAllowlist: [] });
    });

    it("maps MCP allow rules to server:tool entries", () => {
      const logger = createMockLogger();
      const result = deriveCursorIdeAllowlists({
        config: {
          permission: {
            mcp__github__list_issues: { "*": "allow" },
            mcp__linear: { "*": "allow" },
            mcp: { "notion:search": "allow" },
          },
        },
        logger,
      });
      expect(result.mcpAllowlist).toEqual(["github:list_issues", "linear:*", "notion:search"]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("skips MCP argument patterns and withholds allows a restriction overlaps", () => {
      const logger = createMockLogger();
      const result = deriveCursorIdeAllowlists({
        config: {
          permission: {
            mcp__github__create_issue: { "repo:*": "allow" },
            mcp__github: { "*": "allow" },
            mcp__GitHub__delete_repo: { "*": "deny" },
            mcp__linear__list_issues: { "*": "allow" },
          },
        },
        logger,
      });
      expect(result.mcpAllowlist).toEqual(["linear:list_issues"]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("no 'server:tool' form"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("withheld 1 MCP"));
    });
  });

  it("does not let a whole-server restriction reach a server whose name it starts", () => {
    const logger = createMockLogger();
    const result = deriveCursorIdeAllowlists({
      config: {
        permission: {
          mcp__github: { "*": "deny" },
          "mcp__github-enterprise": { "*": "allow" },
        },
      },
      logger,
    });
    expect(result.mcpAllowlist).toEqual(["github-enterprise:*"]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("withholds terminal allows a trailing :* restriction covers", () => {
    const result = deriveCursorIdeAllowlists({
      config: {
        permission: {
          bash: { "git push:*": "deny", "git push": "allow", "git status": "allow" },
        },
      },
      logger: createMockLogger(),
    });
    expect(result.terminalAllowlist).toEqual(["git status"]);
  });

  it("withholds MCP allows an all-tools restriction names in mcp__ form", () => {
    const logger = createMockLogger();
    const result = deriveCursorIdeAllowlists({
      config: {
        permission: {
          "*": { mcp__github__delete_repo: "deny" },
          mcp__github: { "*": "allow" },
          mcp__linear: { "*": "allow" },
        },
      },
      logger,
    });
    expect(result.mcpAllowlist).toEqual(["linear:*"]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("withheld 1 MCP"));
  });

  describe("createCursorIdePermissionsFile", () => {
    it("writes nothing without the ideAllowlists opt-in", async () => {
      const file = await createCursorIdePermissionsFile({
        outputRoot: testDir,
        config: { permission: { bash: { "git *": "allow" } } },
        logger: createMockLogger(),
      });
      expect(file).toBeNull();
    });

    it("does not create an empty file when nothing is derived", async () => {
      const file = await createCursorIdePermissionsFile({
        outputRoot: testDir,
        config: optedIn({ read: { "src/**": "allow" } }),
        logger: createMockLogger(),
      });
      expect(file).toBeNull();
    });

    it("writes both allowlists to .cursor/permissions.json", async () => {
      const file = await createCursorIdePermissionsFile({
        outputRoot: testDir,
        config: optedIn({
          bash: { "git *": "allow" },
          mcp__github__list_issues: { "*": "allow" },
        }),
        logger: createMockLogger(),
      });
      expect(file?.getRelativeDirPath()).toBe(".cursor");
      expect(file?.getRelativeFilePath()).toBe("permissions.json");
      expect(JSON.parse(file?.getFileContent() ?? "")).toEqual({
        terminalAllowlist: ["git"],
        mcpAllowlist: ["github:list_issues"],
      });
    });

    it("keeps autoRun and comments, replaces the owned lists and stays stable", async () => {
      await writeFileContent(
        filePath(),
        [
          "{",
          "  // team steering",
          '  "autoRun": { "allow_instructions": ["Reads under ./dist are fine."] },',
          '  "terminalAllowlist": ["stale"],',
          '  "mcpAllowlist": ["old:tool"]',
          "}",
          "",
        ].join("\n"),
      );
      const config = optedIn({ bash: { "pnpm *": "allow" } });

      for (let run = 0; run < 2; run++) {
        const file = await createCursorIdePermissionsFile({
          outputRoot: testDir,
          config,
          logger: createMockLogger(),
        });
        await writeFileContent(filePath(), file?.getFileContent() ?? "");
      }

      const content = await readFileContent(filePath());
      expect(content).toContain("// team steering");
      expect(content).not.toContain("stale");
      expect(content).not.toContain("mcpAllowlist");
      expect(content.match(/terminalAllowlist/g)).toHaveLength(1);
      expect(content).toContain('"pnpm"');
      expect(content).toContain("Reads under ./dist are fine.");
    });

    it("refuses to overwrite a file that is not valid JSONC", async () => {
      await writeFileContent(filePath(), "{ not json");
      await expect(
        createCursorIdePermissionsFile({
          outputRoot: testDir,
          config: optedIn({ bash: { "git *": "allow" } }),
          logger: createMockLogger(),
        }),
      ).rejects.toThrow();
    });
  });
});
