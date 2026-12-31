import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import type { PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import { writeFileContent } from "../../utils/file.js";
import { AntigravityCliPermissions } from "./antigravity-cli-permissions.js";
import { AntigravityIdePermissions } from "./antigravity-ide-permissions.js";
import { AugmentcodePermissions } from "./augmentcode-permissions.js";
import { CodebuddyPermissions } from "./codebuddy-permissions.js";
import { CodewhalePermissions } from "./codewhale-permissions.js";
import { CodexcliPermissions } from "./codexcli-permissions.js";
import { CommandcodePermissions } from "./commandcode-permissions.js";
import { ContinuePermissions } from "./continue-permissions.js";
import { CopilotPermissions } from "./copilot-permissions.js";
import { CopilotcliPermissions } from "./copilotcli-permissions.js";
import { CrushPermissions } from "./crush-permissions.js";
import { CursorPermissions } from "./cursor-permissions.js";
import { DeepcodePermissions } from "./deepcode-permissions.js";
import { DevinPermissions } from "./devin-permissions.js";
import { GrokbuildPermissions } from "./grokbuild-permissions.js";
import { JuniePermissions } from "./junie-permissions.js";
import { KiloPermissions } from "./kilo-permissions.js";
import { KimiCodePermissions } from "./kimi-code-permissions.js";
import { KiroCapabilityPermissions } from "./kiro-capability-permissions.js";
import { KiroPermissions } from "./kiro-permissions.js";
import { LettacodePermissions } from "./lettacode-permissions.js";
import { OpencodePermissions } from "./opencode-permissions.js";
import { PoolPermissions } from "./pool-permissions.js";
import { QoderPermissions } from "./qoder-permissions.js";
import { QwencodePermissions } from "./qwencode-permissions.js";
import { ReasonixPermissions } from "./reasonix-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import {
  hasDoubleSlashWithoutScheme,
  honorAllToolsRestrictions,
  restatesAsCategoryRule,
  stripUrlSchemeKeepingPathCase,
  urlPatternsOverlap,
  withholdAllowsShadowedByAsks,
} from "./shadowed-allows.js";
import { TaktPermissions } from "./takt-permissions.js";
import { TraePermissions } from "./trae-permissions.js";
import { VibePermissions } from "./vibe-permissions.js";

type Generator = {
  fromRulesyncPermissions: (params: {
    outputRoot: string;
    rulesyncPermissions: RulesyncPermissions;
    global?: boolean;
    logger?: ReturnType<typeof createMockLogger>;
  }) => Promise<{ getFileContent: () => string }> | { getFileContent: () => string };
};

describe("honorAllToolsRestrictions", () => {
  it("withholds every allow a '*' deny or ask covers and copies them onto bash", () => {
    const logger = createMockLogger();
    const result = honorAllToolsRestrictions({
      permission: {
        "*": { ".env": "deny", "git push *": "ask" },
        read: { "*": "allow", "src/**": "allow" },
        bash: { "git *": "allow", "ls *": "allow" },
      },
      toolLabel: "Tool",
      logger,
    });

    expect(result.read).toEqual({ "src/**": "allow" });
    expect(result.bash).toEqual({ "ls *": "allow", ".env": "deny", "git push *": "ask" });
    expect(result["*"]).toEqual({ ".env": "deny", "git push *": "ask" });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("read: *, bash: git *"));
  });

  it("leaves a natively written '*' catch-all out of the withholding", () => {
    const result = honorAllToolsRestrictions({
      permission: { "*": { "*": "ask" }, read: { "*": "allow" } },
      toolLabel: "Tool",
      writesAllToolsCatchAll: true,
    });

    expect(result.read).toEqual({ "*": "allow" });
  });

  it("reads a '**/' segment as zero or more directories on either side", () => {
    const denyWithGlobstar = honorAllToolsRestrictions({
      permission: { "*": { "**/.env": "deny" }, read: { ".env": "allow" } },
      toolLabel: "Tool",
    });
    expect(denyWithGlobstar.read).toEqual({});

    const allowWithGlobstar = honorAllToolsRestrictions({
      permission: { "*": { ".env": "deny" }, read: { "**/*": "allow", "src/**": "allow" } },
      toolLabel: "Tool",
    });
    expect(allowWithGlobstar.read).toEqual({ "src/**": "allow" });

    const trailingGlobstar = honorAllToolsRestrictions({
      permission: { "*": { "secrets/**": "deny" }, read: { secrets: "allow" } },
      toolLabel: "Tool",
    });
    expect(trailingGlobstar.read).toEqual({});
  });

  it("reads a trailing ' *' as optional and a brace alternation as overlapping everything", () => {
    const result = honorAllToolsRestrictions({
      permission: {
        "*": { secrets: "deny", "{a,b}.env": "ask" },
        bash: { "secrets *": "allow" },
        read: { "src/**": "allow" },
      },
      toolLabel: "Tool",
    });

    expect(result.bash?.["secrets *"]).toBeUndefined();
    expect(result.read).toEqual({});
  });

  it("compares webfetch patterns case-insensitively and without their scheme", () => {
    const result = honorAllToolsRestrictions({
      permission: {
        "*": { "HTTPS://Evil.example/*": "deny" },
        webfetch: { "evil.example/*": "allow", "good.example/*": "allow" },
      },
      toolLabel: "Tool",
    });

    expect(result.webfetch).toEqual({ "good.example/*": "allow" });
  });

  it("keeps a host allow that only command and path restrictions sit beside", () => {
    const result = honorAllToolsRestrictions({
      permission: {
        "*": { "rm -rf *": "deny", ".env": "deny", "git push *": "ask" },
        webfetch: { "github.com": "allow", "*.example.com": "allow" },
      },
      toolLabel: "Tool",
    });

    expect(result.webfetch).toEqual({ "github.com": "allow", "*.example.com": "allow" });
  });

  it("names a bash allow replaced by a '*' ask of the same spelling", () => {
    const logger = createMockLogger();
    const result = honorAllToolsRestrictions({
      permission: { "*": { "git push *": "ask" }, bash: { "git push *": "allow" } },
      toolLabel: "Tool",
      logger,
    });

    expect(result.bash).toEqual({ "git push *": "ask" });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("bash: git push *"));
  });

  it("restates '*' path restrictions into a listed category the config lacks", () => {
    const result = honorAllToolsRestrictions({
      permission: {
        "*": { ".env": "deny", "git push *": "ask", "*": "deny" },
        bash: { ls: "allow" },
      },
      toolLabel: "Tool",
      restateAs: restatesAsCategoryRule(),
      restateIntoAbsentCategories: ["read", "edit"],
    });

    expect(result.read).toEqual({ ".env": "deny" });
    expect(result.edit).toEqual({ ".env": "deny" });
  });

  it("leaves a listed category out when nothing is restated into it or the config has it", () => {
    const nothingRestated = honorAllToolsRestrictions({
      permission: { "*": { "git push *": "ask" }, bash: { ls: "allow" } },
      toolLabel: "Tool",
      restateAs: restatesAsCategoryRule(),
      restateIntoAbsentCategories: ["read"],
    });
    expect(Object.hasOwn(nothingRestated, "read")).toBe(false);

    const stated = honorAllToolsRestrictions({
      permission: { "*": { ".env": "deny" }, read: { "src/**": "allow" } },
      toolLabel: "Tool",
      restateAs: restatesAsCategoryRule(),
      restateIntoAbsentCategories: ["read"],
    });
    expect(stated.read).toEqual({ "src/**": "allow", ".env": "deny" });
  });

  it("writes the '*' catch-all restriction into each category when withheld catch-alls are downgraded", () => {
    const denied = honorAllToolsRestrictions({
      permission: { "*": { "*": "deny" }, read: { "src/**": "allow" }, edit: { "*": "ask" } },
      toolLabel: "Tool",
      downgradeWithheldCatchAll: true,
    });
    expect(denied.read).toEqual({ "*": "deny" });
    expect(denied.edit).toEqual({ "*": "deny" });

    const asked = honorAllToolsRestrictions({
      permission: { "*": { "*": "ask" }, read: { "src/**": "allow" }, edit: { "*": "deny" } },
      toolLabel: "Tool",
      downgradeWithheldCatchAll: true,
    });
    expect(asked.read).toEqual({ "*": "ask" });
    expect(asked.edit).toEqual({ "*": "deny" });

    const notDowngraded = honorAllToolsRestrictions({
      permission: { "*": { "*": "deny" }, read: { "src/**": "allow" } },
      toolLabel: "Tool",
    });
    expect(notDowngraded.read).toEqual({});
  });

  it("drops pattern-specific '*' entries but keeps the catch-all when asked to", () => {
    const result = honorAllToolsRestrictions({
      permission: { "*": { "*": "ask", ".env": "deny" } },
      toolLabel: "Tool",
      dropAllToolsPatterns: true,
    });

    expect(result["*"]).toEqual({ "*": "ask" });
  });
});

