import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import {
  convertRulesyncToZcodeLists,
  convertZcodeListsToRulesync,
  ZcodePermissions,
} from "./zcode-permissions.js";

function rulesyncPermissions(config: Record<string, unknown>): RulesyncPermissions {
  return new RulesyncPermissions({
    relativeDirPath: ".rulesync",
    relativeFilePath: "permissions.json",
    fileContent: JSON.stringify(config),
  });
}

describe("ZcodePermissions", () => {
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

  const generate = async ({
    config,
    global = false,
    logger,
  }: {
    config: Record<string, unknown>;
    global?: boolean;
    logger?: ReturnType<typeof createMockLogger>;
  }): Promise<Record<string, unknown>> => {
    const permissions = await ZcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissions(config),
      global,
      ...(logger !== undefined && { logger }),
    });
    return JSON.parse(permissions.getFileContent());
  };

  const warnings = (logger: ReturnType<typeof createMockLogger>): string =>
    logger.warn.mock.calls.map((call) => String(call[0])).join("\n");

  describe("getSettablePaths", () => {
    it("points at the workspace and user config files", () => {
      expect(ZcodePermissions.getSettablePaths()).toEqual({
        relativeDirPath: ".zcode",
        relativeFilePath: "config.json",
      });
      expect(ZcodePermissions.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: join(".zcode", "cli"),
        relativeFilePath: "config.json",
      });
    });
  });

  describe("fromRulesyncPermissions", () => {
    it("writes catch-all allow and deny rules as tool-name lists", async () => {
      const json = await generate({
        config: {
          permission: {
            read: { "*": "allow" },
            edit: { "*": "deny" },
            webfetch: { "*": "ask" },
            mcp__github__create_issue: { "*": "deny" },
          },
        },
      });
      expect(json).toEqual({
        permission: {
          allowedTools: ["Read"],
          disallowedTools: ["Edit", "ApplyPatch", "mcp__github__create_issue"],
        },
      });
    });

    it("writes the user config file in global mode", async () => {
      const permissions = await ZcodePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ permission: { bash: { "*": "deny" } } }),
        global: true,
      });
      expect(permissions.getRelativeDirPath()).toBe(join(".zcode", "cli"));
      expect(JSON.parse(permissions.getFileContent())).toEqual({
        permission: { disallowedTools: ["Bash", "js"] },
      });
    });

    it("keeps other config keys and the non-list permission keys", async () => {
      await writeFileContent(
        join(testDir, ".zcode", "config.json"),
        JSON.stringify({
          mcp: { servers: { a: { type: "stdio", command: "x" } } },
          permission: { mode: "edit", allowedTools: ["Grep"], disallowedTools: ["Bash"] },
        }),
      );
      const json = await generate({ config: { permission: { read: { "*": "allow" } } } });
      expect(json).toEqual({
        mcp: { servers: { a: { type: "stdio", command: "x" } } },
        permission: { mode: "edit", allowedTools: ["Read"] },
      });
    });

    it("removes the permission block when nothing is left in it", async () => {
      await writeFileContent(
        join(testDir, ".zcode", "config.json"),
        JSON.stringify({ theme: "dark", permission: { allowedTools: ["Read"] } }),
      );
      const json = await generate({ config: { permission: {} } });
      expect(json).toEqual({ theme: "dark" });
    });

    it("skips pattern rules and withholds an allow narrowed by a deny", async () => {
      const logger = createMockLogger();
      const json = await generate({
        config: {
          permission: {
            bash: { "*": "allow", "rm *": "deny" },
            read: { "*": "allow", "src/**": "allow" },
          },
        },
        logger,
      });
      expect(json).toEqual({ permission: { allowedTools: ["Read"] } });
      expect(warnings(logger)).toContain("cannot narrow an allowed tool");
      expect(warnings(logger)).toContain("match whole tool names");
    });

    it("lets an all-tools restriction withhold the allows it covers", async () => {
      const logger = createMockLogger();
      const json = await generate({
        config: { permission: { "*": { "*": "ask" }, read: { "*": "allow" } } },
        logger,
      });
      expect(json).toEqual({ permission: { allowedTools: [] } });
      expect(warnings(logger)).toContain("no allow-all or deny-all tool list");
    });

    it("writes the scalar keys of the zcode override block", async () => {
      const json = await generate({
        config: {
          permission: {},
          zcode: { mode: "edit", autoApproveHighRisk: false, allowMediumRiskInAuto: true },
        },
      });
      expect(json).toEqual({
        permission: { mode: "edit", autoApproveHighRisk: false, allowMediumRiskInAuto: true },
      });
    });

    it("drops an unsupported mode and warns about auto-approving settings", async () => {
      const logger = createMockLogger();
      const dropped = await generate({
        config: { permission: {}, zcode: { mode: "auto" } },
        logger,
      });
      expect(dropped).toEqual({});
      expect(warnings(logger)).toContain('dropping mode "auto"');

      const yoloLogger = createMockLogger();
      const yolo = await generate({
        config: {
          permission: { bash: { "*": "deny" } },
          zcode: { mode: "yolo", autoApproveHighRisk: true },
        },
        logger: yoloLogger,
      });
      expect(yolo).toEqual({
        permission: {
          mode: "yolo",
          autoApproveHighRisk: true,
          allowedTools: [],
          disallowedTools: ["Bash", "js"],
        },
      });
      expect(warnings(yoloLogger)).toContain("skips permission.disallowedTools");
      expect(warnings(yoloLogger)).toContain("Bash, js will not be blocked");
      expect(warnings(yoloLogger)).toContain("autoApproveHighRisk");
    });
    it("warns about an auto-approving mode kept from the existing file", async () => {
      await writeFileContent(
        join(testDir, ".zcode", "config.json"),
        JSON.stringify({ permission: { mode: "yolo" } }),
      );
      const logger = createMockLogger();
      const json = await generate({ config: { permission: { bash: { "*": "deny" } } }, logger });
      expect(json).toEqual({
        permission: { mode: "yolo", allowedTools: [], disallowedTools: ["Bash", "js"] },
      });
      expect(warnings(logger)).toContain('mode "yolo" kept in');
      expect(warnings(logger)).toContain("Bash, js will not be blocked");
    });

    it("writes an empty project allowedTools when a rule restricts anything", async () => {
      expect(await generate({ config: { permission: { bash: { "*": "ask" } } } })).toEqual({
        permission: { allowedTools: [] },
      });
      expect(
        await generate({ config: { permission: { bash: { "*": "ask" } } }, global: true }),
      ).toEqual({});
    });

    it("refuses to overwrite an unparseable config file", async () => {
      await writeFileContent(join(testDir, ".zcode", "config.json"), "[1, 2]");
      await expect(
        generate({ config: { permission: { bash: { "*": "deny" } } } }),
      ).rejects.toThrow();
    });
  });

  describe("toRulesyncPermissions", () => {
    it("warns about a mode it does not import", async () => {
      await writeFileContent(
        join(testDir, ".zcode", "config.json"),
        JSON.stringify({ permission: { mode: "auto" } }),
      );
      const logger = createMockLogger();
      const permissions = await ZcodePermissions.fromFile({ outputRoot: testDir });
      expect(permissions.toRulesyncPermissions({ logger }).getJson()).toEqual({ permission: {} });
      expect(warnings(logger)).toContain('permission.mode "auto"');
    });

    it("imports the lists and the scalar keys", async () => {
      await writeFileContent(
        join(testDir, ".zcode", "config.json"),
        JSON.stringify({
          permission: {
            mode: "guarded",
            autoApproveHighRisk: false,
            allowedTools: ["Read", "TodoWrite"],
            disallowedTools: ["Bash", "WebFetch"],
          },
        }),
      );
      const permissions = await ZcodePermissions.fromFile({ outputRoot: testDir });
      expect(permissions.toRulesyncPermissions().getJson()).toEqual({
        permission: {
          bash: { "*": "deny" },
          webfetch: { "*": "deny" },
          read: { "*": "allow" },
          TodoWrite: { "*": "allow" },
        },
        zcode: { mode: "guarded", autoApproveHighRisk: false },
      });
    });
  });

  describe("list conversion", () => {
    it("keeps a tool in both lists only as a deny", () => {
      const logger = createMockLogger();
      expect(
        convertRulesyncToZcodeLists({
          config: { permission: { edit: { "*": "deny" }, ApplyPatch: { "*": "allow" } } },
          logger,
        }),
      ).toEqual({ allowed: [], disallowed: ["Edit", "ApplyPatch"] });
      expect(warnings(logger)).toContain("ApplyPatch resolved to both allow and deny");
    });

    it("allows ApplyPatch only when both edit and write are allowed", () => {
      const logger = createMockLogger();
      expect(
        convertRulesyncToZcodeLists({
          config: { permission: { edit: { "*": "allow" }, write: { "*": "ask" } } },
          logger,
        }),
      ).toEqual({ allowed: ["Edit"], disallowed: [] });
      expect(warnings(logger)).toContain("ApplyPatch tool both edits and creates files");
      expect(warnings(logger)).toContain('no ask list, so the "ask" rule(s) for "write"');
      expect(
        convertRulesyncToZcodeLists({
          config: { permission: { edit: { "*": "allow" }, write: { "*": "allow" } } },
        }),
      ).toEqual({ allowed: ["Edit", "ApplyPatch", "Write"], disallowed: [] });
      expect(
        convertRulesyncToZcodeLists({
          config: { permission: { edit: { "*": "allow" }, write: { "*": "deny" } } },
        }),
      ).toEqual({ allowed: ["Edit"], disallowed: ["Write", "ApplyPatch"] });
    });

    it("denies Task with agent and js with bash, but allows neither extra", () => {
      expect(
        convertRulesyncToZcodeLists({
          config: { permission: { agent: { "*": "deny" }, bash: { "*": "deny" } } },
        }),
      ).toEqual({ allowed: [], disallowed: ["Agent", "Task", "Bash", "js"] });
      expect(
        convertRulesyncToZcodeLists({
          config: { permission: { agent: { "*": "allow" }, bash: { "*": "allow" } } },
        }),
      ).toEqual({ allowed: ["Agent", "Task", "Bash"], disallowed: [] });
      expect(convertZcodeListsToRulesync({ allowed: [], disallowed: ["Task"] })).toEqual({
        permission: { agent: { "*": "deny" } },
      });
    });

    it("imports ApplyPatch verbatim and MCP tool names as categories", () => {
      expect(
        convertZcodeListsToRulesync({
          allowed: ["Edit", "ApplyPatch", "mcp__github__get_issue"],
          disallowed: ["Write"],
        }),
      ).toEqual({
        permission: {
          write: { "*": "deny" },
          edit: { "*": "allow" },
          ApplyPatch: { "*": "allow" },
          mcp__github__get_issue: { "*": "allow" },
        },
      });
    });
  });
});
