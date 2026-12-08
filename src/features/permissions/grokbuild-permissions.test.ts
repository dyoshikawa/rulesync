import { join } from "node:path";

import * as smolToml from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { GrokbuildPermissions } from "./grokbuild-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

const makeRulesyncPermissions = (permission: Record<string, Record<string, string>>) =>
  new RulesyncPermissions({
    relativeDirPath: ".rulesync",
    relativeFilePath: "permissions.json",
    fileContent: JSON.stringify({ permission }),
  });

const readMode = (content: string): unknown => {
  const parsed = smolToml.parse(content);
  const ui = parsed.ui as Record<string, unknown> | undefined;
  return ui?.permission_mode;
};

const readPermission = (content: string): Record<string, unknown> => {
  const parsed = smolToml.parse(content);
  return (parsed.permission as Record<string, unknown> | undefined) ?? {};
};

describe("GrokbuildPermissions", () => {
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
    it("writes to .grok/config.toml", () => {
      expect(GrokbuildPermissions.getSettablePaths()).toEqual({
        relativeDirPath: ".grok",
        relativeFilePath: "config.toml",
      });
    });
  });

  describe("fromRulesyncPermissions (generate)", () => {
    const seedMode = async (mode: string) => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[ui]", `permission_mode = "${mode}"`].join("\n"),
      );
    };

    it("collapses any deny/ask rule to permission_mode = ask", async () => {
      await seedMode("always-approve");
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          bash: { "*": "allow", "rm *": "deny" },
        }),
        global: true,
      });

      expect(readMode(permissions.getFileContent())).toBe("ask");
    });

    it("maps the all-tools catch-all allow to permission_mode = always-approve", async () => {
      await seedMode("ask");
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ "*": { "*": "allow" } }),
        global: true,
      });

      expect(readMode(permissions.getFileContent())).toBe("always-approve");
    });

    it("never upgrades an existing ask to always-approve from narrow allows", async () => {
      // `always-approve` lets every tool run without a prompt, so only a true
      // all-tools catch-all allow may derive it.
      const narrowAllows: Array<Record<string, Record<string, string>>> = [
        { bash: { "git *": "allow" } },
        { bash: { "*": "allow" }, edit: { "*": "allow" } },
        { "*": { "src/**": "allow" } },
      ];
      for (const permission of narrowAllows) {
        await seedMode("ask");
        const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: makeRulesyncPermissions(permission),
          global: true,
        });

        expect(readMode(permissions.getFileContent())).toBe("ask");
      }
    });

    it("downgrades always-approve to ask when the config only has narrow allows", async () => {
      await seedMode("always-approve");
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ bash: { "git *": "allow" } }),
        global: true,
      });

      expect(readMode(permissions.getFileContent())).toBe("ask");
    });

    it("maps an empty config to permission_mode = ask", async () => {
      await seedMode("always-approve");
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({}),
        global: true,
      });

      expect(readMode(permissions.getFileContent())).toBe("ask");
    });

    it("does not add permission_mode when the config does not set it", async () => {
      // Since Grok 1.0.80 a TUI session with no `[ui] permission_mode` starts
      // in `auto`. Adding `ask` would silently move the user off that default.
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          bash: { "*": "allow", "rm *": "deny" },
        }),
        global: true,
      });

      const content = permissions.getFileContent();
      expect(readMode(content)).toBeUndefined();
      expect(smolToml.parse(content).ui).toBeUndefined();
      expect(readPermission(content).deny).toEqual(["Bash(rm *)"]);
    });

    it("preserves other config.toml keys (non-destructive merge)", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        [
          "[mcp_servers.example]",
          'command = "echo"',
          "",
          "[ui]",
          'theme = "dark"',
          'permission_mode = "ask"',
        ].join("\n"),
      );

      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ "*": { "*": "allow" } }),
        global: true,
      });

      const parsed = smolToml.parse(permissions.getFileContent());
      expect((parsed.ui as Record<string, unknown>).theme).toBe("dark");
      expect((parsed.ui as Record<string, unknown>).permission_mode).toBe("always-approve");
      expect(parsed.mcp_servers).toBeDefined();
    });

    it("leaves an existing permission_mode = default alone", async () => {
      await seedMode("default");
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ bash: { "rm *": "deny" } }),
        global: true,
      });

      expect(readMode(permissions.getFileContent())).toBe("default");
    });

    it("leaves an existing permission_mode = auto alone", async () => {
      // `auto` is Grok's classifier-based third mode. Nothing in the canonical
      // permissions model derives it, so overwriting it with the derived value
      // would silently downgrade the user to `ask` on every generate --global.
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[ui]", 'permission_mode = "auto"', 'theme = "dark"'].join("\n"),
      );

      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ bash: { "*": "allow" } }),
        global: true,
      });

      const parsed = smolToml.parse(permissions.getFileContent());
      expect((parsed.ui as Record<string, unknown>).permission_mode).toBe("auto");
      expect((parsed.ui as Record<string, unknown>).theme).toBe("dark");
      // The fine-grained arrays are still written — only the coarse toggle is
      // left as it is.
      expect(readPermission(permissions.getFileContent()).allow).toEqual(["Bash"]);
    });

    it("emits fine-grained [permission] allow/deny/ask arrays as Claude-style entries", async () => {
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          bash: { "*": "allow", "git *": "allow", "rm *": "deny" },
          read: { "src/**": "ask" },
          webfetch: { "*": "deny" },
        }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.allow).toEqual(["Bash", "Bash(git *)"]);
      expect(permission.deny).toEqual(["Bash(rm *)", "WebFetch"]);
      expect(permission.ask).toEqual(["Read(src/**)"]);
    });

    it("collapses write onto Edit and maps mcp categories to MCPTool(...)", async () => {
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          write: { "*": "allow" },
          mcp__github__list_issues: { "*": "allow" },
        }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.allow).toEqual(["Edit", "MCPTool(github__list_issues)"]);
    });

    it("maps the all-tools * category onto Grok's bare * rule", async () => {
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          "*": { "*": "deny" },
          read: { "src/**": "allow" },
        }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.deny).toEqual(["*"]);
      expect(permission.allow).toEqual(["Read(src/**)"]);
    });

    it("skips a narrower all-tools * pattern with a warning", async () => {
      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ "*": { "src/**": "ask" } }),
        logger,
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.allow).toEqual([]);
      expect(permission.deny).toEqual([]);
      expect(permission.ask).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("skipping the all-tools '*' rule 'src/**'"),
      );
    });

    it("treats an existing bare * entry as a managed all-tools rule", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[permission]", 'deny = ["*"]', ""].join("\n"),
      );

      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ bash: { "git *": "allow" } }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.deny).toEqual([]);
      expect(permission.allow).toEqual(["Bash(git *)"]);
    });

    it("warns when generate removes an existing bare * deny entry", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[permission]", 'deny = ["*"]', 'ask = ["*"]', ""].join("\n"),
      );
      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");

      await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ read: { "src/**": "allow" } }),
        logger,
        global: true,
      });

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("removing the existing bare '*' entry from the 'deny' array"),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("removing the existing bare '*' entry from the 'ask' array"),
      );
    });

    it("does not warn when an equally strict bare * entry is written back", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[permission]", 'ask = ["*"]', ""].join("\n"),
      );
      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");

      await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ "*": { "*": "deny" } }),
        logger,
        global: true,
      });

      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("removing the existing"));
    });

    it("warns that specific allows are shadowed by a bare * ask", async () => {
      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");

      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          "*": { "*": "ask" },
          read: { "src/**": "allow" },
          edit: { "dist/**": "deny" },
        }),
        logger,
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.ask).toEqual(["*"]);
      expect(permission.allow).toEqual(["Read(src/**)"]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(/bare '\*' 'ask' rule.*never take effect: Read\(src\/\*\*\)\.$/),
      );
    });

    it("lists specific asks as shadowed under a bare * deny", async () => {
      const logger = createMockLogger();
      const warnSpy = vi.spyOn(logger, "warn");

      await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          "*": { "*": "deny" },
          read: { "src/**": "allow" },
          webfetch: { "domain:example.com": "ask" },
        }),
        logger,
        global: true,
      });

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("never take effect: Read(src/**), WebFetch(domain:example.com)."),
      );
    });

    it("skips categories Grok cannot express", async () => {
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          notebookedit: { "*": "deny" },
        }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.allow).toEqual([]);
      expect(permission.deny).toEqual([]);
      expect(permission.ask).toEqual([]);
    });

    it("maps the glob category onto Grok's Glob alias of the Grep filter", async () => {
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          glob: { "*": "allow", "secrets/**": "deny" },
          grep: { "src/**": "allow" },
        }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.allow).toEqual(["Glob", "Grep(src/**)"]);
      expect(permission.deny).toEqual(["Glob(secrets/**)"]);
    });

    it("rewrites Claude-style // absolute path patterns to Grok's single leading /", async () => {
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          read: { "//etc/shadow": "deny", "~/.ssh/**": "deny", "src/**": "allow" },
          edit: { "//etc/**": "deny" },
          write: { "///var/log/**": "ask" },
          grep: { "//srv/data/**": "ask" },
          glob: { "//opt/**": "allow" },
        }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.deny).toEqual(["Edit(/etc/**)", "Read(/etc/shadow)", "Read(~/.ssh/**)"]);
      expect(permission.ask).toEqual(["Edit(/var/log/**)", "Grep(/srv/data/**)"]);
      expect(permission.allow).toEqual(["Glob(/opt/**)", "Read(src/**)"]);
    });

    it("leaves // in non-path patterns such as Bash and WebFetch unchanged", async () => {
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          bash: { "//usr/bin/env *": "deny" },
          webfetch: { "//example.com/*": "deny" },
        }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.deny).toEqual(["Bash(//usr/bin/env *)", "WebFetch(//example.com/*)"]);
    });

    it("replaces a stale Read(//abs) entry from an earlier generate with the / form", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        smolToml.stringify({ permission: { deny: ["Read(//etc/shadow)"] } }),
      );

      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          read: { "//etc/shadow": "deny" },
        }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.deny).toEqual(["Read(/etc/shadow)"]);
    });

    it("maps the agent category onto Grok's AgentMessage tool", async () => {
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          agent: { "*": "ask", "sub-1": "deny" },
        }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.ask).toEqual(["AgentMessage"]);
      expect(permission.deny).toEqual(["AgentMessage(sub-1)"]);
    });

    it("maps the websearch category onto Grok's WebSearch tool", async () => {
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          websearch: { "*": "allow" },
        }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.allow).toEqual(["WebSearch"]);
    });

    it("emits a concrete websearch pattern as WebSearch(pattern)", async () => {
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          websearch: { "docs.x.ai/**": "deny" },
        }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.deny).toEqual(["WebSearch(docs.x.ai/**)"]);
    });

    it("resolves edit/write collapse collisions to the stricter action (no contradiction)", async () => {
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          edit: { "*": "allow" },
          write: { "*": "deny" },
        }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      // `Edit` must appear only in deny (the stricter action), never in both.
      expect(permission.deny).toEqual(["Edit"]);
      expect(permission.allow).toEqual([]);
    });

    it("preserves user-authored entries for tools rulesync cannot model", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[permission]", 'allow = ["any", "Bash(stale)"]', ""].join("\n"),
      );

      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ bash: { "git *": "allow" } }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      // The unmanaged `any` entry survives; the managed `Bash(stale)` one
      // (rulesync owns Bash) is replaced by the generated rule.
      expect(permission.allow).toEqual(["Bash(git *)", "any"]);
    });

    it("treats Claude-style mcp__ entries as managed MCP rules", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[permission]", 'deny = ["mcp__github", "mcp__notion(x)"]', ""].join("\n"),
      );

      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ "mcp__linear__*": { "*": "deny" } }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      // `mcp__github` is an MCP rule rulesync models, so it is replaced; the paren
      // form is not one Grok accepts and stays as user-authored.
      expect(permission.deny).toEqual(["MCPTool(linear__*)", "mcp__notion(x)"]);
    });

    it("preserves existing [permission] keys such as verbose rules", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[[permission.rules]]", 'action = "deny"', 'tool = "bash"', 'pattern = "curl *"', ""].join(
          "\n",
        ),
      );

      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ bash: { "git *": "allow" } }),
        global: true,
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.allow).toEqual(["Bash(git *)"]);
      expect(permission.rules).toBeDefined();
    });

    it("generates the fine-grained [permission] arrays in project scope", async () => {
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          bash: { "git *": "allow", "rm *": "deny" },
        }),
        global: false,
      });

      expect(permissions.getRelativeDirPath()).toBe(".grok");
      expect(permissions.getRelativeFilePath()).toBe("config.toml");
      const permission = readPermission(permissions.getFileContent());
      expect(permission.allow).toEqual(["Bash(git *)"]);
      expect(permission.deny).toEqual(["Bash(rm *)"]);
      // The coarse `[ui] permission_mode` UI toggle is a user-level setting, so
      // it is not written in project scope.
      expect(readMode(permissions.getFileContent())).toBeUndefined();
    });
  });

  describe("toRulesyncPermissions (import)", () => {
    it("imports absolute path patterns as Grok spells them, without restoring //", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[permission]", 'deny = ["Read(/etc/shadow)"]', ""].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission.read).toEqual({ "/etc/shadow": "deny" });
    });

    it("parses fine-grained [permission] arrays into canonical categories", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        [
          "[permission]",
          'allow = ["Bash(git *)", "Read"]',
          'deny = ["Bash(rm *)", "WebFetch"]',
          'ask = ["MCPTool(github__list_issues)"]',
          "",
        ].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission.bash["git *"]).toBe("allow");
      expect(json.permission.read["*"]).toBe("allow");
      expect(json.permission.bash["rm *"]).toBe("deny");
      expect(json.permission.webfetch["*"]).toBe("deny");
      expect(json.permission.mcp__github__list_issues["*"]).toBe("ask");
    });

    it("parses the Claude-style mcp__ spelling like the equivalent MCPTool entries", async () => {
      // Grok rewrites `mcp__<server>[__<tool>]` onto its `<server>__<tool>`
      // names: `mcp__*` is every MCP tool, a server-only entry covers the whole
      // server, and a paren form or a bare `mcp__` is not an MCP rule.
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        [
          "[permission]",
          'allow = ["mcp__*", "mcp__github__get_issue"]',
          'deny = ["mcp__linear", "mcp__slack__*", "mcp__", "mcp__notion(x)"]',
          "",
        ].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission).toEqual({
        mcp: { "*": "allow" },
        mcp__github__get_issue: { "*": "allow" },
        "mcp__linear__*": { "*": "deny" },
        "mcp__slack__*": { "*": "deny" },
      });
    });

    it("imports a server-only mcp__ entry exactly as MCPTool(<server>__*)", async () => {
      const importPermission = async (entry: string) => {
        await writeFileContent(
          join(testDir, ".grok", "config.toml"),
          ["[permission]", `deny = ["${entry}"]`, ""].join("\n"),
        );
        const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
        return JSON.parse(tool.toRulesyncPermissions().getFileContent()).permission;
      };
      expect(await importPermission("mcp__github")).toEqual(
        await importPermission("MCPTool(github__*)"),
      );
    });

    it("parses a bare * entry back into the all-tools * category", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[permission]", 'deny = ["*"]', 'allow = ["Read(src/**)"]', ""].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission["*"]).toEqual({ "*": "deny" });
      expect(json.permission.read).toEqual({ "src/**": "allow" });
    });

    it("parses a tool-wide verbose any rule into the all-tools * category", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[[permission.rules]]", 'action = "ask"', 'tool = "Any"', ""].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission).toEqual({ "*": { "*": "ask" } });
    });

    it("round-trips the all-tools * category through export and re-import", async () => {
      const exported = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ "*": { "*": "ask" } }),
        global: false,
      });
      await writeFileContent(join(testDir, ".grok", "config.toml"), exported.getFileContent());
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: false });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission).toEqual({ "*": { "*": "ask" } });
    });

    it("parses WebSearch entries back into the canonical websearch category", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[permission]", 'allow = ["WebSearch"]', 'deny = ["WebSearch(docs.x.ai/**)"]', ""].join(
          "\n",
        ),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission.websearch["*"]).toBe("allow");
      expect(json.permission.websearch["docs.x.ai/**"]).toBe("deny");
    });

    it("parses Glob and Grep entries back into their own canonical categories", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        [
          "[permission]",
          'allow = ["Grep(src/**)"]',
          'deny = ["Glob(secrets/**)", "Glob"]',
          "",
        ].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission.grep).toEqual({ "src/**": "allow" });
      expect(json.permission.glob).toEqual({ "secrets/**": "deny", "*": "deny" });
    });

    it("parses AgentMessage entries, including the legacy spellings, into the agent category", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        [
          "[permission]",
          'allow = ["AgentMessage(sub-1)"]',
          'ask = ["SendSubagentMessage(*)"]',
          'deny = ["SendAgentMessage(sub-2)"]',
          "",
          "[[permission.rules]]",
          'action = "deny"',
          'tool = "agent_message"',
          'pattern = "sub-3"',
          "",
        ].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission.agent).toEqual({
        "sub-1": "allow",
        "*": "ask",
        "sub-2": "deny",
        "sub-3": "deny",
      });
    });

    it("re-emits legacy AgentMessage spellings under the canonical name", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[permission]", 'deny = ["SendAgentMessage(sub-2)"]', ""].join("\n"),
      );
      const imported = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const regenerated = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: imported.toRulesyncPermissions(),
        global: true,
      });
      const permission = readPermission(regenerated.getFileContent());
      expect(permission.deny).toEqual(["AgentMessage(sub-2)"]);
    });

    it("round-trips the websearch category through export and re-import", async () => {
      const exported = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          websearch: { "*": "allow", "example.com/**": "deny" },
        }),
        global: true,
      });
      const reimported = new GrokbuildPermissions({
        outputRoot: testDir,
        relativeDirPath: ".grok",
        relativeFilePath: "config.toml",
        fileContent: exported.getFileContent(),
      });
      const json = JSON.parse(reimported.toRulesyncPermissions().getFileContent());
      expect(json.permission.websearch["*"]).toBe("allow");
      expect(json.permission.websearch["example.com/**"]).toBe("deny");
    });

    it("parses the verbose [[permission.rules]] form when no arrays are present", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        [
          "[ui]",
          'permission_mode = "always-approve"',
          "",
          "[[permission.rules]]",
          'action = "allow"',
          'tool = "bash"',
          'pattern = "git *"',
          "",
          "[[permission.rules]]",
          'action = "deny"',
          'tool = "Bash"',
          'pattern = "rm *"',
          "",
          "[[permission.rules]]",
          'action = "ask"',
          'tool = "read"',
          "",
          "[[permission.rules]]",
          'action = "allow"',
          'tool = "MCPTool"',
          'pattern = "github__list_issues"',
          "",
          // `mcp` is the spelling the settings reference documents for the
          // verbose form; `MCPTool` above is the compact-form name.
          "[[permission.rules]]",
          'action = "deny"',
          'tool = "mcp"',
          'pattern = "shell__exec"',
          "",
          "[[permission.rules]]",
          'action = "ask"',
          'tool = "mcp"',
          "",
        ].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      // The verbose form counts as fine-grained rules, so the coarse
      // `permission_mode` fallback is not taken despite `always-approve`.
      expect(json.permission.bash["git *"]).toBe("allow");
      expect(json.permission.bash["rm *"]).toBe("deny");
      // A rule without a `pattern` applies to the whole tool.
      expect(json.permission.read["*"]).toBe("ask");
      expect(json.permission.mcp__github__list_issues["*"]).toBe("allow");
      expect(json.permission.mcp__shell__exec["*"]).toBe("deny");
      expect(json.permission.mcp["*"]).toBe("ask");
      expect(json.permission.bash["*"]).toBeUndefined();
    });

    it("merges the verbose rules with the compact arrays, strictest winning", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        [
          "[permission]",
          'allow = ["Bash(git *)", "Read"]',
          "",
          "[[permission.rules]]",
          'action = "deny"',
          'tool = "bash"',
          'pattern = "git *"',
          "",
          "[[permission.rules]]",
          'action = "allow"',
          'tool = "grep"',
          "",
        ].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission.bash["git *"]).toBe("deny");
      expect(json.permission.read["*"]).toBe("allow");
      expect(json.permission.grep["*"]).toBe("allow");
    });

    it("skips malformed or unsupported verbose rules without falling back", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        [
          "[ui]",
          'permission_mode = "always-approve"',
          "",
          "[[permission.rules]]",
          'action = "sometimes"',
          'tool = "bash"',
          "",
          "[[permission.rules]]",
          'action = "deny"',
          'tool = "any"',
          'pattern = "git *"',
          "",
          "[[permission.rules]]",
          'action = "allow"',
          'tool = "edit"',
          'pattern = "src/**"',
          "",
        ].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission.edit["src/**"]).toBe("allow");
      expect(json.permission.bash).toBeUndefined();
      expect(json.permission.any).toBeUndefined();
      expect(json.permission["*"]).toBeUndefined();
    });

    it("keeps the coarse fallback out of reach when rules are present but all unsupported", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        [
          "[ui]",
          'permission_mode = "always-approve"',
          "",
          "[[permission.rules]]",
          'action = "deny"',
          'tool = "any"',
          'pattern = "git *"',
          "",
        ].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission).toEqual({});
    });

    it("applies deny > ask > allow precedence on collision", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[permission]", 'allow = ["Bash(x)"]', 'deny = ["Bash(x)"]', ""].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission.bash.x).toBe("deny");
    });

    it("round-trips fine-grained rules through export and re-import", async () => {
      const exported = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          bash: { "git *": "allow", "rm *": "deny" },
          read: { "src/**": "ask" },
        }),
        global: true,
      });
      const reimported = new GrokbuildPermissions({
        outputRoot: testDir,
        relativeDirPath: ".grok",
        relativeFilePath: "config.toml",
        fileContent: exported.getFileContent(),
      });
      const json = JSON.parse(reimported.toRulesyncPermissions().getFileContent());
      expect(json.permission.bash["git *"]).toBe("allow");
      expect(json.permission.bash["rm *"]).toBe("deny");
      expect(json.permission.read["src/**"]).toBe("ask");
    });

    it("maps always-approve back to bash allow", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[ui]", 'permission_mode = "always-approve"'].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission.bash["*"]).toBe("allow");
    });

    it("falls back to permission_mode when the [permission] arrays are all empty", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        [
          "[ui]",
          'permission_mode = "always-approve"',
          "",
          "[permission]",
          "allow = []",
          "deny = []",
          "ask = []",
          "",
        ].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission.bash["*"]).toBe("allow");
    });

    it("maps ask (and missing mode) back to bash ask", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[ui]", 'permission_mode = "ask"'].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission.bash["*"]).toBe("ask");
    });
  });

  describe("grokbuild.toolset domain lists", () => {
    const makeWithToolset = (toolset: Record<string, unknown>) =>
      new RulesyncPermissions({
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { bash: { "git *": "allow" } },
          grokbuild: { toolset },
        }),
      });

    it("writes the web_search and web_fetch domain lists to the user config", async () => {
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeWithToolset({
          web_search: { excluded_domains: ["reddit.com"] },
          web_fetch: { allowed_domains: ["docs.rs", "x.ai"] },
        }),
        global: true,
      });

      const parsed = smolToml.parse(permissions.getFileContent());
      expect(parsed.toolset).toEqual({
        web_search: { excluded_domains: ["reddit.com"] },
        web_fetch: { allowed_domains: ["docs.rs", "x.ai"] },
      });
      expect(readPermission(permissions.getFileContent()).allow).toEqual(["Bash(git *)"]);
    });

    it("keeps other [toolset] keys and lists the override does not state", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        [
          "[toolset.bash]",
          "timeout_secs = 300.0",
          "",
          "[toolset.web_fetch]",
          'proxy_endpoint = "https://proxy.example.com"',
          'allowed_domains = ["old.example.com"]',
          "",
          "[toolset.web_search]",
          'excluded_domains = ["pinterest.com"]',
          "",
        ].join("\n"),
      );

      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeWithToolset({
          web_fetch: { allowed_domains: ["docs.rs"] },
        }),
        global: true,
      });

      const parsed = smolToml.parse(permissions.getFileContent());
      expect(parsed.toolset).toEqual({
        bash: { timeout_secs: 300 },
        web_fetch: { proxy_endpoint: "https://proxy.example.com", allowed_domains: ["docs.rs"] },
        web_search: { excluded_domains: ["pinterest.com"] },
      });
    });

    it("leaves an existing [toolset] alone when the override is absent", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[toolset.web_search]", 'allowed_domains = ["docs.x.ai"]', ""].join("\n"),
      );

      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({ bash: { "git *": "allow" } }),
        global: true,
      });

      const parsed = smolToml.parse(permissions.getFileContent());
      expect(parsed.toolset).toEqual({ web_search: { allowed_domains: ["docs.x.ai"] } });
    });

    it("skips the override with a warning in project mode", async () => {
      const logger = createMockLogger();
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeWithToolset({
          web_search: { excluded_domains: ["reddit.com"] },
        }),
        global: false,
        logger,
      });

      const parsed = smolToml.parse(permissions.getFileContent());
      expect(parsed.toolset).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("'grokbuild.toolset' was skipped in project mode"),
      );
    });

    it("warns when web_search sets both lists or more than five allowed domains", async () => {
      const logger = createMockLogger();
      await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeWithToolset({
          web_search: {
            allowed_domains: ["a.com", "b.com", "c.com", "d.com", "e.com", "f.com"],
            excluded_domains: ["reddit.com"],
          },
        }),
        global: true,
        logger,
      });

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("mutually exclusive"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("at most 5"));
    });

    it("removes a list the override sets to an empty array", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        [
          "[toolset.web_fetch]",
          'proxy_endpoint = "https://proxy.example.com"',
          'allowed_domains = ["old.example.com"]',
          "",
          "[toolset.web_search]",
          'excluded_domains = ["pinterest.com"]',
          "",
        ].join("\n"),
      );

      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeWithToolset({
          web_fetch: { allowed_domains: [] },
          web_search: { excluded_domains: [] },
        }),
        global: true,
      });

      const parsed = smolToml.parse(permissions.getFileContent());
      expect(parsed.toolset).toEqual({
        web_fetch: { proxy_endpoint: "https://proxy.example.com" },
        web_search: {},
      });
    });

    it("warns when the override's allowlist meets a blocklist kept from the file", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[toolset.web_search]", 'excluded_domains = ["reddit.com"]', ""].join("\n"),
      );
      const logger = createMockLogger();

      await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeWithToolset({
          web_search: { allowed_domains: ["docs.x.ai"] },
        }),
        global: true,
        logger,
      });

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("mutually exclusive"));
    });

    it("warns about toolset keys it does not write", async () => {
      const logger = createMockLogger();
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeWithToolset({
          web_fetch: { allowed_domains: ["docs.rs"], excluded_domains: ["evil.example.com"] },
          bash: { timeout_secs: 10 },
        }),
        global: true,
        logger,
      });

      const parsed = smolToml.parse(permissions.getFileContent());
      expect(parsed.toolset).toEqual({ web_fetch: { allowed_domains: ["docs.rs"] } });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("ignored: web_fetch.excluded_domains, bash"),
      );
    });

    it("keeps grokbuild.toolset next to a tool-scoped grokbuild.permission block", async () => {
      const rulesyncPermissions = new RulesyncPermissions({
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { bash: { "git *": "allow" } },
          grokbuild: {
            permission: { bash: { "rm *": "deny" } },
            toolset: { web_search: { excluded_domains: ["reddit.com"] } },
          },
        }),
      }).forTarget({ toolTarget: "grokbuild" });

      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        global: true,
      });

      const parsed = smolToml.parse(permissions.getFileContent());
      expect(parsed.toolset).toEqual({ web_search: { excluded_domains: ["reddit.com"] } });
      expect(readPermission(permissions.getFileContent()).deny).toEqual(["Bash(rm *)"]);
    });

    it("leaves empty lists out on import", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        [
          "[toolset.web_search]",
          "allowed_domains = []",
          'excluded_domains = ["reddit.com"]',
          "",
        ].join("\n"),
      );

      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.grokbuild).toEqual({
        toolset: { web_search: { excluded_domains: ["reddit.com"] } },
      });
    });

    it("imports the domain lists from the user config into grokbuild.toolset", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        [
          "[permission]",
          'allow = ["Bash(git *)"]',
          "",
          "[toolset.bash]",
          "timeout_secs = 300.0",
          "",
          "[toolset.web_search]",
          'allowed_domains = ["docs.x.ai", "arxiv.org"]',
          "",
          "[toolset.web_fetch]",
          'proxy_endpoint = "https://proxy.example.com"',
          'allowed_domains = ["docs.rs"]',
          "",
        ].join("\n"),
      );

      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.grokbuild).toEqual({
        toolset: {
          web_search: { allowed_domains: ["docs.x.ai", "arxiv.org"] },
          web_fetch: { allowed_domains: ["docs.rs"] },
        },
      });
    });

    it("does not import [toolset] from a project config", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        [
          "[permission]",
          'allow = ["Bash(git *)"]',
          "",
          "[toolset.web_search]",
          'excluded_domains = ["reddit.com"]',
          "",
        ].join("\n"),
      );

      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: false });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.grokbuild).toBeUndefined();
    });

    it("round-trips the domain lists through export and re-import", async () => {
      const toolset = {
        web_search: { excluded_domains: ["reddit.com", "pinterest.com"] },
        web_fetch: { allowed_domains: ["docs.rs"] },
      };
      const exported = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeWithToolset(toolset),
        global: true,
      });
      const reimported = new GrokbuildPermissions({
        outputRoot: testDir,
        relativeDirPath: ".grok",
        relativeFilePath: "config.toml",
        fileContent: exported.getFileContent(),
        global: true,
      });
      const json = JSON.parse(reimported.toRulesyncPermissions().getFileContent());
      expect(json.grokbuild).toEqual({ toolset });
    });
  });

  describe("fromFile", () => {
    it("reads the project-scoped .grok/config.toml when global is false", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[permission]", 'allow = ["Bash(git *)"]', ""].join("\n"),
      );
      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: false });
      const json = JSON.parse(tool.toRulesyncPermissions().getFileContent());
      expect(json.permission.bash["git *"]).toBe("allow");
    });
  });

  describe("tool names that match Object.prototype members", () => {
    it("skips a category named like a prototype member instead of writing an empty entry", async () => {
      const permissions = await GrokbuildPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions({
          bash: { ls: "allow" },
          toString: { "*": "allow", x: "deny" },
        }),
        global: true,
        logger: createMockLogger(),
      });

      const permission = readPermission(permissions.getFileContent());
      expect(permission.allow).toEqual(["Bash(ls)"]);
      expect(permission.deny).toEqual([]);
    });
  });

  describe("names that match Object.prototype members on import", () => {
    it("imports a pattern named like a prototype member into its own entry", async () => {
      await writeFileContent(
        join(testDir, ".grok", "config.toml"),
        ["[permission]", 'allow = ["Bash(toString)"]', ""].join("\n"),
      );

      const tool = await GrokbuildPermissions.fromFile({ outputRoot: testDir, global: true });
      expect(tool.toRulesyncPermissions().getJson().permission.bash).toEqual({
        toString: "allow",
      });
      expect(Object.hasOwn(Object.prototype.toString, "*")).toBe(false);
      expect(Object.hasOwn(Object.prototype.toString, "toString")).toBe(false);
    });
  });
});