describe("urlPatternsOverlap", () => {
  it.each([
    ["evil.example", "https://evil.example/*"],
    ["gist.github.com", "https://*.github.com/*"],
    ["https://upload.example.com/*", "upload.example.com"],
    ["http://localhost:*/*", "localhost"],
    ["*evil*", "Evil.com"],
    ["*", "github.com"],
    ["*://evil.com/*", "evil.com"],
    ["*://evil.com/*", "https://evil.com/x"],
    ["http*://evil.com/*", "https://evil.com/x"],
    ["*//evil.com/*", "https://evil.com/x"],
    ["*admin", "https://example.com/admin"],
    ["*.pdf", "https://example.com/doc.pdf"],
    ["*.env", "https://example.com/x.env"],
    ["{evil,bad}.com", "evil.com"],
    ["*://github.com/private/*", "github.com"],
    ["github.com/private/*", "*://github.com/*"],
    // A pathless host allow stands for every path on that host.
    ["*.pdf", "example.com"],
    ["*admin", "example.com"],
    ["*.pdf", "*.github.com"],
    // A final DNS root dot does not identify a different host.
    ["example.com", "https://example.com./readme"],
    ["example.com.", "https://example.com/private"],
    ["*.example.com", "https://sub.example.com.:8443/private"],
    // Retain existing overlaps even when only one host's root dot is stripped.
    ["evil.*.", "https://evil.com./x"],
    ["evil.com.", "https://evil.*./x"],
    ["evil.*.:443", "https://evil.com.:443/x"],
    // Repeated trailing dots are also compared with all of them removed.
    ["example.com..", "example.com"],
    ["example.com", "https://example.com../x"],
    // IPv6 literals keep their brackets, with or without a port.
    ["[::1]", "http://[::1]:8080/x"],
    ["http://[::1]/*", "[::1]"],
    // DNS root-dot equivalence also applies to IDNs and uppercase spellings.
    ["example.рф", "https://example.рф./x"],
    ["example.рф.", "https://example.рф/x"],
    ["EXAMPLE.COM.", "https://example.com/x"],
    // `<host>//<path>` keeps its host, and the reading that took `evil.com//`
    // for a scheme is still compared, so neither drops an overlap.
    ["evil.com//x", "evil.com"],
    ["evil.com//x", "x"],
    // An allow's userinfo, query and fragment name no other host or path.
    ["example.com", "https://user@example.com/x"],
    // Built from parts so secret scanners do not flag the placeholder credential.
    ["example.com", ["https://user", "pass@example.com:8443/x"].join(":")],
    ["example.com/x", "https://example.com/x?y=1"],
    ["example.com/x", "example.com/x#top"],
    // A `?` in the path is read as a query start for this extra reading.
    ["example.com/fil", "example.com/fil?.txt"],
    ["*.pdf", "https://example.com/doc.pdf?dl=1"],
    ["example.com/private/*", "https://a@b@example.com/private/x?y=1#z"],
    // A pathless allow with a scheme or a port is still every path on its host.
    ["*.pdf", "https://example.com"],
    ["*.pdf", "example.com:8080"],
    ["*.pdf", "example.com/docs/*"],
  ])("%s overlaps %s", (left, right) => {
    expect(urlPatternsOverlap(left, right)).toBe(true);
  });

  it.each([
    ["rm -rf *", "github.com"],
    [".env", "github.com"],
    ["example.org/private/*", "github.com"],
    ["example.com", "*.github.com:443"],
    ["github.com:80", "github.com:443"],
    ["example.com/a/*", "example.com/b/*"],
    [".env", "*.github.com"],
    ["*://evil.com/*", "good.com"],
    ["*evil.com/*", "good.com"],
    ["evil.com//x", "evil.com/z"],
    ["example.com.", "different.example.org"],
    ["evil.*.:443", "https://evil.com.:80/x"],
    ["[::1]:80", "http://[::1]:8080/x"],
    // Stripping an allow's userinfo or query keeps its host and path.
    ["example.com", "https://user@good.com/x"],
    ["example.com/a/*", "https://user@example.com/b/x?y=/a/z"],
    // A `?` in the host is a glob, not a query start.
    ["git", "git?ub.com"],
    ["example.com", "example.com?y=1"],
    // An allow with a path is not widened to every path on its host.
    ["*.pdf", "example.com/a.html"],
    ["*.pdf", "example.com/docs/"],
  ])("%s does not overlap %s", (left, right) => {
    expect(urlPatternsOverlap(left, right)).toBe(false);
  });
});

