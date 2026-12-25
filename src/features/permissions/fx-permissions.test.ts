import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import type { PermissionAction } from "../../types/permissions.js";
import { ensureDir, toPosixPath, writeFileContent } from "../../utils/file.js";
import { convertFromFxPermission, convertToFxPermission, FxPermissions } from "./fx-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

type Rules = Record<string, PermissionAction>;

function rulesyncPermissionsFrom(config: Record<string, unknown>): RulesyncPermissions {
  return new RulesyncPermissions({
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
    fileContent: JSON.stringify(config),
  });
}

const HOME = "/home/user";

const PRIORITY: Record<PermissionAction, number> = { allow: 0, ask: 1, deny: 2 };

function wildcardMatch(pattern: string, candidate: string): boolean {
  const source = pattern
    .split("")
    .map((char) =>
      char === "*" ? ".*" : char === "?" ? "." : char.replace(/[\\^$.|+()[\]{}]/g, "\\$&"),
    )
    .join("");
  return new RegExp(`^${source}$`, "s").test(candidate);
}

/**
 * A model of fx v0.0.21's rule evaluation for a path or command target:
 * rules flattened in key order, the key matched by wildcard against the
 * permission name, a `<dir>/**` pattern matching the folder and below, and
 * the last matching rule deciding.
 */
function fxDecision({
  permission,
  key,
  target,
}: {
  permission: Record<string, Rules>;
  key: string;
  target: string;
}): PermissionAction | undefined {
  let decided: PermissionAction | undefined;
  for (const [ruleKey, rules] of Object.entries(permission)) {
    if (!wildcardMatch(ruleKey, key)) continue;
    for (const [pattern, action] of Object.entries(rules)) {
      const dir = pattern.endsWith("/**") ? pattern.slice(0, -3) : undefined;
      const treeMatch = dir !== undefined && (target === dir || target.startsWith(`${dir}/`));
      if (treeMatch || wildcardMatch(pattern, target)) decided = action;
    }
  }
  return decided;
}

