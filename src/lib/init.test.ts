import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SKILL_FILE_NAME } from "../constants/general.js";
import {
  RULESYNC_AIIGNORE_RELATIVE_FILE_PATH,
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_HOOKS_LEGACY_RELATIVE_FILE_PATH,
  RULESYNC_HOOKS_RELATIVE_FILE_PATH,
  RULESYNC_MCP_LEGACY_RELATIVE_FILE_PATH,
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_OVERVIEW_FILE_NAME,
  RULESYNC_PERMISSIONS_LEGACY_RELATIVE_FILE_PATH,
  RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
  RULESYNC_SKILLS_RELATIVE_DIR_PATH,
  RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { RulesyncHooks } from "../features/hooks/rulesync-hooks.js";
import { RulesyncMcp } from "../features/mcp/rulesync-mcp.js";
import { RulesyncRule } from "../features/rules/rulesync-rule.js";
import { RulesyncSkill } from "../features/skills/rulesync-skill.js";
import { RulesyncSubagent } from "../features/subagents/rulesync-subagent.js";
import {
  assertPathResolvesInsideRoot,
  ensureDir,
  fileExists,
  PathOutsideRootError,
  getHomeDirectory,
  readFileContent,
  writeFileContent,
} from "../utils/file.js";
import { getUserConfigFilePath, init } from "./init.js";

vi.mock("../utils/file.js");
vi.mock("../features/hooks/rulesync-hooks.js");
vi.mock("../features/mcp/rulesync-mcp.js");
vi.mock("../features/rules/rulesync-rule.js");
vi.mock("../features/skills/rulesync-skill.js");
vi.mock("../features/subagents/rulesync-subagent.js");

const readGeneratedConfig = (): { features?: unknown; targets?: unknown } => {
  const configWriteCall = vi
    .mocked(writeFileContent)
    .mock.calls.find((call) => call[0] === RULESYNC_CONFIG_RELATIVE_FILE_PATH);
  expect(configWriteCall).toBeDefined();
  return JSON.parse(configWriteCall?.[1] ?? "{}");
};

describe("init", () => {
  beforeEach(() => {
    vi.mocked(ensureDir).mockResolvedValue(undefined);
    vi.mocked(assertPathResolvesInsideRoot).mockResolvedValue(undefined);
    vi.mocked(fileExists).mockResolvedValue(false);
    vi.mocked(writeFileContent).mockResolvedValue(undefined);
    vi.mocked(getHomeDirectory).mockReturnValue(join("/home", "tester"));
    vi.stubEnv("XDG_CONFIG_HOME", "");

    vi.mocked(RulesyncRule.getSettablePaths).mockReturnValue({
      recommended: { relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH },
    } as never);
    vi.mocked(RulesyncMcp.getSettablePaths).mockReturnValue({
      recommended: {
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.jsonc",
      },
      legacy: [
        {
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "mcp.json",
        },
        {
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
        },
      ],
    } as never);
    vi.mocked(RulesyncSubagent.getSettablePaths).mockReturnValue({
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    } as never);
    vi.mocked(RulesyncSkill.getSettablePaths).mockReturnValue({
      relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
    } as never);
    vi.mocked(RulesyncHooks.getSettablePaths).mockReturnValue({
      recommended: {
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.jsonc",
      },
      legacy: [
        {
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "hooks.json",
        },
      ],
    } as never);
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  describe("symbolic links out of the project", () => {
    it("skips only the sample whose write would leave the project", async () => {
      const overviewPath = join(RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME);
      vi.mocked(assertPathResolvesInsideRoot).mockImplementation(async ({ targetPath }) => {
        if (targetPath === overviewPath) {
          throw new PathOutsideRootError(`outside: ${targetPath}`);
        }
      });

      const result = await init();

      expect(result.sampleFiles).toContainEqual({
        created: false,
        path: overviewPath,
        outsideProject: true,
      });
      expect(writeFileContent).not.toHaveBeenCalledWith(overviewPath, expect.anything());
      expect(result.configFile).toMatchObject({ created: true });
      expect(result.sampleFiles.filter((file) => file.created).length).toBeGreaterThan(0);
    });
  });

  describe("return value", () => {
    it("should return InitResult with configFile and sampleFiles", async () => {
      const result = await init();

      expect(result).toHaveProperty("configFile");
      expect(result).toHaveProperty("sampleFiles");
      expect(result.configFile).toHaveProperty("created");
      expect(result.configFile).toHaveProperty("path");
      expect(Array.isArray(result.sampleFiles)).toBe(true);
    });

    it("should return created: true for new files", async () => {
      vi.mocked(fileExists).mockResolvedValue(false);

      const result = await init();

      expect(result.configFile.created).toBe(true);
      expect(result.sampleFiles.every((f) => f.created)).toBe(true);
    });

    it("should return created: false for existing files", async () => {
      vi.mocked(fileExists).mockResolvedValue(true);

      const result = await init();

      expect(result.configFile.created).toBe(false);
      expect(result.sampleFiles.every((f) => f.created === false)).toBe(true);
    });

    it("should return correct paths for all files", async () => {
      const result = await init();

      expect(result.configFile.path).toBe(RULESYNC_CONFIG_RELATIVE_FILE_PATH);

      const expectedPaths = [
        join(RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME),
        RULESYNC_MCP_RELATIVE_FILE_PATH,
        join(RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"),
        join(RULESYNC_SKILLS_RELATIVE_DIR_PATH, "project-context", SKILL_FILE_NAME),
        RULESYNC_HOOKS_RELATIVE_FILE_PATH,
        RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
      ];

      const actualPaths = result.sampleFiles.map((f) => f.path);
      for (const path of expectedPaths) {
        expect(actualPaths).toContain(path);
      }
    });
  });

  describe("directory creation", () => {
    it("should ensure all required directories exist", async () => {
      await init();

      expect(ensureDir).toHaveBeenCalledWith(RULESYNC_RULES_RELATIVE_DIR_PATH);
      expect(ensureDir).toHaveBeenCalledWith(RULESYNC_RELATIVE_DIR_PATH);
      expect(ensureDir).not.toHaveBeenCalledWith(RULESYNC_COMMANDS_RELATIVE_DIR_PATH);
      expect(ensureDir).toHaveBeenCalledWith(RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH);
      expect(ensureDir).toHaveBeenCalledWith(
        join(RULESYNC_SKILLS_RELATIVE_DIR_PATH, "project-context"),
      );
    });
  });

  describe("config file creation", () => {
    it("should create config file with correct content", async () => {
      vi.mocked(fileExists).mockResolvedValue(false);

      await init();

      const configWriteCall = vi
        .mocked(writeFileContent)
        .mock.calls.find((call) => call[0] === RULESYNC_CONFIG_RELATIVE_FILE_PATH);
      expect(configWriteCall).toBeDefined();

      const config = JSON.parse(configWriteCall?.[1] ?? "{}") as {
        features?: string[];
        targets?: string[];
      };
      expect(config.targets).toEqual(["codexcli", "claudecode", "opencode"]);
      expect(config.features).toEqual([
        "rules",
        "mcp",
        "subagents",
        "skills",
        "hooks",
        "permissions",
      ]);
    });

    it("should not create config file if it already exists", async () => {
      vi.mocked(fileExists).mockImplementation(async (path) => {
        return path === RULESYNC_CONFIG_RELATIVE_FILE_PATH;
      });

      const result = await init();

      expect(result.configFile.created).toBe(false);
      const configWriteCalls = vi
        .mocked(writeFileContent)
        .mock.calls.filter((call) => call[0] === RULESYNC_CONFIG_RELATIVE_FILE_PATH);
      expect(configWriteCalls.length).toBe(0);
    });
  });

  describe("user-level config template", () => {
    const userConfigPath = join("/home", "tester", ".config", "rulesync", "rulesync.jsonc");

    const stubUserConfig = (content: string): void => {
      vi.mocked(fileExists).mockImplementation(async (path) => path === userConfigPath);
      vi.mocked(readFileContent).mockResolvedValue(content);
    };

    it("resolves the file under ~/.config by default", () => {
      expect(getUserConfigFilePath()).toBe(userConfigPath);
    });

    it("honors an absolute XDG_CONFIG_HOME", () => {
      vi.stubEnv("XDG_CONFIG_HOME", join("/xdg", "config"));

      expect(getUserConfigFilePath()).toBe(join("/xdg", "config", "rulesync", "rulesync.jsonc"));
    });

    it("ignores a relative XDG_CONFIG_HOME", () => {
      vi.stubEnv("XDG_CONFIG_HOME", "relative/config");

      expect(getUserConfigFilePath()).toBe(userConfigPath);
    });

    it("seeds targets and features from the user config", async () => {
      stubUserConfig(`{
        // comments and trailing commas are fine
        "targets": ["cursor", "pi"],
        "features": ["rules", "skills"],
        "delete": false,
      }`);

      const result = await init();

      expect(result.configFile).toEqual({
        created: true,
        path: RULESYNC_CONFIG_RELATIVE_FILE_PATH,
        seededFrom: userConfigPath,
      });
      const config = readGeneratedConfig();
      expect(config.targets).toEqual(["cursor", "pi"]);
      expect(config.features).toEqual(["rules", "skills"]);
      // Only targets and features are inherited.
      expect(config).toMatchObject({ delete: true });
    });

    it("keeps the default for whichever key the user config omits", async () => {
      stubUserConfig(`{ "targets": ["cursor"] }`);

      await init();

      const config = readGeneratedConfig();
      expect(config.targets).toEqual(["cursor"]);
      expect(config.features).toEqual([
        "rules",
        "mcp",
        "subagents",
        "skills",
        "hooks",
        "permissions",
      ]);
    });

    it("omits the top-level features key when targets is in object form", async () => {
      stubUserConfig(`{ "targets": { "cursor": ["rules"], "claudecode": ["*"] } }`);

      await init();

      const config = readGeneratedConfig();
      expect(config.targets).toEqual({ cursor: ["rules"], claudecode: ["*"] });
      expect(config).not.toHaveProperty("features");
    });

    it("writes the replacement of a deprecated target alias into the new config", async () => {
      stubUserConfig(`{ "targets": { "grokcli": ["rules"] } }`);

      await init();

      expect(readGeneratedConfig().targets).toEqual({ grokbuild: ["rules"] });
    });

    it("falls back to the built-in defaults when the user config sets neither key", async () => {
      stubUserConfig(`{ "verbose": true }`);

      const result = await init();

      expect(result.configFile.seededFrom).toBeUndefined();
      expect(readGeneratedConfig().targets).toEqual(["codexcli", "claudecode", "opencode"]);
    });

    it("does not read the user config when rulesync.jsonc already exists", async () => {
      vi.mocked(fileExists).mockResolvedValue(true);

      const result = await init();

      expect(result.configFile.seededFrom).toBeUndefined();
      expect(readFileContent).not.toHaveBeenCalled();
    });

    it("fails loudly on a malformed user config", async () => {
      stubUserConfig(`{ "targets": [`);

      await expect(init()).rejects.toThrow(
        `Failed to load the user config ${JSON.stringify(userConfigPath)}`,
      );
      expect(writeFileContent).not.toHaveBeenCalledWith(
        RULESYNC_CONFIG_RELATIVE_FILE_PATH,
        expect.anything(),
      );
    });

    it("rejects an invalid target in the user config", async () => {
      stubUserConfig(`{ "targets": ["not-a-tool"] }`);

      await expect(init()).rejects.toThrow(
        `Failed to load the user config ${JSON.stringify(userConfigPath)}`,
      );
    });

    it("rejects object-form targets combined with features", async () => {
      stubUserConfig(`{ "targets": { "cursor": ["rules"] }, "features": ["rules"] }`);

      await expect(init()).rejects.toThrow("'features' must be omitted");
    });
  });

  describe("sample file creation", () => {
    it("should create rule sample file with correct frontmatter", async () => {
      await init();

      const ruleFilePath = join(RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME);
      const writeCall = vi.mocked(writeFileContent).mock.calls.find((c) => c[0] === ruleFilePath);

      expect(writeCall).toBeDefined();
      const content = writeCall?.[1] ?? "";
      expect(content).toContain("root: true");
      expect(content).toContain('targets: ["*"]');
      expect(content).toContain("# Project Overview");
    });

    it("should create MCP sample file", async () => {
      await init();

      const mcpFilePath = RULESYNC_MCP_RELATIVE_FILE_PATH;
      const writeCall = vi.mocked(writeFileContent).mock.calls.find((c) => c[0] === mcpFilePath);

      expect(writeCall).toBeDefined();
      const content = writeCall?.[1] ?? "";
      expect(content).toContain('"mcpServers"');
      // The scaffolded defaults: docs lookup, rulesync's own server, and
      // browser automation for SPA pages (issue #2432).
      expect(content).toContain('"deepwiki"');
      expect(content).toContain('"rulesync"');
      expect(content).toContain('"playwright"');
      expect(content).toContain('"@playwright/mcp"');
      expect(content).toContain('"--headless"');
    });

    it("should not create a command sample file", async () => {
      await init();

      const commandFilePath = join(RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "review-pr.md");
      const writeCall = vi
        .mocked(writeFileContent)
        .mock.calls.find((c) => c[0] === commandFilePath);

      expect(writeCall).toBeUndefined();
    });

    it("should create subagent sample file", async () => {
      await init();

      const subagentFilePath = join(RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md");
      const writeCall = vi
        .mocked(writeFileContent)
        .mock.calls.find((c) => c[0] === subagentFilePath);

      expect(writeCall).toBeDefined();
      const content = writeCall?.[1] ?? "";
      expect(content).toContain("name: planner");
    });

    it("should create skill sample file", async () => {
      await init();

      const skillFilePath = join(
        RULESYNC_SKILLS_RELATIVE_DIR_PATH,
        "project-context",
        SKILL_FILE_NAME,
      );
      const writeCall = vi.mocked(writeFileContent).mock.calls.find((c) => c[0] === skillFilePath);

      expect(writeCall).toBeDefined();
      const content = writeCall?.[1] ?? "";
      expect(content).toContain("name: project-context");
    });

    it("should not create a deprecated ignore sample file", async () => {
      await init();

      expect(
        vi
          .mocked(writeFileContent)
          .mock.calls.some((call) => call[0] === RULESYNC_AIIGNORE_RELATIVE_FILE_PATH),
      ).toBe(false);
    });

    it("should create hooks sample file", async () => {
      await init();

      const hooksFilePath = RULESYNC_HOOKS_RELATIVE_FILE_PATH;
      const writeCall = vi.mocked(writeFileContent).mock.calls.find((c) => c[0] === hooksFilePath);

      expect(writeCall).toBeDefined();
      const content = writeCall?.[1] ?? "";
      expect(content).toContain('"hooks"');
      expect(content).toContain('"postToolUse"');
    });

    it.each([
      [RULESYNC_MCP_LEGACY_RELATIVE_FILE_PATH, RULESYNC_MCP_RELATIVE_FILE_PATH],
      [RULESYNC_HOOKS_LEGACY_RELATIVE_FILE_PATH, RULESYNC_HOOKS_RELATIVE_FILE_PATH],
      [RULESYNC_PERMISSIONS_LEGACY_RELATIVE_FILE_PATH, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH],
    ])("should preserve an existing legacy source at %s", async (legacyPath, recommendedPath) => {
      vi.mocked(fileExists).mockImplementation(async (path) => path === legacyPath);

      const result = await init();

      expect(result.sampleFiles).toContainEqual({ created: false, path: legacyPath });
      expect(
        vi.mocked(writeFileContent).mock.calls.some((call) => call[0] === recommendedPath),
      ).toBe(false);
    });

    it("should include Codex CLI defaults in the permissions sample", async () => {
      await init();

      const writeCall = vi
        .mocked(writeFileContent)
        .mock.calls.find((call) => call[0] === RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
      expect(writeCall).toBeDefined();
      expect(JSON.parse(writeCall?.[1] ?? "{}")).toMatchObject({
        permission: {
          read: {
            ".env": "deny",
            "credentials/**": "deny",
          },
        },
        codexcli: {
          approval_policy: "on-request",
          approvals_reviewer: "auto_review",
          base_permission_profile: ":danger-full-access",
        },
      });
    });

    it("should not create files that already exist", async () => {
      const ruleFilePath = join(RULESYNC_RULES_RELATIVE_DIR_PATH, RULESYNC_OVERVIEW_FILE_NAME);
      vi.mocked(fileExists).mockImplementation(async (path) => {
        return path === ruleFilePath;
      });

      const result = await init();

      const ruleResult = result.sampleFiles.find((f) => f.path === ruleFilePath);
      expect(ruleResult?.created).toBe(false);

      const writeCall = vi.mocked(writeFileContent).mock.calls.find((c) => c[0] === ruleFilePath);
      expect(writeCall).toBeUndefined();
    });
  });

  describe("error handling", () => {
    it("should propagate ensureDir errors", async () => {
      vi.mocked(ensureDir).mockRejectedValueOnce(new Error("Permission denied"));

      await expect(init()).rejects.toThrow("Permission denied");
    });

    it("should propagate fileExists errors", async () => {
      vi.mocked(fileExists).mockRejectedValue(new Error("File system error"));

      await expect(init()).rejects.toThrow("File system error");
    });

    it("should propagate writeFileContent errors", async () => {
      vi.mocked(writeFileContent).mockRejectedValue(new Error("Write error"));

      await expect(init()).rejects.toThrow("Write error");
    });
  });
});