describe("hasDoubleSlashWithoutScheme", () => {
  it.each([
    ["evil.com//x", true],
    ["http*//foo.com", true],
    ["https://x/y", false],
    ["http://a//b", false],
    ["*//x", false],
    ["//x", false],
    ["example.com", false],
  ])("%s -> %s", (pattern, expected) => {
    expect(hasDoubleSlashWithoutScheme(pattern)).toBe(expected);
  });
});

describe("stripUrlSchemeKeepingPathCase", () => {
  it.each([
    ["HTTPS://Evil.com/Admin", "evil.com/Admin"],
    ["http*://Evil.com/Admin", "evil.com/Admin"],
    ["*://Evil.com/Admin", "evil.com/Admin"],
    ["*//Evil.com/Admin", "evil.com/Admin"],
    ["//Evil.com/Admin", "evil.com/Admin"],
    ["Evil.com", "evil.com"],
    // No `:` before the `//`: the double slash is part of the path.
    ["Evil.com//Admin", "evil.com//Admin"],
    ["evil.com//x", "evil.com//x"],
  ])("reads %s as %s", (pattern, expected) => {
    expect(stripUrlSchemeKeepingPathCase(pattern)).toBe(expected);
  });
});

describe("webfetch overlap through the adapters' helpers", () => {
  it("withholds the allows a '*' URL glob covers but keeps one only a command sits beside", () => {
    const covered = honorAllToolsRestrictions({
      permission: {
        "*": { "*://evil.com/*": "deny", "{bad,worse}.com": "deny" },
        webfetch: { "evil.com": "allow", "https://evil.com/x": "allow", "bad.com": "allow" },
      },
      toolLabel: "Tool",
    });
    expect(covered.webfetch).toEqual({});

    const command = honorAllToolsRestrictions({
      permission: { "*": { "rm -rf *": "deny" }, webfetch: { "github.com": "allow" } },
      toolLabel: "Tool",
    });
    expect(command.webfetch).toEqual({ "github.com": "allow" });
  });

  it("withholds a pathless host allow a '*' suffix glob or a '<host>//<path>' restriction covers", () => {
    for (const restriction of ["*.pdf", "evil.com//x"]) {
      const result = honorAllToolsRestrictions({
        permission: {
          "*": { [restriction]: "deny" },
          webfetch: { "example.com": "allow", "evil.com": "allow" },
        },
        toolLabel: "Tool",
      });
      expect(result.webfetch?.["evil.com"]).toBeUndefined();
    }
    const pdf = honorAllToolsRestrictions({
      permission: { "*": { "*.pdf": "deny" }, webfetch: { "example.com": "allow" } },
      toolLabel: "Tool",
    });
    expect(pdf.webfetch).toEqual({});
  });

  it("withholds userinfo and query allows of a restricted host but preserves unrelated hosts", () => {
    const result = honorAllToolsRestrictions({
      permission: {
        "*": { "example.com": "deny", "github.com/private/*": "ask" },
        webfetch: {
          "https://user@example.com/x": "allow",
          "https://example.com/x?y=1": "allow",
          "https://github.com/private/repo?tab=readme": "allow",
          "https://user@safe.example.org/x?y=1": "allow",
        },
      },
      toolLabel: "Tool",
    });
    expect(result.webfetch).toEqual({ "https://user@safe.example.org/x?y=1": "allow" });
  });

  it("withholds a trailing-root-dot host allow but preserves unrelated hosts", () => {
    const result = honorAllToolsRestrictions({
      permission: {
        "*": { "example.com": "deny" },
        webfetch: { "https://example.com./private": "allow", "safe.example.org": "allow" },
      },
      toolLabel: "Tool",
    });
    expect(result.webfetch).toEqual({ "safe.example.org": "allow" });
  });

  it.each([
    ["evil.*.", "https://evil.com./x"],
    ["evil.com.", "https://evil.*./x"],
    ["example.рф", "https://example.рф./x"],
    ["example.рф.", "https://example.рф/x"],
    ["EXAMPLE.COM.", "https://example.com/x"],
  ])("withholds %s over %s", (restriction, allow) => {
    const result = honorAllToolsRestrictions({
      permission: {
        "*": { [restriction]: "deny" },
        webfetch: { [allow]: "allow" },
      },
      toolLabel: "Tool",
    });
    expect(result.webfetch).toEqual({});
  });

  it("withholds a webfetch allow an in-category ask covers", () => {
    const cases: Record<string, PermissionAction>[] = [
      { "*://github.com/private/*": "ask", "github.com": "allow" },
      { "github.com/private/*": "ask", "*://github.com/*": "allow" },
    ];
    for (const webfetch of cases) {
      const result = withholdAllowsShadowedByAsks({ permission: { webfetch }, toolLabel: "Tool" });
      expect(Object.values(result.webfetch ?? {})).not.toContain("allow");
    }
  });
});

describe("withholdAllowsShadowedByAsks", () => {
  it("drops a covered pattern allow and downgrades a covered catch-all allow to ask", () => {
    const logger = createMockLogger();
    const result = withholdAllowsShadowedByAsks({
      permission: {
        bash: { "*": "allow", "git *": "allow", "ls *": "allow", "git push *": "ask" },
        read: { "*": "allow" },
      },
      toolLabel: "Tool",
      logger,
    });

    expect(result.bash).toEqual({ "*": "ask", "ls *": "allow", "git push *": "ask" });
    expect(result.read).toEqual({ "*": "allow" });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("bash: *, bash: git *"));
  });

  it("compares webfetch domains case-insensitively and without their scheme", () => {
    const result = withholdAllowsShadowedByAsks({
      permission: {
        webfetch: { "paste.example.com": "allow", "https://PASTE.example.com": "ask" },
      },
      toolLabel: "Tool",
    });

    expect(result.webfetch).toEqual({ "https://PASTE.example.com": "ask" });
  });

  it("compares the categories of one group together", () => {
    const result = withholdAllowsShadowedByAsks({
      permission: { edit: { "**": "allow" }, write: { ".env": "ask" } },
      toolLabel: "Tool",
      groupOf: (category) => (category === "write" ? "edit" : category),
    });

    expect(result.edit).toEqual({});
  });
});

