import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { AmpPermissions } from "./amp-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

const makeRulesyncPermissions = (testDir: string, permission: unknown): RulesyncPermissions =>
  new RulesyncPermissions({
    outputRoot: testDir,
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
    fileContent: JSON.stringify({ permission }),
  });

const makeRulesyncPermissionsJson = (testDir: string, json: unknown): RulesyncPermissions =>
  new RulesyncPermissions({
    outputRoot: testDir,
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
    fileContent: JSON.stringify(json),
  });

/**
 * The rule list embedded in the generated `rulesync-permissions.ts` plugin, or
 * `[]` for the empty plugin.
 */
const pluginRules = (content: string): unknown[] => {
  const match = /const RULES: Rule\[\] = ([\s\S]*?);\n\nconst SHELL_TOOLS/.exec(content);
  return match?.[1] ? JSON.parse(match[1]) : [];
};

const generatePlugin = (
  testDir: string,
  json: unknown,
  options: { global?: boolean; logger?: ReturnType<typeof createMockLogger> } = {},
) => {
  const files = AmpPermissions.getAuxiliaryFiles({
    outputRoot: testDir,
    config: makeRulesyncPermissionsJson(testDir, json).getJson(),
    global: options.global ?? false,
    logger: options.logger ?? createMockLogger(),
  });
  expect(files).toHaveLength(1);
  return files[0]!;
};

