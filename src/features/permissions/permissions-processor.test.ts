import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, readFileContent, writeFileContent } from "../../utils/file.js";
import { AugmentcodePermissions } from "./augmentcode-permissions.js";
import { ClaudecodePermissions } from "./claudecode-permissions.js";
import { ClinePermissions } from "./cline-permissions.js";
import { CodexcliPermissions } from "./codexcli-permissions.js";
import { KiloPermissions } from "./kilo-permissions.js";
import { KiroPermissions } from "./kiro-permissions.js";
import { OpencodePermissions } from "./opencode-permissions.js";
import { PermissionsProcessor } from "./permissions-processor.js";
import { QwencodePermissions } from "./qwencode-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

const logger = createMockLogger();

describe("PermissionsProcessor", () => {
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

  describe("constructor", () => {
    it("should create instance with default outputRoot", () => {
      const processor = new PermissionsProcessor({ logger, toolTarget: "claudecode" });

      expect(processor).toBeInstanceOf(PermissionsProcessor);
    });

    it("should create instance with custom outputRoot", () => {
      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      expect(processor).toBeInstanceOf(PermissionsProcessor);
    });

    it("should validate toolTarget parameter", () => {
      expect(() => {
        const _instance = new PermissionsProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "invalid-target" as any,
        });
      }).toThrow();
    });

    it("should accept claudecode tool target", () => {
      expect(() => {
        const _instance = new PermissionsProcessor({
          logger,
          outputRoot: testDir,
          toolTarget: "claudecode",
        });
      }).not.toThrow();
    });
  });

  describe("getToolTargets", () => {
    it("should return all permissions tool targets for project mode", () => {
      const targets = PermissionsProcessor.getToolTargets();
      expect(targets).toEqual([
        "amp",
        "antigravity-ide",
        "augmentcode",
        "claudecode",
        "cline",
        "codebuddy",
        "codewhale",
        "codexcli",
        "commandcode",
        "copilot",
        "copilotcli",
        "crush",
        "cursor",
        "devin",
        "factorydroid",
        "grokbuild",
        "kimchi",
        "kimi-code",
        "kilo",
        "kiro",
        "kiro-cli",
        "kiro-ide",
        "lettacode",
        "maki",
        "mimocode",
        "omp",
        "opencode",
        "opencodev1",
        "pi",
        "pool",
        "qoder",
        "qodercn",
        "qwencode",
        "reasonix",
        "roo",
        "rovodev",
        "tabnine",
        "takt",
        "vibe",
        "zcode",
        "zoocode",
        "deepcode",
      ]);
    });

    it("should return targets that support global mode", () => {
      const targets = PermissionsProcessor.getToolTargets({ global: true });
      expect(targets).toEqual([
        "amp",
        "antigravity-cli",
        "augmentcode",
        "bob",
        "claudecode",
        "codebuddy",
        "codewhale",
        "codexcli",
        "commandcode",
        "continue",
        "copilotcli",
        "crush",
        "cursor",
        "deepagents",
        "devin",
        "factorydroid",
        "fx",
        "gitlabduo",
        "goose",
        "grokbuild",
        "hermesagent",
        "kimchi",
        "kimi-code",
        "junie",
        "kilo",
        "kiro-cli",
        "kiro-ide",
        "lettacode",
        "maki",
        "mimocode",
        "omp",
        "opencode",
        "opencodev1",
        "pi",
        "pool",
        "qoder",
        "qodercn",
        "qwencode",
        "reasonix",
        "rovo",
        "rovodev",
        "tabnine",
        "takt",
        "vibe",
        "warp",
        "warpcli",
        "zcode",
        "zed",
        "trae",
        "deepcode",
      ]);
    });

    it("should return importable targets", () => {
      const targets = PermissionsProcessor.getToolTargets({ importOnly: true });
      expect(targets).toEqual([
        "amp",
        "antigravity-ide",
        "augmentcode",
        "claudecode",
        "cline",
        "codebuddy",
        "codewhale",
        "codexcli",
        "commandcode",
        "copilot",
        "copilotcli",
        "crush",
        "cursor",
        "devin",
        "factorydroid",
        "grokbuild",
        "kimchi",
        "kimi-code",
        "kilo",
        "kiro",
        "kiro-cli",
        "kiro-ide",
        "lettacode",
        "maki",
        "mimocode",
        "omp",
        "opencode",
        "opencodev1",
        "pi",
        "pool",
        "qoder",
        "qodercn",
        "qwencode",
        "reasonix",
        "roo",
        "rovodev",
        "tabnine",
        "takt",
        "vibe",
        "zcode",
        "zoocode",
        "deepcode",
      ]);
    });
  });

  describe("loadRulesyncFiles", () => {
    it("should load rulesync permissions file", async () => {
      const rulesyncDir = join(testDir, RULESYNC_RELATIVE_DIR_PATH);
      await ensureDir(rulesyncDir);
      await writeFileContent(
        join(rulesyncDir, RULESYNC_PERMISSIONS_FILE_NAME),
        JSON.stringify({
          permission: {
            bash: { "*": "ask", "git *": "allow" },
          },
        }),
      );

      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const files = await processor.loadRulesyncFiles();

      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(RulesyncPermissions);
    });

    it("should return empty array when permissions file does not exist", async () => {
      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const files = await processor.loadRulesyncFiles();

      expect(files).toHaveLength(0);
    });

    // Mirror the per-feature inputRoots threading assertion used in
    // commands-processor.test.ts: when inputRoots is set, loadRulesyncFiles
    // reads `<inputRoots[0]>/permissions.jsonc` (source tree itself) instead
    // of `<process.cwd()>/.rulesync/permissions.jsonc`.
    it("should read rulesync permissions file from inputRoots[0] instead of process.cwd()", async () => {
      const customRulesyncDir = join(testDir, "custom-rulesync-dir", RULESYNC_RELATIVE_DIR_PATH);
      await ensureDir(customRulesyncDir);
      await writeFileContent(
        join(customRulesyncDir, RULESYNC_PERMISSIONS_FILE_NAME),
        JSON.stringify({
          permission: {
            bash: { "git *": "allow" },
          },
        }),
      );

      // outputRoot is testDir (process.cwd()); no permissions file exists
      // there, so a successful load proves the processor read from inputRoots[0].
      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        inputRoots: [customRulesyncDir],
        toolTarget: "claudecode",
      });

      const files = await processor.loadRulesyncFiles();

      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(RulesyncPermissions);
    });
  });

  describe("loadToolFiles", () => {
    it("should load Claude Code settings.json", async () => {
      const settingsDir = join(testDir, ".claude");
      await ensureDir(settingsDir);
      await writeFileContent(
        join(settingsDir, "settings.json"),
        JSON.stringify({
          permissions: {
            allow: ["Bash(npm *)"],
          },
        }),
      );

      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const files = await processor.loadToolFiles();

      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(ClaudecodePermissions);
    });

    it("should return non-deletable files for forDeletion", async () => {
      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const files = await processor.loadToolFiles({ forDeletion: true });

      // ClaudecodePermissions.isDeletable() returns false, so should be empty
      expect(files).toHaveLength(0);
    });

    it("should load OpenCode opencode.jsonc", async () => {
      await writeFileContent(
        join(testDir, "opencode.jsonc"),
        JSON.stringify({
          permission: {
            bash: { "git *": "allow" },
          },
        }),
      );

      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "opencode",
      });

      const files = await processor.loadToolFiles();

      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(OpencodePermissions);
    });

    it("should load Codex CLI .codex/config.toml", async () => {
      const codexDir = join(testDir, ".codex");
      await ensureDir(codexDir);
      await writeFileContent(
        join(codexDir, "config.toml"),
        `
default_permissions = "rulesync"

[permissions.rulesync.filesystem]
"/workspace/project" = "read"
`,
      );

      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codexcli",
      });

      const files = await processor.loadToolFiles();

      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(CodexcliPermissions);
    });

    it("should load AugmentCode .augment/settings.json", async () => {
      const augmentDir = join(testDir, ".augment");
      await ensureDir(augmentDir);
      await writeFileContent(
        join(augmentDir, "settings.json"),
        JSON.stringify({
          toolPermissions: [{ toolName: "launch-process", permission: { type: "ask-user" } }],
        }),
      );

      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "augmentcode",
      });

      const files = await processor.loadToolFiles();

      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(AugmentcodePermissions);
    });

    it("should load Cline .cline/command-permissions.json", async () => {
      const clineDir = join(testDir, ".cline");
      await ensureDir(clineDir);
      await writeFileContent(
        join(clineDir, "command-permissions.json"),
        JSON.stringify({ allow: ["git *"], deny: ["rm *"] }),
      );

      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "cline",
      });

      const files = await processor.loadToolFiles();

      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(ClinePermissions);
    });

    it("should load Kilo kilo.jsonc", async () => {
      await writeFileContent(
        join(testDir, "kilo.jsonc"),
        JSON.stringify({ permission: { bash: { "git *": "allow" } } }),
      );

      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "kilo",
      });

      const files = await processor.loadToolFiles();

      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(KiloPermissions);
    });

    it("should load Qwencode .qwen/settings.json", async () => {
      const qwenDir = join(testDir, ".qwen");
      await ensureDir(qwenDir);
      await writeFileContent(
        join(qwenDir, "settings.json"),
        JSON.stringify({ permissions: { allow: ["Bash(npm *)"] } }),
      );

      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "qwencode",
      });

      const files = await processor.loadToolFiles();

      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(QwencodePermissions);
    });

    it("should load Kiro .kiro/agents/default.json", async () => {
      const kiroDir = join(testDir, ".kiro", "agents");
      await ensureDir(kiroDir);
      await writeFileContent(
        join(kiroDir, "default.json"),
        JSON.stringify({
          toolsSettings: {
            shell: {
              allowedCommands: ["git *"],
            },
          },
        }),
      );

      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "kiro",
      });

      const files = await processor.loadToolFiles();

      expect(files).toHaveLength(1);
      expect(files[0]).toBeInstanceOf(KiroPermissions);
    });
  });

  describe("convertRulesyncFilesToToolFiles", () => {
    it("should convert rulesync permissions to Claude Code tool files", async () => {
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {
            bash: { "npm *": "allow", "rm *": "deny" },
            edit: { "src/**": "allow" },
          },
        }),
      });

      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncPermissions]);

      expect(toolFiles).toHaveLength(1);
      expect(toolFiles[0]).toBeInstanceOf(ClaudecodePermissions);

      const content = JSON.parse(toolFiles[0]!.getFileContent());
      expect(content.permissions.allow).toContain("Bash(npm *)");
      expect(content.permissions.allow).toContain("Edit(src/**)");
      expect(content.permissions.deny).toContain("Bash(rm *)");
    });

    it("should throw when no rulesync permissions file is provided", async () => {
      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      await expect(processor.convertRulesyncFilesToToolFiles([])).rejects.toThrow(
        "No .rulesync/permissions.jsonc found.",
      );
    });

    it("should add .codewhale/config.toml for Codewhale project scope only when every shell command is denied", async () => {
      const toRulesync = (permission: Record<string, unknown>) =>
        new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({ permission }),
        });

      const projectFiles = await new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codewhale",
      }).convertRulesyncFilesToToolFiles([toRulesync({ bash: { "*": "deny" } })]);
      expect(projectFiles.map((file) => file.getRelativeFilePath())).toEqual([
        "constitution.json",
        "config.toml",
      ]);
      expect(projectFiles[1]?.getFileContent()).toContain("allow_shell = false");

      const otherFiles = await new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codewhale",
      }).convertRulesyncFilesToToolFiles([toRulesync({ bash: { "rm *": "deny" } })]);
      expect(otherFiles.map((file) => file.getRelativeFilePath())).toEqual(["constitution.json"]);

      // A deny authored in the tool-scoped `codewhale.permission` block counts too.
      const overrideFiles = await new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codewhale",
      }).convertRulesyncFilesToToolFiles([
        new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({
            permission: {},
            codewhale: { permission: { bash: { "*": "deny" } } },
          }),
        }),
      ]);
      expect(overrideFiles.map((file) => file.getRelativeFilePath())).toEqual([
        "constitution.json",
        "config.toml",
      ]);

      const globalFiles = await new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codewhale",
        global: true,
      }).convertRulesyncFilesToToolFiles([toRulesync({ bash: { "*": "deny" } })]);
      expect(globalFiles.map((file) => file.getRelativeFilePath())).toEqual(["permissions.toml"]);
    });

    it("should generate .codex/config.toml and .codex/rules/rulesync.rules for Codex CLI", async () => {
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {
            bash: { "git status": "allow", "rm -rf /": "deny" },
            read: { ".env": "deny" },
          },
        }),
      });

      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "codexcli",
      });

      const toolFiles = await processor.convertRulesyncFilesToToolFiles([rulesyncPermissions]);

      expect(toolFiles).toHaveLength(2);
      expect(toolFiles[0]).toBeInstanceOf(CodexcliPermissions);

      const ruleFile = toolFiles.find((file) => file.getRelativeFilePath() === "rulesync.rules");
      expect(ruleFile).toBeDefined();
      expect(ruleFile?.getRelativeDirPath()).toBe(".codex/rules");
      expect(ruleFile?.getFileContent()).toContain('pattern = ["git", "status"]');
      expect(ruleFile?.getFileContent()).toContain('decision = "forbidden"');
    });
  });

  describe("convertToolFilesToRulesyncFiles", () => {
    it("should convert Claude Code permissions to rulesync format", async () => {
      const claudePermissions = new ClaudecodePermissions({
        outputRoot: testDir,
        relativeDirPath: ".claude",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          permissions: {
            allow: ["Bash(npm *)"],
            deny: ["Bash(rm *)"],
          },
        }),
      });

      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles([claudePermissions]);

      expect(rulesyncFiles).toHaveLength(1);
      expect(rulesyncFiles[0]).toBeInstanceOf(RulesyncPermissions);

      const config = (rulesyncFiles[0] as RulesyncPermissions).getJson();
      expect(config.permission.bash!["npm *"]).toBe("allow");
      expect(config.permission.bash!["rm *"]).toBe("deny");
    });
  });

  describe("end-to-end generate flow", () => {
    it("should generate Claude Code settings.json from rulesync permissions", async () => {
      // Set up rulesync permissions
      const rulesyncDir = join(testDir, RULESYNC_RELATIVE_DIR_PATH);
      await ensureDir(rulesyncDir);
      await writeFileContent(
        join(rulesyncDir, RULESYNC_PERMISSIONS_FILE_NAME),
        JSON.stringify({
          permission: {
            bash: { "npm *": "allow", "git commit *": "allow", "rm *": "deny" },
            read: { ".env": "deny" },
            webfetch: { "domain:github.com": "allow" },
          },
        }),
      );

      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const rulesyncFiles = await processor.loadRulesyncFiles();
      expect(rulesyncFiles).toHaveLength(1);

      const toolFiles = await processor.convertRulesyncFilesToToolFiles(rulesyncFiles);
      expect(toolFiles).toHaveLength(1);

      await processor.writeAiFiles(toolFiles);

      const settingsPath = join(testDir, ".claude", "settings.json");
      const content = JSON.parse(await readFileContent(settingsPath));

      expect(content.permissions.allow).toContain("Bash(git commit *)");
      expect(content.permissions.allow).toContain("Bash(npm *)");
      expect(content.permissions.allow).toContain("WebFetch(domain:github.com)");
      expect(content.permissions.deny).toContain("Bash(rm *)");
      expect(content.permissions.deny).toContain("Read(.env)");
    });
  });

  describe("readBackGenerated", () => {
    it("reads back what a generate of the document gives", async () => {
      const processor = new PermissionsProcessor({
        logger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const readBack = await processor.readBackGenerated({
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.jsonc",
          fileContent: JSON.stringify({ permission: { bash: { "rm *": "deny" } } }),
        }),
      });

      expect(readBack?.permission).toEqual({ bash: { "rm *": "deny" } });
    });

    it("reports at debug level why it could not read back a generate", async () => {
      const debugLogger = createMockLogger();
      vi.spyOn(ClaudecodePermissions, "fromRulesyncPermissions").mockRejectedValue(
        new Error("generate failed"),
      );
      const processor = new PermissionsProcessor({
        logger: debugLogger,
        outputRoot: testDir,
        toolTarget: "claudecode",
      });

      const readBack = await processor.readBackGenerated({
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.jsonc",
          fileContent: JSON.stringify({ permission: { bash: { "rm *": "deny" } } }),
        }),
      });

      expect(readBack).toBeUndefined();
      expect(debugLogger.debug).toHaveBeenCalledWith(expect.stringContaining("generate failed"));
    });
  });
});