describe("translators never leave an allow that covers a restriction they cannot write", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
    vi.stubEnv("HOME_DIR", testDir);
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const generate = async ({
    generator,
    permission,
    global = false,
  }: {
    generator: Generator;
    permission: PermissionsConfig["permission"];
    global?: boolean;
  }): Promise<string> => {
    const file = await generator.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: new RulesyncPermissions({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission }),
      }),
      global,
      logger: createMockLogger(),
    });
    return file.getFileContent();
  };

  describe("a skipped ask withholds the allows it covers", () => {
    it("Cursor CLI", async () => {
      const content = await generate({
        generator: CursorPermissions,
        permission: { write: { "**": "allow", ".github/workflows/**": "ask" } },
      });
      expect(content).not.toContain("Write(**)");
      const shell = await generate({
        generator: CursorPermissions,
        permission: { bash: { "git *": "allow", "git push *": "ask" } },
      });
      expect(shell).not.toContain("Shell(git *)");
    });

    it("Vibe falls back to permission = ask instead of always", async () => {
      const content = await generate({
        generator: VibePermissions,
        permission: { bash: { "*": "allow", "git push *": "ask" } },
      });
      expect(content).not.toContain('"always"');
      expect(content).toContain('permission = "ask"');
      const patterns = await generate({
        generator: VibePermissions,
        permission: { bash: { "git *": "allow", "git push *": "ask" } },
      });
      expect(patterns).not.toContain("git *");
    });

    it("Takt keeps readonly when an ask sits beside a bash allow", async () => {
      const content = await generate({
        generator: TaktPermissions,
        permission: { bash: { "git *": "allow", "git push *": "ask" } },
      });
      expect(content).toContain("default_permission_mode: readonly");
      const allTools = await generate({
        generator: TaktPermissions,
        permission: { "*": { "*": "ask" }, bash: { "ls *": "allow" } },
      });
      expect(allTools).toContain("default_permission_mode: readonly");
    });

    it("Codex CLI network domains", async () => {
      const content = await generate({
        generator: CodexcliPermissions,
        permission: { webfetch: { "*": "allow", "paste.example.com": "ask" } },
      });
      expect(content).not.toMatch(/"\*" = "allow"/);
    });

    it("TRAE network lists", async () => {
      const content = await generate({
        generator: TraePermissions,
        permission: { webfetch: { "*.example.com": "allow", "upload.example.com": "ask" } },
        global: true,
      });
      expect(content).not.toContain("*.example.com");
    });

    it("Copilot CLI allowedUrls", async () => {
      const content = await generate({
        generator: CopilotcliPermissions,
        permission: { webfetch: { "*": "allow", "evil.example": "ask" } },
        global: true,
      });
      expect(content).not.toContain("allowedUrls");
    });
  });

  describe("a trailing :* is a prefix in commands and literal elsewhere", () => {
    /** Whether the output of `permission` is that of the same rules without the allow. */
    const isAllowWithheld = async ({
      generator,
      category,
      restriction,
      allow,
      allowCategory = category,
      global = false,
    }: {
      generator: Generator;
      category: string;
      restriction: string;
      allow: string;
      allowCategory?: string;
      global?: boolean;
    }): Promise<boolean> => {
      const outputOf = (rules: PermissionsConfig["permission"]) =>
        generate({ generator, permission: rules, global });
      const restricted = { [category]: { [restriction]: "ask" as const } };
      const withAllow =
        category === allowCategory
          ? { [category]: { [restriction]: "ask" as const, [allow]: "allow" as const } }
          : { ...restricted, [allowCategory]: { [allow]: "allow" as const } };
      // Beside a withheld allow, an empty category may still be written.
      const allowsIn = (content: string) => content.split(allow).length;
      return allowsIn(await outputOf(withAllow)) === allowsIn(await outputOf(restricted));
    };

    it.each([
      ["Pool", "bash", "bash", PoolPermissions],
      ["Pool", "bash", "shell", PoolPermissions],
      ["Pool", "shell", "shell", PoolPermissions],
      ["Cursor CLI", "bash", "Shell", CursorPermissions],
      ["Cursor CLI", "*", "*", CursorPermissions],
      ["Cursor CLI", "mcp__sh__run", "mcp__sh__run", CursorPermissions],
      ["Vibe", "bash", "bash", VibePermissions],
      ["Vibe", "git_bash", "git_bash", VibePermissions],
      ["Vibe", "powershell", "powershell", VibePermissions],
      ["Vibe", "mcp__sh__run", "mcp__sh__run", VibePermissions],
      ["Kiro", "bash", "bash", KiroPermissions],
    ] as const)(
      "%s: a '%s' ask withholds the bare command allowed under '%s'",
      async (_, category, allowCategory, generator) => {
        expect(
          await isAllowWithheld({
            generator,
            category,
            allowCategory,
            restriction: "zz push:*",
            allow: "zz push",
          }),
        ).toBe(true);
      },
    );

    it.each([
      ["Pool", "grep", PoolPermissions],
      ["Pool paths", "read", PoolPermissions],
      ["Cursor CLI", "read", CursorPermissions],
      ["Vibe", "read", VibePermissions],
      ["Kiro", "read", KiroPermissions],
      ["DeepCode", "read", DeepcodePermissions],
      ["Antigravity CLI", "read", AntigravityCliPermissions],
    ] as const)("%s keeps a '%s' allow the ask does not name", async (_, category, generator) => {
      expect(
        await isAllowWithheld({
          generator,
          category,
          restriction: "zz:*",
          allow: "zz-other",
          global: generator === AntigravityCliPermissions,
        }),
      ).toBe(false);
    });

    it("Cursor CLI compares an allow under '*' as a command", async () => {
      const sources: PermissionsConfig["permission"][] = [
        { "*": { "git push:*": "ask", "git push": "allow" } },
        { "*": { "git push *": "ask", "git:*": "allow" } },
      ];
      for (const permission of sources) {
        const content = await generate({ generator: CursorPermissions, permission });
        expect(JSON.parse(content).permissions.allow).toEqual([]);
      }
    });

    it("Antigravity compares an allow under '*' as a command", async () => {
      const content = await generate({
        generator: AntigravityCliPermissions,
        permission: { "*": { "git push": "ask", "git push:*": "allow" } },
        global: true,
      });
      expect(JSON.parse(content).permissions.allow ?? []).toEqual([]);
    });

    it("Codewhale compares paths literally, but not with an all-tools rule", async () => {
      const readAllow = 'path = "zz"';
      const own = await generate({
        generator: CodewhalePermissions,
        permission: { read: { "zz:*": "deny", zz: "allow" } },
        global: true,
      });
      expect(own).toContain(readAllow);
      const allTools = await generate({
        generator: CodewhalePermissions,
        permission: { "*": { "zz:*": "deny" }, read: { zz: "allow" } },
        global: true,
      });
      expect(allTools).not.toContain(readAllow);
      const command = await generate({
        generator: CodewhalePermissions,
        permission: { bash: { "* zz:*": "ask", "git zz": "allow" } },
        global: true,
      });
      expect(command).not.toContain('action = "allow"');
    });

    it("DeepCode reads a rule restated from '*' the same way when it orders the key", async () => {
      const allows = async (permission: PermissionsConfig["permission"]) =>
        (await generate({ generator: DeepcodePermissions, permission })).includes('"allow"');
      expect(await allows({ bash: { "*:*": "ask", foo: "allow" } })).toBe(false);
      expect(await allows({ "*": { "*:*": "ask" }, read: { foo: "allow" } })).toBe(false);
      expect(await allows({ mcp__sh__run: { "*:*": "ask", foo: "allow" } })).toBe(false);
      expect(await allows({ read: { "*:*": "ask", foo: "allow" } })).toBe(true);
    });
  });

  describe("a '*' deny or ask withholds the allows it covers in every category", () => {
    const envDeny: PermissionsConfig["permission"] = {
      "*": { ".env": "deny" },
      read: { "*": "allow" },
      edit: { "*": "allow" },
    };

    it.each([
      ["Reasonix", ReasonixPermissions, false],
      ["Qwen Code", QwencodePermissions, false],
      ["Devin", DevinPermissions, false],
      ["Antigravity CLI", AntigravityCliPermissions, true],
      ["Antigravity IDE", AntigravityIdePermissions, false],
    ] as const)(
      "%s writes no catch-all allow and keeps the *(...) entry main wrote",
      async (_, generator, global) => {
        const content = await generate({ generator, permission: envDeny, global });
        expect(content).toContain("*(.env)");
        expect(content).not.toMatch(/"(Read|read_file|Edit|write_file|Write)"/);
      },
    );

    it("Reasonix and Qwen Code honor a '*' command deny on bash", async () => {
      for (const generator of [ReasonixPermissions, QwencodePermissions]) {
        const content = await generate({
          generator,
          permission: { "*": { "rm *": "deny" }, bash: { "*": "allow" } },
        });
        expect(content).toContain("Bash(rm *)");
        expect(content).not.toMatch(/"Bash"/);
        expect(content).toContain("*(rm *)");
      }
    });

    it("Kimi Code honors a '*' command deny on bash", async () => {
      const content = await generate({
        generator: KimiCodePermissions,
        permission: { "*": { "rm *": "deny" }, bash: { "*": "allow" } },
        global: true,
      });
      expect(content).toContain('pattern = "Bash(rm *)"');
      expect(content).not.toContain('decision = "allow"');
    });

    it.each([
      ["CodeBuddy", CodebuddyPermissions, "Read(.env)"],
      ["Qoder", QoderPermissions, "Read(.env)"],
      ["Command Code", CommandcodePermissions, "Read(.env)"],
      ["Letta Code", LettacodePermissions, "Read(.env)"],
      ["Qwen Code", QwencodePermissions, "Read(.env)"],
    ] as const)(
      "%s restates a '*' path deny as a read rule when the config has no read category",
      async (_, generator, rule) => {
        const content = await generate({
          generator,
          permission: { "*": { ".env": "deny" }, bash: { ls: "allow" } },
        });
        const json = JSON.parse(content);
        expect(json.permissions.deny).toContain(rule);
      },
    );

    it.each([
      ["CodeBuddy", CodebuddyPermissions, ".codebuddy"],
      ["Qoder", QoderPermissions, ".qoder"],
      ["Command Code", CommandcodePermissions, ".commandcode"],
      ["Letta Code", LettacodePermissions, ".letta"],
      ["Qwen Code", QwencodePermissions, ".qwen"],
    ] as const)(
      "%s keeps the existing read entries of a category it only restates into",
      async (_, generator, dir) => {
        await writeFileContent(
          join(testDir, dir, "settings.json"),
          JSON.stringify({
            permissions: { deny: ["Read(secrets/**)"], allow: ["Read(docs/**)"] },
          }),
        );
        const content = await generate({
          generator,
          permission: { "*": { ".env": "deny" }, bash: { ls: "allow" } },
        });
        const json = JSON.parse(content);
        expect(json.permissions.deny).toEqual(
          expect.arrayContaining(["Read(secrets/**)", "Read(.env)"]),
        );
        expect(json.permissions.allow).toEqual(expect.arrayContaining(["Read(docs/**)"]));
      },
    );

    it("Vibe writes a '*' catch-all deny into read even when the config has no read category", async () => {
      const content = await generate({
        generator: VibePermissions,
        permission: { "*": { "*": "deny" }, bash: { ls: "allow" } },
      });
      expect(content).toMatch(/\[tools\.read_file\]\npermission = "never"/);
    });

    it("OpenCode V2 moves an integer-like deny after the looser rule instead of respelling it", async () => {
      const content = await generate({
        generator: OpencodePermissions,
        permission: { bash: { "8080": "deny", "*": "allow" } },
      });
      const rules = JSON.parse(content).permissions as Array<Record<string, string>>;
      expect(rules).toEqual([
        { action: "shell", resource: "*", effect: "allow" },
        { action: "shell", resource: "8080", effect: "deny" },
      ]);
    });

    it("Vibe writes a '*' catch-all deny into a category whose allows it withholds", async () => {
      const content = await generate({
        generator: VibePermissions,
        permission: { "*": { "*": "deny" }, read: { "src/**": "allow" } },
      });
      expect(content).toContain('permission = "never"');
      expect(content).not.toContain("src/**");
    });

    it("Junie and Pool withhold the read allow", async () => {
      const junie = await generate({
        generator: JuniePermissions,
        permission: envDeny,
        global: true,
      });
      expect(junie).not.toContain('"allow"');
      const pool = await generate({
        generator: PoolPermissions,
        permission: { "*": { "secrets/**": "deny" }, read: { "**": "allow" } },
      });
      expect(pool).not.toContain("**");
    });

    it("Copilot CLI withholds the allowedUrls catch-all", async () => {
      const content = await generate({
        generator: CopilotcliPermissions,
        permission: { "*": { "https://evil.example/*": "deny" }, webfetch: { "*": "allow" } },
        global: true,
      });
      expect(content).not.toContain("allowedUrls");
    });

    it("OpenCode restates the '*' deny after the read allow that would override it", async () => {
      const content = await generate({
        generator: OpencodePermissions,
        permission: { "*": { ".env": "deny" }, read: { "*": "allow" } },
      });
      const rules = JSON.parse(content).permissions as Array<Record<string, string>>;
      expect(rules.at(-1)).toEqual({ action: "read", resource: ".env", effect: "deny" });
    });

    const openCodeReadRules = async (
      permission: PermissionsConfig["permission"],
    ): Promise<Array<[string, string]>> => {
      const content = await generate({ generator: OpencodePermissions, permission });
      return (JSON.parse(content).permissions as Array<Record<string, string>>)
        .filter(({ action }) => action === "read")
        .map(({ resource, effect }) => [resource ?? "", effect ?? ""]);
    };

    it("OpenCode never restates a '*' ask after an overlapping deny", async () => {
      expect(
        await openCodeReadRules({
          "*": { ".env": "ask" },
          read: { "*": "allow", ".env*": "deny" },
        }),
      ).toEqual([
        ["*", "allow"],
        [".env", "ask"],
        [".env*", "deny"],
      ]);
    });

    it("OpenCode restates a '*' deny after an overlapping ask, not only an allow", async () => {
      expect(await openCodeReadRules({ "*": { ".env": "deny" }, read: { "*": "ask" } })).toEqual([
        ["*", "ask"],
        [".env", "deny"],
      ]);
    });

    it("OpenCode restates a '*' ask as a deny under a key whose own catch-all denies", async () => {
      expect(
        await openCodeReadRules({
          "*": { ".env": "ask" },
          read: { "*": "deny", "*.env": "allow" },
        }),
      ).toEqual([
        ["*", "deny"],
        ["*.env", "allow"],
        [".env", "deny"],
      ]);
    });

    it("OpenCode restates a '*' deny that a restated '*' ask overlaps", async () => {
      expect(
        await openCodeReadRules({
          "*": { "src/secret": "deny", "src/*": "ask" },
          read: { "*.ts": "allow" },
        }),
      ).toEqual([
        ["*.ts", "allow"],
        ["src/*", "ask"],
        ["src/secret", "deny"],
      ]);
    });

    it("Antigravity reads '**/' as zero or more directories on either side", async () => {
      const cases: PermissionsConfig["permission"][] = [
        { "*": { "**/.env": "deny" }, read: { ".env": "allow" } },
        { "*": { ".env": "deny" }, read: { "**/*": "allow" } },
      ];
      for (const permission of cases) {
        const content = await generate({
          generator: AntigravityCliPermissions,
          permission,
          global: true,
        });
        expect(content).not.toContain("read_file");
      }
    });

    it("Vibe writes a withheld read_file catch-all as ask and the '*' deny into its denylist", async () => {
      const content = await generate({ generator: VibePermissions, permission: envDeny });
      expect(content).not.toContain('"always"');
      expect(content).toContain('[tools.read_file]\npermission = "ask"\ndenylist = [ ".env" ]');
    });

    it("Vibe replaces a stale always and allowlist entry left by the withheld allow", async () => {
      await writeFileContent(
        join(testDir, ".vibe", "config.toml"),
        '[tools.read_file]\npermission = "always"\nallowlist = ["src/**"]\n',
      );
      const catchAll = await generate({ generator: VibePermissions, permission: envDeny });
      expect(catchAll).not.toContain('"always"');
      await writeFileContent(
        join(testDir, ".vibe", "config.toml"),
        '[tools.read_file]\npermission = "always"\nallowlist = ["src/**"]\n',
      );
      const pattern = await generate({
        generator: VibePermissions,
        permission: { "*": { "**/.env": "deny" }, read: { "src/**": "allow" } },
      });
      expect(pattern).not.toContain('"always"');
      // The withheld `src/**` is gone and the allowlist grants nothing. The key
      // itself stays as `[]`: the file already set `allowlist`, which replaces
      // Vibe's default auto-allows, and dropping it would bring them back.
      expect(pattern).not.toContain("src/**");
      expect(pattern).toContain(
        '[tools.read_file]\npermission = "ask"\nallowlist = []\ndenylist = [ "**/.env" ]',
      );
    });

    it("Kilo restates the '*' deny after the read allow that would override it", async () => {
      const content = await generate({
        generator: KiloPermissions,
        permission: { "*": { "**/.env": "deny" }, read: { "*": "allow" } },
      });
      const read = Object.entries(JSON.parse(content).permission.read as Record<string, string>);
      expect(read.at(-1)).toEqual(["**/.env", "deny"]);
    });

    it("OpenCode moves an own deny that absorbs a '*' ask below the allow after it", async () => {
      expect(
        await openCodeReadRules({
          "*": { ".env": "ask" },
          read: { ".env": "deny", "*": "allow" },
        }),
      ).toEqual([
        ["*", "allow"],
        [".env", "deny"],
      ]);
    });

    it("OpenCode reads a trailing ' *' as optional when restating", async () => {
      expect(
        await openCodeReadRules({
          "*": { secrets: "ask" },
          read: { "*": "allow", "secrets *": "deny" },
        }),
      ).toEqual([
        ["*", "allow"],
        ["secrets", "ask"],
        ["secrets *", "deny"],
      ]);
    });

    it.each([
      { read: { ".": "allow", "./**": "allow", "**/.env": "deny" } },
      { "*": { "**/.env": "deny" }, read: { src: "allow" } },
      { bash: { "git push": "allow", "* --force": "deny" } },
      { webfetch: { localhost: "allow", "http://localhost:*/*": "deny" } },
      { webfetch: { "https://Evil.com/x": "allow", "*evil*": "deny" } },
    ] as PermissionsConfig["permission"][])(
      "Antigravity compares what the emitted target grants: %j",
      async (permission) => {
        const content = await generate({
          generator: AntigravityCliPermissions,
          permission,
          global: true,
        });
        expect(JSON.parse(content).permissions.allow).toBeUndefined();
      },
    );

    it("Antigravity still writes allows no restriction covers", async () => {
      const content = await generate({
        generator: AntigravityCliPermissions,
        permission: { read: { src: "allow" }, bash: { "git status": "allow" } },
        global: true,
      });
      expect(JSON.parse(content).permissions.allow).toEqual([
        "command(git status)",
        "read_file(src)",
      ]);
    });

    it("Codex CLI and TRAE withhold a host allow a URL-path restriction covers", async () => {
      for (const permission of [
        {
          "*": { "https://upload.example.com/*": "deny" },
          webfetch: { "upload.example.com": "allow" },
        },
        { webfetch: { "example.com": "allow", "https://example.com/upload/*": "ask" } },
      ] as PermissionsConfig["permission"][]) {
        const codex = await generate({ generator: CodexcliPermissions, permission });
        expect(codex).not.toMatch(/example\.com" = "allow"/);
        const trae = await generate({ generator: TraePermissions, permission, global: true });
        expect(trae).not.toContain('"allow": [');
      }
    });

    it("Codex CLI writes a '*' path deny into its filesystem rules", async () => {
      const content = await generate({
        generator: CodexcliPermissions,
        permission: {
          "*": { "**/.env": "deny", "git push *": "deny" },
          edit: { "src/**": "allow" },
        },
      });
      expect(content).toContain('"**/.env" = "deny"');
      expect(content).not.toContain("git push");
    });

    it("Copilot (VS Code) writes the '*' restrictions as false entries", async () => {
      const content = await generate({
        generator: CopilotPermissions,
        permission: {
          "*": { "**/.env": "deny", "rm *": "deny" },
          edit: { "*": "allow" },
          bash: { "*": "allow" },
        },
      });
      const settings = JSON.parse(content) as Record<string, Record<string, boolean>>;
      // `**/.env` is written as a `false` entry; `rm *` cannot be, so it
      // withholds the `true` catch-all it overlaps.
      expect(Object.entries(settings["chat.tools.edits.autoApprove"] ?? {})).toEqual([
        ["**/.env", false],
      ]);
      expect(settings["chat.tools.terminal.autoApprove"]?.["rm *"]).toBe(false);
      expect(settings["chat.tools.terminal.autoApprove"]?.["*"]).toBeUndefined();
    });

    it("TRAE and Codex CLI withhold the network allow a '*' restriction covers", async () => {
      const permission: PermissionsConfig["permission"] = {
        "*": { "upload.example.com": "ask" },
        webfetch: { "*.example.com": "allow" },
      };
      const trae = await generate({ generator: TraePermissions, permission, global: true });
      expect(trae).not.toContain("*.example.com");
      const codex = await generate({ generator: CodexcliPermissions, permission });
      expect(codex).not.toContain("*.example.com");
    });

    it("Crush keeps the covered tools out of allowed_tools", async () => {
      const content = await generate({ generator: CrushPermissions, permission: envDeny });
      expect(content).not.toContain("allowed_tools");
    });

    it.each([
      ["Continue", ContinuePermissions, true],
      ["Grok Build", GrokbuildPermissions, false],
      ["Kiro permissions.yaml", KiroCapabilityPermissions, true],
    ] as const)("%s writes no allow for the covered categories", async (_, generator, global) => {
      const baseline = await generate({
        generator,
        permission: { read: { "*": "allow" }, edit: { "*": "allow" } },
        global,
      });
      expect(baseline).toMatch(/Read|fs_read/);
      const content = await generate({ generator, permission: envDeny, global });
      expect(content).not.toMatch(/Read|Edit|fs_read|fs_write/);
    });

    it.each([
      ["CodeBuddy", CodebuddyPermissions, "ask"],
      ["Qoder", QoderPermissions, "ask"],
      ["Command Code", CommandcodePermissions, "ask"],
      ["Letta Code", LettacodePermissions, "alwaysAsk"],
      ["Qwen Code", QwencodePermissions, "ask"],
    ] as const)(
      "%s writes the '*' path deny and ask as Read rules instead of falling back to its default",
      async (_, generator, askKey) => {
        const content = await generate({
          generator,
          permission: { "*": { ".env": "deny", "secrets/**": "ask" }, read: { "*": "allow" } },
        });
        const lists = JSON.parse(content).permissions as Record<string, string[]>;
        expect(lists.deny).toContain("Read(.env)");
        expect(lists[askKey]).toContain("Read(secrets/**)");
        expect(lists.allow ?? []).not.toContain("Read");
      },
    );

    it("Codex CLI keeps a host allow that only unrelated restrictions sit beside", async () => {
      for (const permission of [
        { "*": { "rm -rf *": "deny", ".env": "deny" }, webfetch: { "github.com": "allow" } },
        { webfetch: { "github.com": "allow", "example.org/private/*": "ask" } },
        { webfetch: { "*.github.com:443": "allow", "example.com": "ask" } },
      ] as PermissionsConfig["permission"][]) {
        const codex = await generate({ generator: CodexcliPermissions, permission });
        expect(codex).toMatch(/github\.com(:443)?" = "allow"/);
      }
    });

    it("compares a pathless restriction as every URL on its host", async () => {
      for (const permission of [
        { "*": { "evil.example": "deny" }, webfetch: { "https://evil.example/*": "allow" } },
        { webfetch: { "https://*.github.com/*": "allow", "gist.github.com": "ask" } },
      ] as PermissionsConfig["permission"][]) {
        const codex = await generate({ generator: CodexcliPermissions, permission });
        expect(codex).not.toContain('= "allow"');
        const trae = await generate({ generator: TraePermissions, permission, global: true });
        expect(trae).not.toContain('"allow": [');
      }
    });

    it("Codex CLI denies a narrower write allow a '*' ask covers, like a direct read ask", async () => {
      const covered = await generate({
        generator: CodexcliPermissions,
        permission: { "*": { "docs/**": "ask" }, edit: { "docs/x.md": "allow" } },
      });
      expect(covered).toContain('"docs/x.md" = "deny"');
      const readable = await generate({
        generator: CodexcliPermissions,
        permission: { "*": { "secret/**": "ask" }, read: { "*": "allow" } },
      });
      expect(readable).toContain('"secret/**" = "deny"');
      const catchAll = await generate({
        generator: CodexcliPermissions,
        permission: { "*": { "*": "deny" }, edit: { "src/**": "allow" } },
      });
      expect(catchAll).not.toContain('"src/**" = "write"');
    });

    it("Copilot (VS Code) writes a '*' catch-all restriction where it wins", async () => {
      const content = await generate({
        generator: CopilotPermissions,
        permission: {
          "*": { "*": "deny" },
          edit: { "src/**": "allow", "*": "allow" },
          webfetch: { "*": "allow" },
        },
      });
      const settings = JSON.parse(content) as Record<string, Record<string, boolean>>;
      expect(Object.entries(settings["chat.tools.edits.autoApprove"] ?? {}).at(-1)).toEqual([
        "*",
        false,
      ]);
      expect(Object.entries(settings["chat.tools.urls.autoApprove"] ?? {})[0]).toEqual([
        "*",
        false,
      ]);
    });

    it("Copilot (VS Code) restates a URL lowercased and without its scheme", async () => {
      const content = await generate({
        generator: CopilotPermissions,
        permission: {
          "*": { "HTTPS://Evil.example/*": "deny" },
          webfetch: { "good.example": "allow" },
        },
      });
      const settings = JSON.parse(content) as Record<string, Record<string, boolean>>;
      expect(settings["chat.tools.urls.autoApprove"]).toEqual({
        "evil.example/*": false,
        "good.example": true,
      });
    });

    it("Copilot (VS Code) keeps the path case when restating into the urls map", async () => {
      const content = await generate({
        generator: CopilotPermissions,
        permission: {
          "*": { "Example.com/Admin/*": "deny" },
          webfetch: { "https://example.com/Admin/x": "allow" },
        },
      });
      const urls = JSON.parse(content)["chat.tools.urls.autoApprove"] as Record<string, boolean>;
      expect(urls["example.com/Admin/*"]).toBe(false);
      expect(Object.keys(urls)[0]).toBe("example.com/Admin/*");
    });

    it("Vibe retires web_fetch allowlist URLs a webfetch deny covers", async () => {
      await writeFileContent(
        join(testDir, ".vibe", "config.toml"),
        '[tools.web_fetch]\nallowlist = ["https://evil.com/x", "https://good.com/x"]\n',
      );
      const content = await generate({
        generator: VibePermissions,
        permission: { webfetch: { "evil.com": "deny" } },
      });
      // The covered entry is retired; the other one stays.
      expect(content).toMatch(/^allowlist = \[ "https:\/\/good\.com\/x" \]$/m);
      expect(content).toContain('denied_domains = [ "evil.com" ]');
    });

    it("Vibe writes a withheld catch-all as never under a '*' catch-all deny", async () => {
      const content = await generate({
        generator: VibePermissions,
        permission: { "*": { "*": "deny" }, read: { "*": "allow" } },
      });
      expect(content).toContain('permission = "never"');
      expect(content).not.toContain('permission = "ask"');
    });

    it("Vibe retires on-disk allowlist entries a current restriction covers", async () => {
      await writeFileContent(
        join(testDir, ".vibe", "config.toml"),
        '[tools.bash]\nallowlist = ["git push *", "git *", "ls"]\n',
      );
      const content = await generate({
        generator: VibePermissions,
        permission: { bash: { "git push *": "ask" } },
      });
      expect(content).toContain('allowlist = [ "ls" ]');
    });

    it("AugmentCode falls back to ask-user when the shadowing '*' restriction is only an ask", async () => {
      const content = await generate({
        generator: AugmentcodePermissions,
        permission: { "*": { ".env": "ask" }, read: { "*": "allow" } },
      });
      const entries = JSON.parse(content).toolPermissions as Array<{
        toolName: string;
        permission: { type: string };
      }>;
      expect(entries.find(({ toolName }) => toolName === "view")?.permission.type).toBe("ask-user");
    });

    it("AugmentCode gives a tool whose allows were all withheld the blanket '*' fallback", async () => {
      const content = await generate({ generator: AugmentcodePermissions, permission: envDeny });
      const entries = JSON.parse(content).toolPermissions as Array<{
        toolName: string;
        permission: { type: string };
      }>;
      expect(entries.find(({ toolName }) => toolName === "view")?.permission.type).toBe("deny");
      expect(entries.some(({ permission }) => permission.type === "allow")).toBe(false);
    });
  });

  it("Takt derives readonly from an ask in a file category", async () => {
    const content = await generate({
      generator: TaktPermissions,
      permission: { edit: { "*": "allow", ".env": "ask" }, bash: { "*": "allow" } },
    });
    expect(content).toContain("default_permission_mode: readonly");
  });

  it("Junie writes every ask ahead of every allow in a group", async () => {
    const content = await generate({
      generator: JuniePermissions,
      permission: { edit: { "*": "allow" }, write: { ".env": "deny" } },
      global: true,
    });
    const rules = JSON.parse(content).rules.fileEditing.rules as Array<{ action: string }>;
    expect(rules.map(({ action }) => action)).toEqual(["ask", "allow"]);
  });

  it("an MCP tool's skipped restriction leaves other MCP tools' allows alone", async () => {
    const cursor = await generate({
      generator: CursorPermissions,
      permission: { mcp__a__x: { "*": "ask" }, mcp__b__y: { "*": "allow" } },
    });
    expect(cursor).toContain("b:y");
    const antigravity = await generate({
      generator: AntigravityCliPermissions,
      permission: { mcp__a__x: { "owner:foo": "ask" }, mcp__b__y: { "*": "allow" } },
      global: true,
    });
    expect(antigravity).toContain("b/y");
  });

  it("Antigravity withholds the catch-all allow a skipped glob deny covers", async () => {
    const content = await generate({
      generator: AntigravityCliPermissions,
      permission: { read: { "*": "allow", "**/.env": "deny" } },
      global: true,
    });
    expect(content).not.toContain("read_file");
  });
});
