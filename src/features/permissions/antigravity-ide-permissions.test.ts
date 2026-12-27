import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { fallbackLogger } from "../../utils/logger.js";
import { AntigravityIdePermissions } from "./antigravity-ide-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

function rulesyncPermissions(
  permission: Record<string, Record<string, string>>,
): RulesyncPermissions {
  return new RulesyncPermissions({
    relativeDirPath: ".rulesync",
    relativeFilePath: "permissions.json",
    fileContent: JSON.stringify({ permission }),
  });
}

describe("AntigravityIdePermissions", () => {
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
    it("targets the workspace .antigravity/settings.json", () => {
      const paths = AntigravityIdePermissions.getSettablePaths();
      expect(paths.relativeDirPath).toBe(".antigravity");
      expect(paths.relativeFilePath).toBe("settings.json");
    });
  });

  describe("isDeletable", () => {
    it("is never deletable (shared workspace settings)", () => {
      const perms = new AntigravityIdePermissions({
        relativeDirPath: ".antigravity",
        relativeFilePath: "settings.json",
        fileContent: "{}",
        validate: false,
      });
      expect(perms.isDeletable()).toBe(false);
    });
  });

  describe("fromRulesyncPermissions", () => {
    it("does not start to approve an imported download_url(domain:*)", async () => {
      const imported = new AntigravityIdePermissions({
        relativeDirPath: ".antigravity",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({ permissions: { allow: ["download_url(domain:*)"] } }),
      }).toRulesyncPermissions();
      const perms = await AntigravityIdePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: imported,
      });
      expect(JSON.parse(perms.getFileContent())).toEqual({ permissions: {} });
    });

    it("replaces the URL entries an earlier release wrote", async () => {
      await ensureDir(join(testDir, ".antigravity"));
      await writeFileContent(
        join(testDir, ".antigravity", "settings.json"),
        JSON.stringify({
          permissions: {
            allow: ["execute_url(localhost)", "read_url(kept.com)"],
            deny: ["download_url(domain:evil.com)"],
          },
        }),
      );
      const perms = await AntigravityIdePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          execute_url: { "http://localhost:3000/*": "allow" },
          download_url: { "domain:evil.com": "deny" },
        }),
      });
      expect(JSON.parse(perms.getFileContent()).permissions).toEqual({
        allow: ["execute_url(localhost:3000)", "read_url(kept.com)"],
        deny: ["download_url(evil.com)"],
      });

      // The new entries import and generate unchanged.
      const again = await AntigravityIdePermissions.fromRulesyncPermissions({
        outputRoot: join(testDir, "other"),
        rulesyncPermissions: perms.toRulesyncPermissions(),
      });
      expect(JSON.parse(again.getFileContent()).permissions).toEqual(
        JSON.parse(perms.getFileContent()).permissions,
      );
    });

    it("maps canonical categories to IDE action(target) entries", async () => {
      const perms = await AntigravityIdePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          read: { "src/**": "allow" },
          write: { "src/**": "allow" },
          bash: { "git *": "allow", "rm *": "deny", "*": "ask" },
          webfetch: { "example.com": "allow" },
          mcp: { "linter/*": "allow" },
        }),
      });

      const json = JSON.parse(perms.getFileContent());
      expect(json.permissions.allow).toEqual(
        expect.arrayContaining([
          "read_file(src)",
          "write_file(src)",
          "command(git)",
          "read_url(example.com)",
          "mcp(linter/*)",
        ]),
      );
      expect(json.permissions.deny).toContain("command(rm)");
      expect(json.permissions.ask).toContain("command");
    });

    it("keeps a ~/ path target as written and warns, since the file is shared", async () => {
      const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const perms = await AntigravityIdePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ read: { "~/x.txt": "deny" } }),
      });

      const json = JSON.parse(perms.getFileContent());
      expect(json.permissions.deny).toEqual(["read_file(~/x.txt)"]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("this deny may block nothing"));
    });

    it("writes canonical MCP tool categories as mcp(server/tool) targets", async () => {
      const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const perms = await AntigravityIdePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          mcp__linter__lint: { "*": "allow" },
          mcp__sql: { "*": "ask" },
          mcp__github__get_issue: { "owner:foo": "allow" },
          mcp__github__delete_repo: { "owner:foo": "deny" },
          mcp__fs__write_: { "*": "allow" },
          "mcp__fs__write_*": { "*": "deny" },
          "mcp__*": { "*": "ask" },
          "mcp__git*": { "*": "allow" },
        }),
        logger: fallbackLogger,
      });
      const json = JSON.parse(perms.getFileContent());
      expect(json.permissions.allow).toEqual(["mcp(fs/write_)", "mcp(linter/lint)"]);
      expect(json.permissions.ask).toEqual(["mcp", "mcp(sql/*)"]);
      // A deny Antigravity cannot spell is widened to the tool or the server,
      // never dropped; an allow is skipped rather than widened.
      expect(json.permissions.deny).toEqual(["mcp(fs/*)", "mcp(github/delete_repo)"]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('skipping mcp__github__get_issue: { "owner:foo": "allow" }'),
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'widening mcp__github__delete_repo: { "owner:foo": "deny" } to mcp(github/delete_repo)',
        ),
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("skipping mcp__git*"));
    });

    it("writes globs Antigravity can match: literal words or a per-word regex", async () => {
      const perms = await AntigravityIdePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          bash: {
            "npm run *": "allow",
            "npm test:*": "allow",
            "git push * --force": "deny",
            "git push -f*": "deny",
          },
        }),
      });
      const json = JSON.parse(perms.getFileContent());
      expect(json.permissions.allow).toEqual([
        "command(npm run)",
        "command(regex:^npm$ ^test:.*$)",
      ]);
      // `git push * --force` has no word-by-word spelling, so the deny is
      // widened to its literal words.
      expect(json.permissions.deny).toEqual([
        "command(git push)",
        "command(regex:^git$ ^push$ ^-f.*$)",
      ]);
    });

    it("keeps a deny that overlaps a translated allow in force (#3324)", async () => {
      const perms = await AntigravityIdePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          bash: { "git push *": "allow", "git push * --force": "deny" },
        }),
      });
      const json = JSON.parse(perms.getFileContent());
      // Antigravity applies deny over allow, so `git push origin main --force`
      // is blocked rather than run unprompted by the allow.
      expect(json.permissions.allow).toEqual(["command(git push)"]);
      expect(json.permissions.deny).toEqual(["command(git push)"]);
    });

    it("drops entries that two patterns translate to", async () => {
      const perms = await AntigravityIdePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          edit: { "src/**": "allow" },
          write: { "src/**": "allow" },
          bash: {
            "npm run *": "allow",
            "npm   run *": "allow",
            "git push * --force": "deny",
            "git push * -f": "deny",
          },
        }),
      });
      const json = JSON.parse(perms.getFileContent());
      expect(json.permissions.allow).toEqual(["command(npm run)", "write_file(src)"]);
      expect(json.permissions.deny).toEqual(["command(git push)"]);
    });

    it("still skips a deny with no literal word to widen to", async () => {
      const perms = await AntigravityIdePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ bash: { "* --force": "deny" } }),
      });
      const json = JSON.parse(perms.getFileContent());
      expect(json.permissions?.deny ?? []).toEqual([]);
    });

    // Earlier releases wrote these patterns verbatim.
    it("translates unsandboxed and execute_url patterns instead of copying them", async () => {
      const perms = await AntigravityIdePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          unsandboxed: { "npm run *": "allow", "git push": "allow", "rm -rf *": "deny" },
          execute_url: { "https://example.com/*": "allow" },
        }),
      });

      const json = JSON.parse(perms.getFileContent());
      expect(json.permissions.allow.toSorted()).toEqual([
        "execute_url(example.com)",
        "unsandboxed(git push)",
        "unsandboxed(npm run)",
      ]);
      expect(json.permissions.deny).toEqual(["unsandboxed(rm -rf)"]);
    });

    it("uses a bare action name for the catch-all '*' pattern", async () => {
      const perms = await AntigravityIdePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ bash: { "*": "ask" } }),
      });
      const json = JSON.parse(perms.getFileContent());
      expect(json.permissions.ask).toEqual(["command"]);
    });

    it("preserves existing entries for unmanaged actions and other settings", async () => {
      const dir = join(testDir, ".antigravity");
      await ensureDir(dir);
      await writeFileContent(
        join(dir, "settings.json"),
        JSON.stringify({
          "antigravity.someSetting": true,
          permissions: { allow: ["execute_url(localhost)"], deny: ["unsandboxed"] },
        }),
      );

      const perms = await AntigravityIdePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ bash: { "git *": "allow" } }),
      });
      const json = JSON.parse(perms.getFileContent());

      expect(json["antigravity.someSetting"]).toBe(true);
      expect(json.permissions.allow).toContain("execute_url(localhost)");
      expect(json.permissions.allow).toContain("command(git)");
      expect(json.permissions.deny).toContain("unsandboxed");
    });

    it("replaces stale mcp(...) and legacy mcp__ entries once an MCP category is configured", async () => {
      const dir = join(testDir, ".antigravity");
      await ensureDir(dir);
      await writeFileContent(
        join(dir, "settings.json"),
        JSON.stringify({
          permissions: {
            allow: ["mcp(github/*)", "mcp__github__list", "execute_url(localhost)"],
          },
        }),
      );

      const perms = await AntigravityIdePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ mcp__github__delete: { "*": "ask" } }),
      });
      const json = JSON.parse(perms.getFileContent());

      expect(json.permissions.allow).toEqual(["execute_url(localhost)"]);
      expect(json.permissions.ask).toEqual(["mcp(github/delete)"]);
    });
  });

  describe("toRulesyncPermissions round-trip", () => {
    it("maps IDE actions back to canonical categories", () => {
      const perms = new AntigravityIdePermissions({
        outputRoot: testDir,
        relativeDirPath: ".antigravity",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          permissions: {
            allow: ["read_file(src/**)", "write_file(src/**)", "command(git)", "read_url(x.com)"],
            deny: ["command(rm)"],
            ask: ["mcp(server/*)"],
          },
        }),
      });

      const config = JSON.parse(perms.toRulesyncPermissions().getFileContent());
      expect(config.permission.read["src/**"]).toBe("allow");
      expect(config.permission.write["src/**"]).toBe("allow");
      expect(config.permission.bash["git *"]).toBe("allow");
      expect(config.permission.bash["rm *"]).toBe("deny");
      expect(config.permission.webfetch["x.com"]).toBe("allow");
      expect(config.permission.mcp["server/*"]).toBe("ask");
    });

    it("reads a per-word regex it could have written back as a glob", () => {
      const perms = new AntigravityIdePermissions({
        outputRoot: testDir,
        relativeDirPath: ".antigravity",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          permissions: {
            deny: ["command(regex:^git$ ^push$ ^-f.*$)", "command(regex:^git push .* --force$)"],
          },
        }),
      });
      const config = JSON.parse(perms.toRulesyncPermissions().getFileContent());
      expect(config.permission.bash).toEqual({
        "git push -f*": "deny",
        // `.*` matches one word here, which a glob cannot say.
        "regex:^git push .* --force$": "deny",
      });
    });

    it("round-trips patterns containing parentheses", () => {
      const perms = new AntigravityIdePermissions({
        outputRoot: testDir,
        relativeDirPath: ".antigravity",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          permissions: { allow: ["command(npm run (build|test))"] },
        }),
      });
      const config = JSON.parse(perms.toRulesyncPermissions().getFileContent());
      expect(config.permission.bash["npm run (build|test) *"]).toBe("allow");
    });

    it("warns when an imported command target may lose its meaning", () => {
      const perms = new AntigravityIdePermissions({
        outputRoot: testDir,
        relativeDirPath: ".antigravity",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          permissions: { deny: ["command(regex:rm)", "command(rm -rf *)", "command(git push)"] },
        }),
      });

      const warnSpy = vi.spyOn(fallbackLogger, "warn");
      const config = JSON.parse(perms.toRulesyncPermissions().getFileContent());
      expect(config.permission.bash).toEqual({
        "rm *": "deny",
        "regex:^rm$ ^-rf$ ^\\*$": "deny",
        "git push *": "deny",
      });
      // `regex:rm` is anchored by Antigravity, so only the legacy target warns.
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const message = warnSpy.mock.calls[0]?.[0];
      expect(message).toContain("Antigravity IDE permissions: importing command(rm -rf *)");
      expect(message).toContain("NOT enforced by the other tools");
      warnSpy.mockRestore();
    });

    it("imports an unsandboxed target the way it imports a command target", () => {
      const perms = new AntigravityIdePermissions({
        outputRoot: testDir,
        relativeDirPath: ".antigravity",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          permissions: { allow: ["unsandboxed(npm run)", "execute_url(example.com)"] },
        }),
      });

      const config = JSON.parse(perms.toRulesyncPermissions().getFileContent());
      expect(config.permission.unsandboxed).toEqual({ "npm run *": "allow" });
      expect(config.permission.execute_url).toEqual({ "example.com": "allow" });
    });
  });

  describe("tool names that match Object.prototype members", () => {
    it("generates a category named like a prototype member verbatim", async () => {
      const perms = await AntigravityIdePermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          toString: { "*": "allow", x: "deny" },
          valueOf: { "*": "ask" },
        }),
        logger: fallbackLogger,
      });

      const parsed = JSON.parse(perms.getFileContent());
      expect(parsed.permissions.allow).toEqual(["toString"]);
      expect(parsed.permissions.ask).toEqual(["valueOf"]);
      expect(parsed.permissions.deny).toEqual(["toString(x)"]);
    });

    it("imports a native action named like a prototype member as its own category", () => {
      const perms = new AntigravityIdePermissions({
        outputRoot: testDir,
        relativeDirPath: ".antigravity",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({ permissions: { allow: ["toString", "valueOf(x)"] } }),
      });

      expect(perms.toRulesyncPermissions().getJson().permission).toEqual({
        toString: { "*": "allow" },
        valueOf: { x: "allow" },
      });
    });
  });
});