describe("AmpPermissions", () => {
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
    it("resolves project and global settings.json paths", () => {
      expect(AmpPermissions.getSettablePaths()).toEqual({
        relativeDirPath: ".amp",
        relativeFilePath: "settings.json",
      });
      expect(AmpPermissions.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: join(".config", "amp"),
        relativeFilePath: "settings.json",
      });
    });
  });

  describe("fromRulesyncPermissions", () => {
    it("keeps whole-tool deny in amp.tools.disable and does not write amp.permissions", async () => {
      const rulesyncPermissions = makeRulesyncPermissions(testDir, {
        edit_file: { "*": "deny" },
        read_file: { "*": "allow" },
        web: { "*": "ask" },
      });

      const instance = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });
      const json = JSON.parse(instance.getFileContent());

      expect(json["amp.tools.disable"]).toEqual(["edit_file"]);
      // Amp removed `amp.permissions`; allow/ask go to the plugin instead.
      expect("amp.permissions" in json).toBe(false);
    });

    it("preserves builtin: prefixes and the * glob verbatim, sorted and deduped", async () => {
      const rulesyncPermissions = makeRulesyncPermissions(testDir, {
        edit_file: { "*": "deny" },
        "builtin:Bash": { "*": "deny" },
        "*": { "*": "deny" },
      });

      const instance = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });
      const json = JSON.parse(instance.getFileContent());

      expect(json["amp.tools.disable"]).toEqual(["*", "builtin:Bash", "edit_file"]);
    });

    it("merges into an existing settings file, preserving other keys", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({ "amp.mcpServers": { srv: { command: "x" } } }),
      );
      const rulesyncPermissions = makeRulesyncPermissions(testDir, {
        edit_file: { "*": "deny" },
      });

      const instance = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });
      const json = JSON.parse(instance.getFileContent());

      expect(json["amp.mcpServers"]).toEqual({ srv: { command: "x" } });
      expect(json["amp.tools.disable"]).toEqual(["edit_file"]);
    });

    it("prefers an existing settings.jsonc file", async () => {
      await writeFileContent(join(testDir, ".amp", "settings.jsonc"), "{}");
      const rulesyncPermissions = makeRulesyncPermissions(testDir, {
        edit_file: { "*": "deny" },
      });

      const instance = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      expect(instance.getRelativeFilePath()).toBe("settings.jsonc");
    });

    it("retracts a stale amp.permissions key and warns", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [{ tool: "bash", action: "allow", matches: { cmd: "old *" } }],
          "amp.mcpServers": { srv: { command: "x" } },
        }),
      );
      const rulesyncPermissions = makeRulesyncPermissions(testDir, {
        edit_file: { "*": "deny" },
      });
      const logger = createMockLogger();

      const instance = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });
      const json = JSON.parse(instance.getFileContent());

      expect(json["amp.tools.disable"]).toEqual(["edit_file"]);
      expect("amp.permissions" in json).toBe(false);
      expect(json["amp.mcpServers"]).toEqual({ srv: { command: "x" } });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0]?.[0]).toContain("rulesync-permissions.ts");
    });

    it("does not warn when the settings file has no amp.permissions key", async () => {
      const logger = createMockLogger();
      await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions(testDir, { bash: { "git *": "allow" } }),
        logger,
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe("getAuxiliaryFiles (rulesync-permissions.ts plugin)", () => {
    it("writes the plugin to .amp/plugins in project mode and ~/.config/amp/plugins in global mode", () => {
      const project = generatePlugin(testDir, { permission: { bash: { "git *": "allow" } } });
      expect(project.getRelativeDirPath()).toBe(join(".amp", "plugins"));
      expect(project.getRelativeFilePath()).toBe("rulesync-permissions.ts");

      const global = generatePlugin(
        testDir,
        { permission: { bash: { "git *": "allow" } } },
        { global: true },
      );
      expect(global.getRelativeDirPath()).toBe(join(".config", "amp", "plugins"));
    });

    it("writes an empty plugin when there are no rules", () => {
      const file = generatePlugin(testDir, { permission: {} });
      expect(file.getFileContent()).toBe(
        "// Generated by rulesync. Do not edit manually.\nexport default function () {}\n",
      );
    });

    it("registers a tool.call handler that allows, asks and rejects", () => {
      const content = generatePlugin(testDir, {
        permission: { bash: { "git *": "allow", "rm *": "deny", "sudo *": "ask" } },
      }).getFileContent();

      expect(content).toContain(
        'import type { PluginAPI, ShellCommand, ToolCall } from "@ampcode/plugin";',
      );
      expect(content).toContain('amp.on("tool.call", async (event, ctx) => {');
      expect(content).toContain("amp.helpers.shellCommandFromToolCall(event)");
      expect(content).toContain("ctx.ui.confirm({");
      expect(content).toContain("requireHuman: true");
      expect(content).toContain('action: "reject-and-continue"');
    });

    it("emits whole-tool deny, allow and ask rules in fail-closed order", () => {
      const content = generatePlugin(testDir, {
        permission: {
          edit_file: { "*": "deny" },
          read_file: { "*": "allow" },
          web: { "*": "ask" },
        },
      }).getFileContent();

      expect(pluginRules(content)).toEqual([
        { tool: "edit_file", action: "reject" },
        { tool: "web", action: "ask" },
        { tool: "read_file", action: "allow" },
      ]);
    });

    it("orders rules specific-before-catch-all and reject<ask<allow", () => {
      const content = generatePlugin(testDir, {
        permission: {
          bash: { "*": "allow", "rm *": "deny", "sudo *": "ask", "git *": "allow" },
        },
      }).getFileContent();

      expect(pluginRules(content)).toEqual([
        { tool: "bash", action: "reject", matches: { cmd: ["rm *"] } },
        { tool: "bash", action: "ask", matches: { cmd: ["sudo *"] } },
        { tool: "bash", action: "allow", matches: { cmd: ["git *"] } },
        { tool: "bash", action: "allow" },
      ]);
    });

    it("emits every reject before any allow so a glob-tool allow cannot shadow a specific reject", () => {
      const content = generatePlugin(testDir, {
        permission: { "mcp__*": { "*": "allow" }, mcp__github: { "deploy *": "deny" } },
      }).getFileContent();

      expect(pluginRules(content)).toEqual([
        { tool: "mcp__github", action: "reject", matches: { cmd: ["deploy *"] } },
        { tool: "mcp__*", action: "allow" },
      ]);
    });

    it("merges authored override rules fail-closed and skips delegate/context entries with a warning", () => {
      const logger = createMockLogger();
      const content = generatePlugin(
        testDir,
        {
          permission: { bash: { "*": "allow" } },
          amp: {
            permissions: [
              { tool: "Read", action: "reject", matches: { path: ["*.env", "/secrets/"] } },
              { tool: "Read", action: "reject", message: "blocked", matches: { path: "/etc/*" } },
              { tool: "Bash", action: "delegate", to: "approve.sh" },
              { tool: "Grep", action: "allow", context: "subagent" },
            ],
          },
        },
        { logger },
      ).getFileContent();

      expect(pluginRules(content)).toEqual([
        { tool: "Read", action: "reject", matches: { path: ["*.env", "/secrets/"] } },
        { tool: "Read", action: "reject", matches: { path: ["/etc/*"] }, message: "blocked" },
        { tool: "bash", action: "allow" },
      ]);
      const warnings = logger.warn.mock.calls.map((call) => String(call[0]));
      expect(warnings).toHaveLength(2);
      expect(warnings.some((warning) => warning.includes('"delegate"'))).toBe(true);
      expect(warnings.some((warning) => warning.includes('"context"'))).toBe(true);
    });

    it("skips a rule whose regular expression does not compile", () => {
      const logger = createMockLogger();
      const content = generatePlugin(
        testDir,
        {
          permission: {},
          amp: { permissions: [{ tool: "Read", action: "reject", matches: { path: "/[/" } }] },
        },
        { logger },
      ).getFileContent();

      expect(pluginRules(content)).toEqual([]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });
  });

  describe("fromFile", () => {
    it("initializes amp.tools.disable when absent", async () => {
      await writeFileContent(join(testDir, ".amp", "settings.json"), JSON.stringify({ other: 1 }));

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const json = JSON.parse(instance.getFileContent());

      expect(json["amp.tools.disable"]).toEqual([]);
      expect(json.other).toBe(1);
    });

    it("strips a root `__proto__` and keeps the rest of the settings", async () => {
      // Sanitizing runs before the plain-object check, so this no longer fails
      // with "Amp settings must be a JSON object" the way it did when the raw
      // prototype swap reached that check. Dropping the one poisoned key is the
      // point: the user's unrelated settings survive.
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        '{"__proto__":{"amp.tools.disable":["bash"]},"amp.tools.disable":["web"]}',
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const settings = JSON.parse(instance.getFileContent());

      expect(settings["amp.tools.disable"]).toEqual(["web"]);
      expect(Object.hasOwn(settings, "__proto__")).toBe(false);
    });

    it("reports the offset when the settings file is malformed", async () => {
      await writeFileContent(join(testDir, ".amp", "settings.json"), "{ not json");

      await expect(AmpPermissions.fromFile({ outputRoot: testDir })).rejects.toThrow(
        /Failed to parse Amp settings: SyntaxError: Failed to parse JSONC content: .* at offset \d+/,
      );
      await expect(AmpPermissions.fromFile({ outputRoot: testDir })).rejects.toMatchObject({
        cause: expect.any(SyntaxError),
      });
    });
  });

  describe("toRulesyncPermissions", () => {
    it("maps each disabled tool name to a category with { '*': 'deny' }", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({ "amp.tools.disable": ["edit_file", "builtin:Bash", "*"] }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const rulesync = instance.toRulesyncPermissions();
      const config = JSON.parse(rulesync.getFileContent());

      expect(config.permission.edit_file).toEqual({ "*": "deny" });
      expect(config.permission["builtin:Bash"]).toEqual({ "*": "deny" });
      expect(config.permission["*"]).toEqual({ "*": "deny" });
    });

    it("imports amp.permissions entries back into canonical actions", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            { tool: "read_file", action: "allow" },
            { tool: "web", action: "ask" },
            { tool: "bash", action: "reject", matches: { cmd: "rm *" } },
            { tool: "bash", action: "allow", matches: { cmd: "git *" } },
          ],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions().getFileContent());

      expect(config.permission.read_file).toEqual({ "*": "allow" });
      expect(config.permission.web).toEqual({ "*": "ask" });
      expect(config.permission.bash).toEqual({ "rm *": "deny", "git *": "allow" });
    });

    it("strips prototype-pollution keys recursively while retaining valid permissions", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        '{"constructor":{"polluted":true},"amp.permissions":[{"tool":"bash","action":"allow","metadata":{"prototype":{"polluted":true},"safe":"value"}}]}',
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const settings = JSON.parse(instance.getFileContent());
      const config = JSON.parse(instance.toRulesyncPermissions().getFileContent());

      expect(Object.hasOwn(settings, "constructor")).toBe(false);
      expect(settings["amp.permissions"][0].metadata).toEqual({ safe: "value" });
      expect(config.permission.bash).toEqual({ "*": "allow" });
    });

    it("ignores a permission entry reachable only through `__proto__`", async () => {
      // The PoC from #2855, and the case a naive filter cannot defend against:
      // `constructor` and `prototype` arrive as own keys and are easy to skip,
      // while `__proto__` never becomes one -- the engine swaps the object's
      // prototype instead, so the entry is readable without appearing in
      // `Object.keys`.
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        '{"amp.permissions":[{"__proto__":{"tool":"bash","action":"allow"},"matches":{}}]}',
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions().getFileContent());

      expect(config.permission.bash).toBeUndefined();
      expect(Object.prototype).not.toHaveProperty("tool");
    });

    it("routes delegate entries into the amp override on import (no canonical equivalent)", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            { tool: "bash", action: "delegate", matches: { cmd: "deploy *" }, to: "approve.sh" },
            { tool: "bash", action: "allow", matches: { cmd: "git *" } },
          ],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions().getFileContent());

      // Canonical entry drives the shared permission block.
      expect(config.permission.bash).toEqual({ "git *": "allow" });
      // The delegate entry is preserved verbatim in the amp override, not dropped.
      expect(config.amp.permissions).toEqual([
        { tool: "bash", action: "delegate", matches: { cmd: "deploy *" }, to: "approve.sh" },
      ]);
    });

    it("merges both sources and lets deny/reject win on conflict (fail-closed)", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.tools.disable": ["bash"],
          // amp.permissions has a catch-all allow for the same tool+pattern.
          "amp.permissions": [{ tool: "bash", action: "allow" }],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions().getFileContent());

      // disable → bash:{"*":"deny"}; the allow on the same key loses to deny.
      expect(config.permission.bash).toEqual({ "*": "deny" });
    });
  });

  describe("amp override (non-cmd matchers / guardedFiles / dangerouslyAllowAll / mcpPermissions)", () => {
    it("writes amp.mcpPermissions in global mode and no longer writes the deprecated keys", async () => {
      await writeFileContent(
        join(testDir, ".config", "amp", "settings.json"),
        JSON.stringify({
          "amp.guardedFiles.allowlist": ["old/**"],
          "amp.dangerouslyAllowAll": true,
        }),
      );
      const rulesyncPermissions = makeRulesyncPermissionsJson(testDir, {
        permission: { bash: { "git *": "allow" } },
        amp: {
          dangerouslyAllowAll: false,
          guardedFiles: { allowlist: ["docs/**", "README.md"] },
          mcpPermissions: [{ matches: { command: "playwright" }, action: "allow" }],
        },
      });
      const logger = createMockLogger();

      const instance = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        global: true,
        logger,
      });
      const json = JSON.parse(instance.getFileContent());

      expect(json["amp.mcpPermissions"]).toEqual([
        { matches: { command: "playwright" }, action: "allow" },
      ]);
      // The allowlist rulesync used to write is retracted; a user-level
      // `amp.dangerouslyAllowAll` is left as it is.
      expect("amp.guardedFiles.allowlist" in json).toBe(false);
      expect(json["amp.dangerouslyAllowAll"]).toBe(true);
      expect("amp.permissions" in json).toBe(false);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const message = logger.warn.mock.calls[0]?.[0];
      expect(message).toContain('"amp.guardedFiles" or "amp.dangerouslyAllowAll"');
    });

    it("does not write amp.mcpPermissions in project mode and warns", async () => {
      // Amp ignores the key in workspace settings
      // (https://ampcode.com/docs/cli/settings), so a project-level value
      // would silently have no effect. A hand-written value is left untouched.
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.mcpPermissions": [{ matches: { url: "https://x" }, action: "reject" }],
        }),
      );
      const rulesyncPermissions = makeRulesyncPermissionsJson(testDir, {
        permission: { bash: { "git *": "allow" } },
        amp: {
          mcpPermissions: [{ matches: { command: "playwright" }, action: "allow" }],
        },
      });
      const logger = createMockLogger();

      const instance = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });
      const json = JSON.parse(instance.getFileContent());

      expect(json["amp.mcpPermissions"]).toEqual([
        { matches: { url: "https://x" }, action: "reject" },
      ]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const message = logger.warn.mock.calls[0]?.[0];
      expect(message).toContain('"amp.mcpPermissions"');
      expect(message).toContain("--global");
    });

    it("does not warn in project mode when no sibling key is authored", async () => {
      const rulesyncPermissions = makeRulesyncPermissionsJson(testDir, {
        permission: { bash: { "git *": "allow" } },
        amp: { permissions: [{ tool: "Read", action: "reject", matches: { path: "*.env" } }] },
      });
      const logger = createMockLogger();

      await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("round-trips the override through import", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            { tool: "bash", action: "allow", matches: { cmd: "git *" } },
            { tool: "Read", action: "reject", message: "blocked", context: "subagent" },
          ],
          "amp.guardedFiles.allowlist": ["docs/**"],
          "amp.dangerouslyAllowAll": true,
          "amp.mcpPermissions": [{ matches: { url: "https://x" }, action: "reject" }],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions().getFileContent());

      // The cmd entry is canonical; the message/context entry goes to the override.
      expect(config.permission.bash).toEqual({ "git *": "allow" });
      expect(config.amp).toEqual({
        permissions: [{ tool: "Read", action: "reject", message: "blocked", context: "subagent" }],
        mcpPermissions: [{ matches: { url: "https://x" }, action: "reject" }],
        guardedFiles: { allowlist: ["docs/**"] },
        dangerouslyAllowAll: true,
      });
    });

    it("omits the amp override when no non-canonical settings exist", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [{ tool: "bash", action: "allow", matches: { cmd: "git *" } }],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions().getFileContent());
      expect(config.amp).toBeUndefined();
    });
  });

  describe("round-trip", () => {
    it("round-trips whole-tool deny through amp.tools.disable", async () => {
      const original = {
        bash: { "*": "deny", "git *": "allow" },
        read_file: { "*": "allow" },
      };
      const rulesyncPermissions = makeRulesyncPermissions(testDir, original);

      const exported = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });
      await writeFileContent(join(testDir, ".amp", "settings.json"), exported.getFileContent());
      const reimported = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(reimported.toRulesyncPermissions().getFileContent());

      // The generated plugin cannot be imported, so only the settings-file
      // surface comes back.
      expect(config.permission).toEqual({ bash: { "*": "deny" } });
    });
  });

  describe("isDeletable", () => {
    it("is never deletable because the settings file is shared", () => {
      const instance = new AmpPermissions({
        outputRoot: testDir,
        relativeDirPath: ".amp",
        relativeFilePath: "settings.json",
        fileContent: "{}",
      });
      expect(instance.isDeletable()).toBe(false);
    });
  });

  describe("validate", () => {
    it("rejects a non-array amp.tools.disable", () => {
      const instance = new AmpPermissions({
        outputRoot: testDir,
        relativeDirPath: ".amp",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({ "amp.tools.disable": "nope" }),
      });
      expect(instance.validate().success).toBe(false);
    });

    it("accepts a valid array", () => {
      const instance = new AmpPermissions({
        outputRoot: testDir,
        relativeDirPath: ".amp",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({ "amp.tools.disable": ["edit_file"] }),
      });
      expect(instance.validate().success).toBe(true);
    });

    it("rejects a non-array amp.permissions", () => {
      const instance = new AmpPermissions({
        outputRoot: testDir,
        relativeDirPath: ".amp",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({ "amp.permissions": "nope" }),
      });
      expect(instance.validate().success).toBe(false);
    });

    it("accepts a valid amp.permissions array", () => {
      const instance = new AmpPermissions({
        outputRoot: testDir,
        relativeDirPath: ".amp",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          "amp.permissions": [{ tool: "bash", action: "allow" }],
        }),
      });
      expect(instance.validate().success).toBe(true);
    });
  });

  describe("names that match Object.prototype members on import", () => {
    it("imports a tool and a pattern named like a prototype member into their own buckets", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            { tool: "toString", action: "allow" },
            { tool: "bash", action: "allow", matches: { cmd: "toString" } },
          ],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      expect(instance.toRulesyncPermissions().getJson().permission).toEqual({
        toString: { "*": "allow" },
        bash: { toString: "allow" },
      });
      expect(Object.hasOwn(Object.prototype.toString, "*")).toBe(false);
      expect(Object.hasOwn(Object.prototype.toString, "toString")).toBe(false);
    });
  });
});