describe("FxPermissions", () => {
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

  it("should write ~/.fx/settings.json", () => {
    expect(FxPermissions.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ".fx",
      relativeFilePath: "settings.json",
    });
  });

  it("should compare the key order of its ordered subtree when checking for changes", async () => {
    // fx flattens `permission` in key order and applies the last match.
    const permissions = await FxPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: { bash: { "rm *": "deny" } } }),
    });

    expect(permissions.getOrderedKeyPaths()).toEqual([["permission"]]);
  });

  it("should write the permission key and keep every other setting", async () => {
    await ensureDir(join(testDir, ".fx"));
    await writeFileContent(
      join(testDir, ".fx", "settings.json"),
      JSON.stringify({
        permission_mode: "ask",
        tool_placement: "on_demand",
        providers: { openai: { model: "gpt" } },
        workspaces: { "/work/a": { model: "x", permission: { bash: { "ls *": "allow" } } } },
        permission: { bash: { "old *": "allow" } },
      }),
    );
    const logger = createMockLogger();

    const permissions = await FxPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { bash: { "git *": "allow", "rm *": "deny" } },
      }),
      logger,
      global: true,
    });

    expect(JSON.parse(permissions.getFileContent())).toEqual({
      permission_mode: "ask",
      tool_placement: "on_demand",
      providers: { openai: { model: "gpt" } },
      workspaces: { "/work/a": { model: "x", permission: { bash: { "ls *": "allow" } } } },
      permission: { bash: { "git *": "allow", "rm *": "deny", rm: "deny" } },
    });
    expect(permissions.getFileMode()).toBe(0o600);
    expect(permissions.enforcesFileMode()).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("replaces the global fx permission rules"),
    );
  });

  it("should remove the permission key when no rules are left", async () => {
    await ensureDir(join(testDir, ".fx"));
    await writeFileContent(
      join(testDir, ".fx", "settings.json"),
      JSON.stringify({ permission_mode: "auto", permission: { bash: "allow" } }),
    );

    const permissions = await FxPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: {} }),
      global: true,
    });

    expect(JSON.parse(permissions.getFileContent())).toEqual({ permission_mode: "auto" });
  });

  it("should warn about a known workspace inside a restricted folder", async () => {
    const workspaces = {
      [`${toPosixPath(testDir)}/.config/editor`]: { model: "x" },
      [`${toPosixPath(testDir)}/.config/own`]: { permission: { read: "deny" } },
      [`${toPosixPath(testDir)}/src/app`]: {},
    };
    await ensureDir(join(testDir, ".fx"));
    await writeFileContent(join(testDir, ".fx", "settings.json"), JSON.stringify({ workspaces }));
    const warningsFor = async (read: Rules, allTools: Rules = {}): Promise<string[]> => {
      const logger = createMockLogger();
      await FxPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissionsFrom({ permission: { "*": allTools, read } }),
        global: true,
        logger,
      });
      return logger.warn.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes("inside a folder"));
    };

    const warnings = await warningsFor({ "~/.config/**": "deny", "**/.env": "deny" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("editor");
    expect(warnings[0]).toContain("(deny)");
    // A catch-all of the same key reaches the workspace's files too.
    expect(await warningsFor({ "*": "deny", "~/.config/**": "ask" })).toEqual([]);
    // And so does one of the all-tools key, unless it is looser.
    const read: Rules = { "~/.config/**": "deny" };
    expect(await warningsFor(read, { "*": "deny" })).toEqual([]);
    expect(await warningsFor(read, { "*": "ask" })).toHaveLength(1);
  });

  it("should apply the fx tool-scoped block over the shared one", async () => {
    const permissions = await FxPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { bash: { "git *": "allow" } },
        fx: { permission: { bash: { "npm *": "allow" }, mcp_files_read: { "*": "deny" } } },
      }).forTarget({ toolTarget: "fx" }),
      global: true,
    });

    expect(JSON.parse(permissions.getFileContent()).permission).toEqual({
      bash: { "npm *": "allow" },
      mcp_files_read: { "*": "deny" },
    });
  });

  describe("convertToFxPermission", () => {
    it("should write the all-tools key first and restate its restrictions in later keys", () => {
      const logger = createMockLogger();
      const permission = convertToFxPermission({
        permission: {
          bash: { "git *": "allow" },
          read: { "src/**": "allow" },
          "*": { "*": "ask", ".env": "deny" },
        },
        home: HOME,
        logger,
      });

      expect(Object.keys(permission)).toEqual(["*", "bash", "read"]);
      expect(permission["*"]).toEqual({ "*": "ask", ".env": "deny" });
      // The catch-all ask stays stricter than the allows after it.
      // The restated catch-all ask is looser than the `.env` deny, which is
      // restated after it in turn.
      expect(permission.bash).toEqual({ "git *": "allow", "*": "ask", ".env": "deny" });
      expect(permission.read).toEqual({ "src/**": "allow", "*": "ask", ".env": "deny" });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("were restated"));
    });

    it("should order each key allow, ask, deny so the stricter rule wins", () => {
      const permission = convertToFxPermission({
        permission: { bash: { "rm *": "deny", "git push *": "ask", "*": "allow" } },
        home: HOME,
      });

      expect(Object.entries(permission.bash!)).toEqual([
        ["*", "allow"],
        ["git push *", "ask"],
        ["git push", "ask"],
        ["rm *", "deny"],
        ["rm", "deny"],
      ]);
    });

    it("should fold write into edit, keeping the stricter action", () => {
      const permission = convertToFxPermission({
        permission: {
          edit: { "src/**": "allow" },
          write: { "src/**": "deny", "docs/**": "allow" },
        },
        home: HOME,
      });

      expect(permission).toEqual({ edit: { "docs/**": "allow", "src/**": "deny" } });
    });

    it("should spell path restrictions the way fx matches them", () => {
      const permission = convertToFxPermission({
        permission: {
          read: {
            "**/.env": "deny",
            "./secrets/**": "deny",
            "~/.ssh/**": "deny",
            "~/notes/**": "allow",
          },
        },
        home: HOME,
      });

      expect(permission.read).toEqual({
        "/home/user/notes/**": "allow",
        "**/.env": "deny",
        ".env": "deny",
        "secrets/**": "deny",
        "/home/user/.ssh/**": "deny",
        // fx matches a path inside the workspace relative to its root, so the
        // relative suffixes cover fx started in the home directory or above.
        "home/user/.ssh/**": "deny",
        "user/.ssh/**": "deny",
        ".ssh/**": "deny",
      });
    });

    it("should widen a character class in a restriction, which fx reads literally", () => {
      const permission = convertToFxPermission({
        permission: { bash: { "rm [ab].txt": "deny", "cat [ab].txt": "allow" } },
        home: HOME,
      });

      expect(permission.bash).toEqual({
        "cat [ab].txt": "allow",
        "rm [ab].txt": "deny",
        "rm ?.txt": "deny",
      });
    });

    it("should widen a brace alternation in a restriction to *", () => {
      const permission = convertToFxPermission({
        permission: { read: { "{a,{b,c}}.env": "deny" } },
        home: HOME,
      });

      expect(permission.read).toEqual({ "{a,{b,c}}.env": "deny", "*.env": "deny" });
    });

    it("should trim categories and patterns as fx does", () => {
      const permission = convertToFxPermission({
        permission: { " bash ": { " git * ": "allow", rm: "deny" }, bash: { rm: "ask" } },
        home: HOME,
      });

      expect(permission).toEqual({ bash: { "git *": "allow", rm: "deny" } });
    });

    it("should keep every globstar spelling of a path restriction", () => {
      const permission = convertToFxPermission({
        permission: { edit: { "src/**/gen/**/*.ts": "deny" } },
        home: HOME,
      });

      expect(Object.keys(permission.edit!).toSorted()).toEqual(
        ["src/**/gen/**/*.ts", "src/gen/**/*.ts", "src/**/gen/*.ts", "src/gen/*.ts"].toSorted(),
      );
    });

    it("should map webfetch rules to exact domain allows and domain restrictions", () => {
      const logger = createMockLogger();
      const permission = convertToFxPermission({
        permission: {
          webfetch: {
            "example.com": "allow",
            "domain:docs.rs": "allow",
            "https://GitHub.com/*": "allow",
            "https://example.org/docs/*": "allow",
            "*.example.net": "allow",
            "*": "allow",
            "evil.com": "deny",
            "https://tracker.io/private/*": "ask",
          },
        },
        home: HOME,
        logger,
      });

      expect(permission.web_fetch).toEqual({
        "domain:example.com": "allow",
        "domain:docs.rs": "allow",
        "domain:github.com": "allow",
        "domain:tracker.io": "ask",
        "domain:evil.com": "deny",
        "domain:*.evil.com": "deny",
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          "these webfetch allow rules were skipped: https://example.org/docs/*, *.example.net, *",
        ),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("https://tracker.io/private/* -> domain:tracker.io"),
      );
    });

    it("should widen a webfetch restriction without a readable host to every fetch", () => {
      const permission = convertToFxPermission({
        permission: { webfetch: { "not a host": "deny", "*": "ask" } },
        home: HOME,
      });

      expect(permission.web_fetch).toEqual({ "*": "deny" });
    });

    it("should map MCP categories to fx tool names with one action", () => {
      const logger = createMockLogger();
      const permission = convertToFxPermission({
        permission: {
          "mcp__my.server__read_page": { "*": "allow" },
          mcp__café__x: { "*": "deny" },
          mcp__files: { "*": "deny" },
          mcp__files__read_page: { "*": "allow" },
          mcp__git__push: { "origin *": "allow" },
        },
        home: HOME,
        logger,
      });

      expect(permission).toEqual({
        mcp_my_server_read_page: { "*": "allow" },
        // fx replaces each UTF-8 byte that is not [A-Za-z0-9_-].
        mcp_caf___x: { "*": "deny" },
        "mcp_files_*": { "*": "deny" },
        // The whole-server deny also decides this tool, so it is restated.
        mcp_files_read_page: { "*": "deny" },
        // A narrower allow has no tool-name form, so it collapses to ask.
        mcp_git_push: { "*": "ask" },
      });
    });

    it("should not push one server's deny onto another server", () => {
      const permission = convertToFxPermission({
        permission: { mcp__a: { "*": "allow" }, mcp__b: { "*": "deny" } },
        home: HOME,
      });

      expect(permission).toEqual({ "mcp_a_*": { "*": "allow" }, "mcp_b_*": { "*": "deny" } });
    });

    it("should write a whole-server key before the tool keys it covers", () => {
      const permission = convertToFxPermission({
        permission: { mcp__github__delete_repo: { "*": "deny" }, mcp__github: { "*": "allow" } },
        home: HOME,
      });

      // The tool deny stays on its tool; the server allow is not narrowed.
      expect(Object.entries(permission)).toEqual([
        ["mcp_github_*", { "*": "allow" }],
        ["mcp_github_delete_repo", { "*": "deny" }],
      ]);
    });

    it("should not push a tool-name key's deny onto the broader permission key", () => {
      const permission = convertToFxPermission({
        permission: { write_file: { "*": "deny" }, edit: { "src/**": "allow" } },
        home: HOME,
      });

      expect(Object.entries(permission)).toEqual([
        ["edit", { "src/**": "allow" }],
        ["write_file", { "*": "deny" }],
      ]);
    });

    it.each([
      // `b*` matches the permission name `bash`, `run_*` the tool `run_command`.
      ["two wildcard keys that match one built-in call by different names", "b*", "run_*"],
      ["a wildcard key and a literal key", "ed*", "write_file"],
      [
        "an MCP permission name and the tool's hashed alias",
        "mcp_files_read_page",
        "mcp_files_read_page_1ab767d02ee36b6a",
      ],
      [
        "an MCP permission name and a hashed alias that cuts it short",
        `mcp_${"a".repeat(60)}_send_message`,
        `mcp_${"a".repeat(43)}_c4f370ec0522d66d`,
      ],
    ])("should restate a deny between %s", (_, restricted, allowed) => {
      for (const keys of [
        { [restricted]: "deny", [allowed]: "allow" },
        { [allowed]: "allow", [restricted]: "deny" },
      ] as Array<Record<string, PermissionAction>>) {
        const permission = convertToFxPermission({
          permission: Object.fromEntries(
            Object.entries(keys).map(([key, action]) => [key, { "*": action }]),
          ),
          home: HOME,
        });

        const last = Object.entries(permission).at(-1);
        expect(last?.[1]).toEqual({ "*": "deny" });
        expect(permission[restricted]).toEqual({ "*": "deny" });
      }
    });

    it("should write a restricted MCP tool after a wildcard that can match its hashed alias", () => {
      // fx may call the tool mcp_gh_list_<16 hex>, which the wildcard matches:
      // its allow asks there, and would replace the deny when written last.
      const convert = (permission: Record<string, Rules>) =>
        Object.entries(convertToFxPermission({ permission, home: HOME }));

      for (const action of ["deny", "ask"] as const) {
        for (const names of [
          ["mcp_gh_list", "mcp_gh_list_*"],
          ["mcp_gh_list_*", "mcp_gh_list"],
        ]) {
          const permission = Object.fromEntries(
            names.map((name) => [name, { "*": name.endsWith("*") ? "allow" : action } as Rules]),
          );
          expect(convert(permission)).toEqual([
            ["mcp_gh_list_*", { "*": "allow" }],
            ["mcp_gh_list", { "*": action }],
          ]);
        }
      }

      // A wildcard key with mixed patterns: written last, its allow would ask.
      const mixed: Record<string, Rules> = {
        mcp_gh_list: { "*": "deny" },
        "mcp_gh_list_*": { "*": "allow", secret: "deny" },
      };
      expect(convert(mixed).map(([key]) => key)).toEqual(["mcp_gh_list_*", "mcp_gh_list"]);
      // An ask would replace that key's deny, so there it stays in place.
      expect(convert({ ...mixed, mcp_gh_list: { "*": "ask" } }).map(([key]) => key)).toEqual([
        "mcp_gh_list",
        "mcp_gh_list_*",
      ]);

      // A wildcard deny beside a looser rule of the tool keeps its place, where
      // it holds for the hashed alias.
      for (const action of ["allow", "ask"] as const) {
        const denied: Record<string, Rules> = {
          mcp_gh_list: { "*": action },
          "mcp_gh_list_*": { "*": "deny" },
        };
        expect(convert(denied)).toEqual(Object.entries(denied));
      }
    });

    it("should not restate between keys that share no call", () => {
      const permission = {
        "run_*": { "*": "deny" },
        "web_*": { "*": "allow" },
        "mcp_[a]_*": { "*": "allow" },
        mcp_a_read: { "*": "deny" },
        // Hex digits only, so `x` starts no alias of `mcp_a_read`.
        "mcp_a_read_x*": { "*": "allow" },
        // Aliases of two tools, though both could be cut from one name.
        [`mcp_${"a".repeat(43)}_1ab767d02ee36b6a`]: { "*": "deny" },
        [`mcp_${"a".repeat(43)}_c4f370ec0522d66d`]: { "*": "allow" },
      } satisfies Record<string, Rules>;

      expect(convertToFxPermission({ permission, home: HOME })).toEqual(permission);
    });

    it("should skip categories fx has no key for", () => {
      const logger = createMockLogger();
      const permission = convertToFxPermission({
        permission: {
          agent: { "*": "deny" },
          notebookedit: { "*": "deny" },
          glob: { "*": "allow" },
        },
        home: HOME,
        logger,
      });

      expect(permission).toEqual({ glob: { "*": "allow" } });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("skipped: agent, notebookedit"),
      );
    });

    it("should move an integer-like restriction after the looser rules", () => {
      const permission = convertToFxPermission({
        permission: { bash: { "*": "allow", "8080": "deny" } },
        home: HOME,
      });

      expect(Object.entries(permission.bash!)).toEqual([
        ["*", "allow"],
        ["8080*", "deny"],
      ]);
    });

    it.each<{
      name: string;
      canonical: Record<string, Rules>;
      checks: Array<{ key: string; target: string; expected: PermissionAction }>;
    }>([
      {
        name: "a narrow all-tools deny under a per-tool allow",
        canonical: { "*": { ".env": "deny" }, read: { "*": "allow" } },
        checks: [{ key: "read", target: ".env", expected: "deny" }],
      },
      {
        name: "an all-tools catch-all ask under per-tool allows",
        canonical: { "*": { "*": "ask" }, bash: { "git *": "allow" } },
        checks: [{ key: "bash", target: "git status", expected: "ask" }],
      },
      {
        name: "an all-tools deny beside an all-tools catch-all ask",
        canonical: { "*": { "*": "ask", ".env": "deny" }, read: { "src/**": "allow" } },
        checks: [
          { key: "read", target: ".env", expected: "deny" },
          { key: "read", target: "src/a.ts", expected: "ask" },
        ],
      },
      {
        name: "a per-tool deny before an all-tools allow",
        canonical: { bash: { "rm *": "deny" }, "*": { "*": "allow" } },
        checks: [
          { key: "bash", target: "rm -rf /", expected: "deny" },
          { key: "bash", target: "rm", expected: "deny" },
        ],
      },
      {
        name: "a deny written before a broad allow in one category",
        canonical: { edit: { "src/secret/**": "deny", "src/**": "allow" } },
        checks: [{ key: "edit", target: "src/secret/key.pem", expected: "deny" }],
      },
      {
        name: "a globstar deny on a top-level file",
        canonical: { read: { "**/.env": "deny", "*": "allow" } },
        checks: [
          { key: "read", target: ".env", expected: "deny" },
          { key: "read", target: "app/.env", expected: "deny" },
        ],
      },
      {
        name: "a home-relative deny with fx started in the home directory",
        canonical: { read: { "~/.ssh/**": "deny", "*": "allow" } },
        checks: [
          { key: "read", target: ".ssh/id_rsa", expected: "deny" },
          { key: "read", target: "/home/user/.ssh/id_rsa", expected: "deny" },
          { key: "read", target: "user/.ssh/id_rsa", expected: "deny" },
        ],
      },
      {
        name: "a whole-server MCP deny under a tool allow",
        canonical: { mcp__github__get_issue: { "*": "allow" }, mcp__github: { "*": "deny" } },
        checks: [
          { key: "mcp_github_get_issue", target: "*", expected: "deny" },
          { key: "mcp_github_push", target: "*", expected: "deny" },
        ],
      },
      {
        name: "an MCP tool deny under a whole-server allow",
        canonical: { mcp__github__delete_repo: { "*": "deny" }, mcp__github: { "*": "allow" } },
        checks: [{ key: "mcp_github_delete_repo", target: "*", expected: "deny" }],
      },
      {
        name: "a write deny folded into an edit allow",
        canonical: { edit: { "*": "allow" }, write: { "dist/**": "deny" } },
        checks: [{ key: "edit", target: "dist/app.js", expected: "deny" }],
      },
    ])("should never let fx loosen $name", ({ canonical, checks }) => {
      const permission = convertToFxPermission({
        permission: canonical,
        home: HOME,
      });

      for (const { key, target, expected } of checks) {
        const decided = fxDecision({ permission, key, target });
        expect(decided, `${key} ${target}`).toBeDefined();
        expect(PRIORITY[decided!], `${key} ${target}`).toBeGreaterThanOrEqual(PRIORITY[expected]);
      }
    });
  });

  describe("convertFromFxPermission", () => {
    it("should read the string form as an all-tools rule", () => {
      expect(convertFromFxPermission({ permission: "deny", home: HOME })).toEqual({
        permission: { "*": { "*": "deny" } },
        fxPermission: {},
      });
    });

    it("should map fx keys to canonical categories and keep fx-only keys", () => {
      const logger = createMockLogger();
      const result = convertFromFxPermission({
        permission: {
          "*": "ask",
          bash: { "git *": "allow", "git push *": "deny" },
          read: { "/home/user/.ssh/**": "deny", "src/**": "allow" },
          web_fetch: {
            "*": "allow",
            "domain:Example.com": "allow",
            "domain:docs.rs": "allow",
            "domain:evil.com": "deny",
            "domain:*.evil.com": "deny",
          },
          web_search: "ask",
          mcp_files_read: "deny",
          read_file: { "*.pem": "deny" },
          bogus: "sometimes",
        },
        home: HOME,
        logger,
      });

      expect(result.permission).toEqual({
        "*": { "*": "ask" },
        bash: { "git *": "allow", "git push *": "deny" },
        read: { "~/.ssh/**": "deny", "src/**": "allow" },
        // A broad or non-canonical allow authorizes nothing in fx.
        webfetch: { "domain:docs.rs": "allow", "evil.com": "deny" },
        websearch: { "*": "ask" },
      });
      expect(result.fxPermission).toEqual({
        mcp_files_read: { "*": "deny" },
        read_file: { "*.pem": "deny" },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("not imported: *, domain:Example.com"),
      );
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("bogus"));
    });

    it("should read actions in any letter case, as fx does", () => {
      expect(
        convertFromFxPermission({
          permission: { bash: { "rm *": "DENY", ls: "Allow" } },
          home: HOME,
        }).permission,
      ).toEqual({ bash: { "rm *": "deny", ls: "allow" } });
      expect(convertFromFxPermission({ permission: "Ask", home: HOME }).permission).toEqual({
        "*": { "*": "ask" },
      });
    });

    it("should warn that an imported all-tools allow is wider than in fx", () => {
      const logger = createMockLogger();
      convertFromFxPermission({ permission: "allow", home: HOME, logger });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("fx authorizes no web_fetch host with it"),
      );
    });

    it("should keep a hand-written relative deny that only looks generated", () => {
      const imported = convertFromFxPermission({
        permission: { read: { ".ssh/**": "deny", "/home/user/.ssh/**": "deny" } },
        home: HOME,
      });

      expect(imported.permission.read).toEqual({ ".ssh/**": "deny", "~/.ssh/**": "deny" });
    });

    it("should round-trip what generation wrote", () => {
      const canonical: Record<string, Rules> = {
        bash: { "git *": "allow", "rm *": "deny" },
        read: { "src/**": "allow", "**/.env": "deny", "~/.aws/**": "deny", "[ab].key": "deny" },
        webfetch: { "domain:docs.rs": "allow", "evil.com": "deny" },
      };

      const generated = convertToFxPermission({ permission: canonical, home: HOME });
      const imported = convertFromFxPermission({ permission: generated, home: HOME });

      expect(imported.permission).toEqual(canonical);
      expect(imported.fxPermission).toEqual({});
    });
  });

  describe("toRulesyncPermissions", () => {
    it("should import the global permission object only", async () => {
      await ensureDir(join(testDir, ".fx"));
      await writeFileContent(
        join(testDir, ".fx", "settings.json"),
        JSON.stringify({
          permission_mode: "ask",
          permission: { bash: { "npm *": "allow" }, mcp_github_push: "deny" },
          workspaces: { "/w": { permission: { bash: { "rm *": "allow" } } } },
        }),
      );

      const permissions = await FxPermissions.fromFile({ outputRoot: testDir, global: true });
      const json = permissions.toRulesyncPermissions().getJson();

      expect(json.permission).toEqual({ bash: { "npm *": "allow" } });
      expect(json.fx).toEqual({ permission: { mcp_github_push: { "*": "deny" } } });
    });

    it("should map the home directory back to ~", async () => {
      await ensureDir(join(testDir, ".fx"));
      const home = toPosixPath(testDir);
      await writeFileContent(
        join(testDir, ".fx", "settings.json"),
        JSON.stringify({ permission: { edit: { [`${home}/.config/**`]: "deny" } } }),
      );

      const permissions = await FxPermissions.fromFile({ outputRoot: testDir, global: true });

      expect(permissions.toRulesyncPermissions().getJson().permission).toEqual({
        edit: { "~/.config/**": "deny" },
      });
    });

    it("should reject a permission value of the wrong type", () => {
      const permissions = new FxPermissions({
        outputRoot: testDir,
        relativeDirPath: ".fx",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({ permission: 1 }),
      });

      expect(permissions.validate().success).toBe(false);
    });
  });
});
