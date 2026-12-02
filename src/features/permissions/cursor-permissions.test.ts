import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { CursorPermissions } from "./cursor-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

describe("CursorPermissions", () => {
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

  describe("getSettablePaths", () => {
    it("should return project path .cursor/cli.json by default", () => {
      const paths = CursorPermissions.getSettablePaths();
      expect(paths).toEqual({ relativeDirPath: ".cursor", relativeFilePath: "cli.json" });
    });

    it("should return global path .cursor/cli-config.json when global=true", () => {
      const paths = CursorPermissions.getSettablePaths({ global: true });
      expect(paths).toEqual({ relativeDirPath: ".cursor", relativeFilePath: "cli-config.json" });
    });
  });

  describe("isDeletable", () => {
    it("should return false because the cli config can hold non-permissions settings", () => {
      const instance = new CursorPermissions({
        relativeDirPath: ".cursor",
        relativeFilePath: "cli.json",
        fileContent: "{}",
      });
      expect(instance.isDeletable()).toBe(false);
    });
  });

  describe("fromRulesyncPermissions", () => {
    it("should convert rulesync allow/deny rules to Cursor allow/deny entries", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {
            bash: { "git *": "allow", "rm -rf *": "deny" },
            read: { "src/**": "allow" },
            write: { "src/**": "allow" },
            webfetch: { "github.com": "allow" },
          },
        }),
      });

      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.permissions.allow).toContain("Shell(git *)");
      expect(parsed.permissions.allow).toContain("Read(src/**)");
      expect(parsed.permissions.allow).toContain("Write(src/**)");
      expect(parsed.permissions.allow).toContain("WebFetch(github.com)");
      expect(parsed.permissions.deny).toContain("Shell(rm -rf *)");
    });

    it("should not auto-approve a bash allow that an all-tools deny covers", async () => {
      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({
            permission: {
              "*": { "rm *": "deny" },
              bash: { "rm *": "allow", "git *": "allow" },
            },
          }),
        }),
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.permissions.allow).toEqual(["Shell(git *)"]);
      expect(parsed.permissions.deny).toContain("Shell(rm *)");
    });

    it("should warn and skip 'ask' rules because Cursor CLI does not support ask", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {
            bash: { "git *": "allow", "*": "ask" },
          },
        }),
      });

      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      // The catch-all ask covers `git *`, and Cursor prompts for anything it
      // does not auto-approve, so the allow is withheld rather than answering
      // the prompt the ask asks for.
      expect(parsed.permissions.allow).toEqual([]);
      expect(JSON.stringify(parsed.permissions.allow)).not.toContain("ask");
      expect(JSON.stringify(parsed.permissions.deny ?? [])).not.toContain("ask");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`do not support the "ask" action`),
      );
    });

    it("should preserve unrelated existing permission entries (e.g. Mcp)", async () => {
      const logger = createMockLogger();
      const cursorDir = join(testDir, ".cursor");
      await ensureDir(cursorDir);
      await writeFileContent(
        join(cursorDir, "cli.json"),
        JSON.stringify({
          version: 1,
          editor: { vimMode: false },
          permissions: {
            allow: ["Mcp(custom:tool)"],
            deny: ["Mcp(dangerous:tool)"],
          },
        }),
      );

      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {
            bash: { "git *": "allow" },
          },
        }),
      });

      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.version).toBe(1);
      expect(parsed.editor).toEqual({ vimMode: false });
      expect(parsed.permissions.allow).toContain("Mcp(custom:tool)");
      expect(parsed.permissions.allow).toContain("Shell(git *)");
      expect(parsed.permissions.deny).toContain("Mcp(dangerous:tool)");
    });

    it("should map per-tool MCP categories to Mcp(server:tool) entries", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {
            mcp__puppeteer__navigate: { "*": "allow" },
            mcp__github__create_issue: { "*": "deny" },
          },
        }),
      });

      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.permissions.allow).toContain("Mcp(puppeteer:navigate)");
      expect(parsed.permissions.deny).toContain("Mcp(github:create_issue)");
    });

    it("should default-stamp version: 1 when generating from a fresh config (global)", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: { bash: { "git *": "allow" } },
        }),
      });

      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
        global: true,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.version).toBe(1);
    });

    it("should not stamp version or editor into a project config", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: { bash: { "git *": "allow" } },
        }),
      });

      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      // Cursor applies only `permissions` from a project config, so anything
      // else rulesync wrote here would be a key Cursor ignores.
      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.version).toBeUndefined();
      expect(parsed.editor).toBeUndefined();
      expect(parsed.permissions.allow).toEqual(["Shell(git *)"]);
    });

    it("should default-stamp editor.vimMode (global) and keep allow empty for deny-only configs", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {
            bash: { "git push --force*": "deny" },
          },
        }),
      });

      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
        global: true,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.editor).toEqual({ vimMode: false });
      expect(parsed.permissions.allow).toEqual([]);
      expect(parsed.permissions.deny).toEqual(["Shell(git push --force*)"]);
    });

    it("should preserve a pre-existing editor.vimMode value", async () => {
      const logger = createMockLogger();
      const cursorDir = join(testDir, ".cursor");
      await ensureDir(cursorDir);
      // `editor` is only rulesync-managed in global scope, so the preserving
      // merge is exercised against the global file.
      await writeFileContent(
        join(cursorDir, "cli-config.json"),
        JSON.stringify({
          version: 1,
          editor: { vimMode: true, fontSize: 14 },
          permissions: {},
        }),
      );

      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: { bash: { "git *": "allow" } },
        }),
      });

      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
        global: true,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.editor).toEqual({ vimMode: true, fontSize: 14 });
    });

    it("should preserve a pre-existing non-1 version value", async () => {
      const logger = createMockLogger();
      const cursorDir = join(testDir, ".cursor");
      await ensureDir(cursorDir);
      // `version` is only rulesync-managed in global scope.
      await writeFileContent(
        join(cursorDir, "cli-config.json"),
        JSON.stringify({
          version: 2,
          permissions: {},
        }),
      );

      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: { bash: { "git *": "allow" } },
        }),
      });

      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
        global: true,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.version).toBe(2);
    });

    it("should warn about a non-object editor only in global scope", async () => {
      const cursorDir = join(testDir, ".cursor");
      await ensureDir(cursorDir);
      await writeFileContent(join(cursorDir, "cli.json"), JSON.stringify({ editor: "bad" }));
      await writeFileContent(join(cursorDir, "cli-config.json"), JSON.stringify({ editor: "bad" }));

      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission: { bash: { "git *": "allow" } } }),
      });

      // Project scope passes `editor` straight through, so warning that the
      // value is being ignored would be untrue.
      const projectLogger = createMockLogger();
      const project = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger: projectLogger,
      });
      expect(vi.mocked(projectLogger.warn)).not.toHaveBeenCalled();
      expect(JSON.parse(project.getFileContent()).editor).toBe("bad");

      // Global scope really does replace it, so it says so.
      const globalLogger = createMockLogger();
      const globalResult = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger: globalLogger,
        global: true,
      });
      expect(vi.mocked(globalLogger.warn).mock.calls.flat().join("\n")).toContain(
        "non-object `editor` field",
      );
      expect(JSON.parse(globalResult.getFileContent()).editor).toEqual({ vimMode: false });
    });

    it("should pass a project config's existing keys through untouched", async () => {
      const logger = createMockLogger();
      const cursorDir = join(testDir, ".cursor");
      await ensureDir(cursorDir);
      // Including a `version` an earlier rulesync stamped here: rulesync cannot
      // tell its own key from a hand-written one, so it does not delete either.
      await writeFileContent(
        join(cursorDir, "cli.json"),
        JSON.stringify({ version: 2, editor: { vimMode: true }, permissions: {} }),
      );

      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({ permission: { bash: { "git *": "allow" } } }),
        }),
        logger,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.version).toBe(2);
      expect(parsed.editor).toEqual({ vimMode: true });
      expect(parsed.permissions.allow).toEqual(["Shell(git *)"]);
    });

    it("should write to global path .cursor/cli-config.json when global=true", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: { bash: { "git *": "allow" } },
        }),
      });

      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
        global: true,
      });

      expect(cursorPermissions.getRelativeDirPath()).toBe(".cursor");
      expect(cursorPermissions.getRelativeFilePath()).toBe("cli-config.json");
    });
  });

  describe("cursor override (approvalMode / sandbox)", () => {
    it("merges approvalMode and sandbox from the cursor override into cli-config.json", async () => {
      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({
            permission: { bash: { "git *": "allow" } },
            cursor: { approvalMode: "auto-review", sandbox: { mode: "workspace-write" } },
          }),
        }),
        global: true,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.approvalMode).toBe("auto-review");
      expect(parsed.sandbox).toEqual({ mode: "workspace-write" });
      // The managed permissions block is still driven by the shared block.
      expect(parsed.permissions.allow).toContain("Shell(git *)");
    });

    it("keeps the ideAllowlists opt-in out of cli.json and cli-config.json without warning", async () => {
      for (const global of [false, true]) {
        const logger = createMockLogger();
        const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: new RulesyncPermissions({
            relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
            relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
            fileContent: JSON.stringify({
              permission: { bash: { "git *": "allow" } },
              cursor: { ideAllowlists: true },
            }),
          }),
          logger,
          global,
        });

        const parsed = JSON.parse(cursorPermissions.getFileContent());
        expect(parsed.ideAllowlists).toBeUndefined();
        expect(logger.warn).not.toHaveBeenCalled();
      }
    });

    it("returns the IDE permissions.json as an auxiliary file only under the opt-in", async () => {
      const logger = createMockLogger();
      const off = await CursorPermissions.getAuxiliaryFiles({
        outputRoot: testDir,
        config: { permission: { bash: { "git *": "allow" } } },
        global: false,
        logger,
      });
      expect(off).toEqual([]);

      const on = await CursorPermissions.getAuxiliaryFiles({
        outputRoot: testDir,
        config: { permission: { bash: { "git *": "allow" } }, cursor: { ideAllowlists: true } },
        global: true,
        logger,
      });
      expect(on.map((file) => file.getRelativeFilePath())).toEqual(["permissions.json"]);
      expect(JSON.parse(on[0]?.getFileContent() ?? "")).toEqual({ terminalAllowlist: ["git"] });
    });

    it("does not let the override clobber the managed permissions block", async () => {
      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({
            permission: { bash: { "git *": "allow" } },
            // A stray `permissions` in the override must be ignored.
            cursor: { approvalMode: "unrestricted", permissions: { allow: ["Shell(evil)"] } },
          }),
        }),
        global: true,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.approvalMode).toBe("unrestricted");
      expect(parsed.permissions.allow).toEqual(["Shell(git *)"]);
    });

    it("does not let the override clobber managed version/editor", async () => {
      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({
            permission: { bash: { "git *": "allow" } },
            cursor: { approvalMode: "auto-review", version: 99, editor: { vimMode: true } },
          }),
        }),
        global: true,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.approvalMode).toBe("auto-review");
      // rulesync-managed fields win over the override.
      expect(parsed.version).toBe(1);
      expect(parsed.editor).toEqual({ vimMode: false });
    });

    it("warns and skips the global-only override keys in project scope", async () => {
      const logger = createMockLogger();
      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({
            permission: { bash: { "git *": "allow" } },
            cursor: { approvalMode: "auto-review", sandbox: { mode: "workspace-write" } },
          }),
        }),
        logger,
      });

      // Written into `.cursor/cli.json`, these would be keys Cursor ignores,
      // so the authored autonomy settings would silently never take effect.
      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.approvalMode).toBeUndefined();
      expect(parsed.sandbox).toBeUndefined();
      expect(parsed.permissions.allow).toEqual(["Shell(git *)"]);

      const warning = vi.mocked(logger.warn).mock.calls.flat().join("\n");
      expect(warning).toContain("approvalMode");
      expect(warning).toContain("sandbox");
      expect(warning).toContain("--global");
    });

    it("does not warn in project scope for override keys that never take effect anyway", async () => {
      const logger = createMockLogger();
      await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({
            permission: { bash: { "git *": "allow" } },
            // rulesync re-applies its own managed value over these in global
            // scope too, so pointing the user at --global would be a false
            // promise: the override never reaches the file either way.
            cursor: { version: 99, editor: { vimMode: true }, permissions: { allow: ["x"] } },
          }),
        }),
        logger,
      });

      expect(vi.mocked(logger.warn)).not.toHaveBeenCalled();
    });

    it("does not warn in project scope when there is no cursor override at all", async () => {
      const logger = createMockLogger();
      await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({ permission: { bash: { "git *": "allow" } } }),
        }),
        logger,
      });

      expect(vi.mocked(logger.warn)).not.toHaveBeenCalled();
    });

    it("lifts approvalMode out of a project cli.json on import, losing nothing", () => {
      const cursorPermissions = new CursorPermissions({
        relativeDirPath: ".cursor",
        relativeFilePath: "cli.json",
        fileContent: JSON.stringify({
          version: 1,
          approvalMode: "unrestricted",
          permissions: { allow: ["Shell(git *)"] },
        }),
      });

      // Import is scope-blind on purpose: a project file can still carry these
      // (hand-written, or left by an older rulesync), and dropping them here
      // would lose data. The next project generate warns instead.
      const parsed = JSON.parse(cursorPermissions.toRulesyncPermissions().getFileContent());
      expect(parsed.cursor.approvalMode).toBe("unrestricted");
    });

    it("routes cli.json approvalMode/sandbox back into the cursor override on import", () => {
      const cursorPermissions = new CursorPermissions({
        relativeDirPath: ".cursor",
        relativeFilePath: "cli.json",
        fileContent: JSON.stringify({
          approvalMode: "auto-review",
          sandbox: { mode: "workspace-write" },
          permissions: { allow: ["Shell(git *)"] },
        }),
      });

      const json = cursorPermissions.toRulesyncPermissions().getJson();
      expect(json.permission.bash?.["git *"]).toBe("allow");
      expect(json.cursor).toEqual({
        approvalMode: "auto-review",
        sandbox: { mode: "workspace-write" },
      });
    });

    it("skips a malformed non-object sandbox on import", () => {
      const cursorPermissions = new CursorPermissions({
        relativeDirPath: ".cursor",
        relativeFilePath: "cli.json",
        fileContent: JSON.stringify({
          approvalMode: "auto-review",
          sandbox: "not-an-object",
          permissions: { allow: ["Shell(git *)"] },
        }),
      });

      const json = cursorPermissions.toRulesyncPermissions().getJson();
      // approvalMode is still carried; the malformed sandbox is dropped.
      expect(json.cursor).toEqual({ approvalMode: "auto-review" });
    });

    it("does not emit a cursor override when no autonomy settings are present", () => {
      const cursorPermissions = new CursorPermissions({
        relativeDirPath: ".cursor",
        relativeFilePath: "cli.json",
        fileContent: JSON.stringify({ permissions: { allow: ["Shell(git *)"] } }),
      });

      expect(cursorPermissions.toRulesyncPermissions().getJson().cursor).toBeUndefined();
    });
  });

  describe("toRulesyncPermissions", () => {
    it("should convert Cursor allow/deny entries back to rulesync permissions", () => {
      const cursorPermissions = new CursorPermissions({
        relativeDirPath: ".cursor",
        relativeFilePath: "cli.json",
        fileContent: JSON.stringify({
          permissions: {
            allow: ["Shell(git *)", "Read(src/**)", "WebFetch(github.com)"],
            deny: ["Shell(rm -rf *)"],
          },
        }),
      });

      const rulesyncPermissions = cursorPermissions.toRulesyncPermissions();
      const json = rulesyncPermissions.getJson();
      expect(json.permission.bash?.["git *"]).toBe("allow");
      expect(json.permission.bash?.["rm -rf *"]).toBe("deny");
      expect(json.permission.read?.["src/**"]).toBe("allow");
      expect(json.permission.webfetch?.["github.com"]).toBe("allow");
    });

    it("should round-trip Mcp(server:tool) entries to per-tool canonical categories", () => {
      const cursorPermissions = new CursorPermissions({
        relativeDirPath: ".cursor",
        relativeFilePath: "cli.json",
        fileContent: JSON.stringify({
          permissions: {
            allow: ["Mcp(puppeteer:navigate)"],
            deny: ["Mcp(github:create_issue)"],
          },
        }),
      });

      const json = cursorPermissions.toRulesyncPermissions().getJson();
      expect(json.permission.mcp__puppeteer__navigate?.["*"]).toBe("allow");
      expect(json.permission.mcp__github__create_issue?.["*"]).toBe("deny");
    });

    it("should treat type-only entries as wildcard pattern", () => {
      const cursorPermissions = new CursorPermissions({
        relativeDirPath: ".cursor",
        relativeFilePath: "cli.json",
        fileContent: JSON.stringify({
          permissions: {
            allow: ["Shell"],
            deny: ["WebFetch"],
          },
        }),
      });

      const json = cursorPermissions.toRulesyncPermissions().getJson();
      expect(json.permission.bash?.["*"]).toBe("allow");
      expect(json.permission.webfetch?.["*"]).toBe("deny");
    });
  });

  describe("fromFile", () => {
    it("should load existing project cli.json", async () => {
      const cursorDir = join(testDir, ".cursor");
      await ensureDir(cursorDir);
      await writeFileContent(
        join(cursorDir, "cli.json"),
        JSON.stringify({
          version: 1,
          permissions: { allow: ["Shell(git *)"], deny: [] },
        }),
      );

      const cursorPermissions = await CursorPermissions.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(cursorPermissions).toBeInstanceOf(CursorPermissions);
      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.permissions.allow).toEqual(["Shell(git *)"]);
    });

    it("should load existing global cli-config.json", async () => {
      const cursorDir = join(testDir, ".cursor");
      await ensureDir(cursorDir);
      await writeFileContent(
        join(cursorDir, "cli-config.json"),
        JSON.stringify({
          version: 1,
          permissions: { allow: ["Shell(ls)"] },
        }),
      );

      const cursorPermissions = await CursorPermissions.fromFile({
        outputRoot: testDir,
        validate: false,
        global: true,
      });
      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.permissions.allow).toEqual(["Shell(ls)"]);
    });

    it("should return default content when the file does not exist", async () => {
      const cursorPermissions = await CursorPermissions.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(cursorPermissions.getFileContent()).toBe('{"permissions":{}}');
    });
  });

  describe("edit/write category merging", () => {
    it("should merge rulesync 'edit' and 'write' rules into a single Cursor Write entry", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {
            edit: { "src/**": "allow" },
            write: { "docs/**": "allow" },
          },
        }),
      });

      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.permissions.allow).toEqual(
        expect.arrayContaining(["Write(src/**)", "Write(docs/**)"]),
      );
      // Ensure the rulesync `edit` category did not leak into a non-existent
      // Cursor `Edit` type.
      expect(JSON.stringify(parsed.permissions.allow)).not.toContain("Edit(");
    });

    it("should deduplicate when 'edit' and 'write' produce the same Cursor entry", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: {
            edit: { "src/**": "allow" },
            write: { "src/**": "allow" },
          },
        }),
      });

      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      const writeSrcEntries: string[] = (parsed.permissions.allow as string[]).filter(
        (e) => e === "Write(src/**)",
      );
      expect(writeSrcEntries.length).toBe(1);
    });
  });

  describe("malformed input tolerance", () => {
    it("should ignore a non-object root value in the existing config", async () => {
      const logger = createMockLogger();
      const cursorDir = join(testDir, ".cursor");
      await ensureDir(cursorDir);
      // Hand-edited config that erroneously serialized an array at the root.
      await writeFileContent(join(cursorDir, "cli.json"), JSON.stringify(["unexpected"]));

      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission: { bash: { ls: "allow" } } }),
      });

      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.permissions.allow).toContain("Shell(ls)");
    });

    it("should preserve sibling keys and rewrite a non-object permissions field on generate", async () => {
      const logger = createMockLogger();
      const cursorDir = join(testDir, ".cursor");
      await ensureDir(cursorDir);
      // Hand-edited config where `permissions` is a string and another sibling
      // key (`model`) should round-trip untouched.
      await writeFileContent(
        join(cursorDir, "cli.json"),
        JSON.stringify({ permissions: "totally-broken", model: "x" }),
      );

      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({
          permission: { bash: { "git *": "allow" } },
        }),
      });

      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.model).toBe("x");
      expect(parsed.permissions).toEqual({ allow: ["Shell(git *)"] });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("non-object `permissions` field"),
      );
    });

    it("should ignore non-object permissions field on import", () => {
      const cursorPermissions = new CursorPermissions({
        relativeDirPath: ".cursor",
        relativeFilePath: "cli.json",
        fileContent: JSON.stringify({ permissions: "totally-broken" }),
      });
      const json = cursorPermissions.toRulesyncPermissions().getJson();
      expect(json.permission).toEqual({});
    });

    it("should drop non-string entries from allow/deny on import", () => {
      const cursorPermissions = new CursorPermissions({
        relativeDirPath: ".cursor",
        relativeFilePath: "cli.json",
        fileContent: JSON.stringify({
          permissions: {
            allow: ["Shell(git status)", 42, null, "Read(src/**)"],
            deny: ["Shell(rm -rf *)", { weird: true }],
          },
        }),
      });
      const json = cursorPermissions.toRulesyncPermissions().getJson();
      expect(json.permission.bash?.["git status"]).toBe("allow");
      expect(json.permission.read?.["src/**"]).toBe("allow");
      expect(json.permission.bash?.["rm -rf *"]).toBe("deny");
    });

    it("should fall back to plain 'mcp' canonical category when the Mcp pattern is unrecognized", () => {
      // Forward-compat: future Cursor variants with a different shape (e.g.
      // `server:tool(arg)`) should not silently mangle into the per-tool
      // canonical category.
      const cursorPermissions = new CursorPermissions({
        relativeDirPath: ".cursor",
        relativeFilePath: "cli.json",
        fileContent: JSON.stringify({
          permissions: { allow: ["Mcp(unknown-shape-no-colon)"] },
        }),
      });
      const json = cursorPermissions.toRulesyncPermissions().getJson();
      expect(json.permission.mcp).toBeDefined();
    });

    it("should fall back to plain 'mcp' for multi-colon Mcp patterns", () => {
      // Multi-colon shapes like `Mcp(a:b:c)` are not part of the documented
      // `server:tool` form, so they collapse to the plain `mcp` category
      // rather than producing a per-tool canonical category with a colon
      // smuggled into the tool name.
      const cursorPermissions = new CursorPermissions({
        relativeDirPath: ".cursor",
        relativeFilePath: "cli.json",
        fileContent: JSON.stringify({
          permissions: { allow: ["Mcp(a:b:c)"] },
        }),
      });
      const json = cursorPermissions.toRulesyncPermissions().getJson();
      expect(json.permission.mcp).toBeDefined();
      expect(json.permission.mcp__a__b).toBeUndefined();
    });

    it("should warn when generate-side existing config root is non-object", async () => {
      const logger = createMockLogger();
      const cursorDir = join(testDir, ".cursor");
      await ensureDir(cursorDir);
      await writeFileContent(join(cursorDir, "cli.json"), JSON.stringify(["unexpected"]));

      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission: { bash: { ls: "allow" } } }),
      });

      await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("is not a JSON object"));
    });

    it("should warn when generate-side existing allow array contains non-string entries", async () => {
      const logger = createMockLogger();
      const cursorDir = join(testDir, ".cursor");
      await ensureDir(cursorDir);
      await writeFileContent(
        join(cursorDir, "cli.json"),
        JSON.stringify({
          permissions: {
            allow: ["Mcp(custom:tool)", 42],
            deny: [null],
          },
        }),
      );

      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission: { bash: { ls: "allow" } } }),
      });

      await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("contains a non-string entry"),
      );
    });
  });

  describe("tool names that match Object.prototype members", () => {
    it("generates and imports a category named like a prototype member as itself", async () => {
      const cursorPermissions = await CursorPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
          fileContent: JSON.stringify({ permission: { toString: { "*": "allow", x: "deny" } } }),
        }),
        logger: createMockLogger(),
      });

      const parsed = JSON.parse(cursorPermissions.getFileContent());
      expect(parsed.permissions.allow).toEqual(["toString"]);
      expect(parsed.permissions.deny).toEqual(["toString(x)"]);

      const imported = new CursorPermissions({
        relativeDirPath: ".cursor",
        relativeFilePath: "cli.json",
        fileContent: cursorPermissions.getFileContent(),
      });
      // Cursor lowercases a type it does not know on import.
      expect(imported.toRulesyncPermissions().getJson().permission).toEqual({
        tostring: { "*": "allow", x: "deny" },
      });
    });
  });
});
