import { join } from "node:path";

import * as smolToml from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, getHomeDirectory, writeFileContent } from "../../utils/file.js";
import { fallbackLogger } from "../../utils/logger.js";
import { CodexcliPermissions, createCodexcliBashRulesFile } from "./codexcli-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

vi.mock("../../utils/file.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/file.js")>()),
  getHomeDirectory: vi.fn(),
}));

type ParsedToml = Record<string, any>;

const parseWorkspaceRoots = (fileContent: string): Record<string, unknown> => {
  const parsed = smolToml.parse(fileContent) as ParsedToml;
  return parsed.permissions?.rulesync?.filesystem?.[":workspace_roots"] ?? {};
};

describe("CodexcliPermissions", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    // The network-proxy check reads the user config under a project one.
    vi.mocked(getHomeDirectory).mockReturnValue(join(testDir, "home"));
    // Pin a non-Windows platform so the Windows-only deny warning does not
    // leak into the other tests' warning assertions on a Windows machine.
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  describe("Windows filesystem deny warning", () => {
    const generate = async ({
      platform,
      permission,
      codexcli,
    }: {
      platform: NodeJS.Platform;
      permission: Record<string, Record<string, string>>;
      codexcli?: Record<string, unknown>;
    }) => {
      vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      const logger = createMockLogger();
      await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: JSON.stringify({ permission, ...(codexcli ? { codexcli } : {}) }),
        }),
        logger,
      });
      return logger.warn.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes("openai/codex#53537"));
    };

    it("should warn once on Windows, naming every denied path", async () => {
      const warnings = await generate({
        platform: "win32",
        permission: { read: { ".env": "deny", "/secrets/**": "deny", "src/**": "allow" } },
      });

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('".env"');
      expect(warnings[0]).toContain('"/secrets/**"');
      expect(warnings[0]).not.toContain('"src/**"');
    });

    it("should not warn on Windows without a filesystem deny", async () => {
      const warnings = await generate({
        platform: "win32",
        permission: { read: { "src/**": "allow" }, webfetch: { "example.com": "deny" } },
      });

      expect(warnings).toHaveLength(0);
    });

    it("should warn on Windows for a direct :workspace_roots deny", async () => {
      const warnings = await generate({
        platform: "win32",
        permission: { read: { ":workspace_roots": "deny" } },
      });

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('":workspace_roots"');
    });

    it("should summarize past ten denied paths", async () => {
      const warnings = await generate({
        platform: "win32",
        permission: {
          read: Object.fromEntries(
            Array.from({ length: 12 }, (_, index) => [`/secret${index}/**`, "deny"]),
          ),
        },
      });

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("and 2 more");
      expect(warnings[0]).not.toContain('"/secret11/**"');
    });

    it("should not warn on Windows under :danger-full-access", async () => {
      const warnings = await generate({
        platform: "win32",
        permission: { read: { ".env": "deny" } },
        codexcli: { base_permission_profile: ":danger-full-access" },
      });

      expect(warnings).toHaveLength(0);
    });

    it("should warn on Windows for a path ask, which is written as a deny", async () => {
      const warnings = await generate({
        platform: "win32",
        permission: { read: { "/data/asked/**": "ask" } },
      });

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('"/data/asked/**"');
      expect(warnings[0]).toContain('a path "ask"');
    });

    it("should warn on Windows for a deny from the all-tools '*' category", async () => {
      const warnings = await generate({
        platform: "win32",
        // The '*' rule is restated only when a filesystem category is stated.
        permission: { "*": { ".env": "deny" }, edit: { "src/**": "allow" } },
      });

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('".env"');
      expect(warnings[0]).toContain('the all-tools "*" category');
    });

    it.each(["sandbox_mode", "sandbox_workspace_write"])(
      "should not warn on Windows when the legacy %s override disables the profile",
      async (key) => {
        const warnings = await generate({
          platform: "win32",
          permission: { read: { ".env": "deny" } },
          codexcli: {
            [key]: key === "sandbox_mode" ? "workspace-write" : { network_access: false },
          },
        });

        expect(warnings).toHaveLength(0);
      },
    );

    it.each<NodeJS.Platform>(["linux", "darwin"])("should not warn on %s", async (platform) => {
      const warnings = await generate({ platform, permission: { read: { ".env": "deny" } } });

      expect(warnings).toHaveLength(0);
    });
  });

  it("should convert rulesync permissions to Codex CLI config.toml profile", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: { "/workspace/project/**": "allow", "/workspace/project/.env": "deny" },
          write: { "/workspace/project/src/**": "allow" },
          webfetch: { "github.com": "allow", "example.com": "deny" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('default_permissions = "rulesync"');
    expect(fileContent).toContain("[permissions.rulesync.filesystem]");
    expect(fileContent).toContain('"/workspace/project/**" = "read"');
    expect(fileContent).toContain('"/workspace/project/.env" = "deny"');
    expect(fileContent).toContain('"/workspace/project/src/**" = "write"');
    expect(fileContent).toContain("[permissions.rulesync.network]");
    expect(fileContent).toContain("enabled = true");
    expect(fileContent).toContain("[permissions.rulesync.network.domains]");
    expect(fileContent).toContain('"github.com" = "allow"');
    expect(fileContent).toContain('"example.com" = "deny"');
  });

  it("should merge per-path rules across read/edit/write categories instead of last-category-wins", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: {
            "/data/readable/**": "allow",
            "/data/full/**": "allow",
            "/data/blocked/**": "deny",
            "/data/asked/**": "allow",
          },
          write: {
            // read allow + write deny → "read" (this was the last-wins bug).
            "/data/readable/**": "deny",
            // read allow + write allow → "write".
            "/data/full/**": "allow",
            // read deny + write allow → contradiction, warn + "deny".
            "/data/blocked/**": "allow",
            // read allow + write ask → "read" (ask is approximated as read-only).
            "/data/asked/**": "ask",
          },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('"/data/readable/**" = "read"');
    expect(fileContent).toContain('"/data/full/**" = "write"');
    expect(fileContent).toContain('"/data/blocked/**" = "deny"');
    expect(fileContent).toContain('"/data/asked/**" = "read"');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Codex CLI cannot express "writable but not readable"'),
    );
    // An explicit `read: allow` already asks for Codex's "read" level, so the
    // write-side deny → read warning is reserved for an unspecified read side.
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("maps a write-side deny to read-only access"),
    );
  });

  it("should collapse edit and write for the same path with the more restrictive action winning", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          edit: { "/data/mixed/**": "allow", "/data/open/**": "allow" },
          write: { "/data/mixed/**": "deny" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('"/data/mixed/**" = "read"');
    expect(fileContent).toContain('"/data/open/**" = "write"');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("maps a write-side deny to read-only access"),
    );
  });

  it("should preserve read access when an edit rule asks for write approval", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          edit: { ".rulesync/**": "ask" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('".rulesync/**" = "read"');
    expect(fileContent).not.toContain('".rulesync/**" = "deny"');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Codex CLI cannot express "ask" for filesystem write permissions'),
    );
  });

  it("should not warn about an ask rule masked by a read denial", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: { ".rulesync/**": "deny" },
          edit: { ".rulesync/**": "ask" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    expect(codexPermissions.getFileContent()).toContain('".rulesync/**" = "deny"');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should emit deny for an unsupported glob when a write-side deny restricts it", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: { "lib/types/src/transport/*.ts": "allow" },
          edit: { "lib/types/src/transport/*.ts": "deny" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    // The `edit: deny` (not the read glob) triggers the downgrade: Codex accepts
    // only `deny` for non-trailing globs, and restrictive wins. This is the one
    // path where an explicit `read: allow` is dropped to `deny`.
    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('"lib/types/src/transport/*.ts" = "deny"');
    expect(fileContent).not.toContain('"lib/types/src/transport/*.ts" = "read"');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("only supports deny access for non-trailing filesystem globs"),
    );
    // The deny → read warning must not fire on top of the glob downgrade.
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("should deny a write-side-only restriction covered by a broader read deny", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: { "/home/me/.ssh/**": "deny", "secrets/**": "ask" },
          write: { "/home/me/.ssh/id_rsa": "deny", "/home/me/.ssh/**": "deny" },
          edit: { "secrets/**": "deny", "secrets/nested/**": "ask", secrets: "deny" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    // Codex resolves the most specific path, so a `"read"` entry here would
    // re-open reads that the ancestor `read: deny` / `read: ask` forbids.
    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('"/home/me/.ssh/**" = "deny"');
    expect(fileContent).toContain('"/home/me/.ssh/id_rsa" = "deny"');
    expect(fileContent).not.toContain('"/home/me/.ssh/id_rsa" = "read"');
    const workspaceRoots = parseWorkspaceRoots(fileContent);
    expect(workspaceRoots["secrets/**"]).toBe("deny");
    expect(workspaceRoots["secrets/nested/**"]).toBe("deny");
    expect(workspaceRoots["secrets"]).toBe("deny");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should deny write-side-only restrictions when :root is read-denied", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: { ":root": "deny" },
          edit: { "/etc/hosts": "deny", "~/.bashrc": "ask" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('"/etc/hosts" = "deny"');
    expect(fileContent).toContain('"~/.bashrc" = "deny"');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should keep read-only access for a write-side-only restriction without a covering read deny", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          // Neither a sibling subtree nor a name-prefix match covers the key.
          read: { "/home/me/.ssh-backup/**": "deny", "/home/me/.aws/**": "allow" },
          write: { "/home/me/.ssh/id_rsa": "deny", "/home/me/.aws/credentials": "deny" },
          edit: { "~/**": "ask" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('"/home/me/.ssh/id_rsa" = "read"');
    expect(fileContent).toContain('"/home/me/.aws/credentials" = "read"');
    expect(fileContent).toContain('"~/**" = "read"');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'maps a write-side deny to read-only access: pattern "/home/me/.ssh/id_rsa"',
      ),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'cannot express "ask" for filesystem write permissions: pattern "~/**"',
      ),
    );
  });

  it("should skip Windows device paths that would land in the :workspace_roots table", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: {
            "\\\\?\\C:\\proj\\docs": "allow",
            "\\\\.\\C:\\proj\\secret": "deny",
          },
          edit: { "\\\\.\\UNC\\server\\share\\notes": "deny" },
        },
        codexcli: { git_write_rules: false },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    // On a non-Windows host a device path is not absolute and would be nested
    // under `:workspace_roots`, where Codex rejects it (Windows path
    // convention) or treats it as a meaningless literal name (POSIX), so no
    // entry is emitted for it — not even a deny.
    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).not.toContain("C:\\\\proj");
    expect(fileContent).not.toContain("UNC");
    expect(logger.warn).toHaveBeenCalledTimes(3);
    for (const pattern of [
      "\\\\?\\C:\\proj\\docs",
      "\\\\.\\C:\\proj\\secret",
      "\\\\.\\UNC\\server\\share\\notes",
    ]) {
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `filesystem entry for Windows device path ${JSON.stringify(pattern)}`,
        ),
      );
    }
    // The warning must make clear that even a deny is dropped and the path is
    // left unprotected.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /Windows device path "\\\\\\\\\.\\\\C:\\\\proj\\\\secret".*the rule is dropped entirely — even a deny — and the path is NOT protected/,
      ),
    );
  });

  it("should skip \\\\.\\ device-path read and write grants", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: { "\\\\.\\C:\\proj\\docs": "allow", "\\\\.\\C:\\proj\\src": "allow" },
          write: { "\\\\.\\C:\\proj\\src": "allow", "\\\\.\\C:\\proj\\out": "allow" },
        },
        codexcli: { git_write_rules: false },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).not.toContain("C:\\\\proj");
    expect(fileContent).not.toContain('= "write"');
    expect(parseWorkspaceRoots(fileContent)).toEqual({});
    expect(logger.warn).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Skipping Codex CLI read filesystem entry for Windows device path "\\\\\\\\.\\\\C:\\\\proj\\\\docs"',
      ),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Skipping Codex CLI write filesystem entry for Windows device path "\\\\\\\\.\\\\C:\\\\proj\\\\src"',
      ),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Skipping Codex CLI write filesystem entry for Windows device path "\\\\\\\\.\\\\C:\\\\proj\\\\out"',
      ),
    );
  });

  describe("grants on the file system root (#4449)", () => {
    type Permission = Record<string, Record<string, string>>;

    const generate = async (permission: Permission) => {
      const generated = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: JSON.stringify({ permission }),
        }),
      });
      const parsed = smolToml.parse(generated.getFileContent()) as ParsedToml;
      return { generated, filesystem: parsed.permissions.rulesync.filesystem as ParsedToml };
    };

    const importFilesystem = (filesystem: string) =>
      new CodexcliPermissions({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: `[permissions.rulesync.filesystem]\n${filesystem}\n`,
      })
        .toRulesyncPermissions()
        .getJson().permission;

    it.each([
      ["read", "read"],
      ["edit", "write"],
    ])("writes a %s allow on /** as :root", async (category, access) => {
      const { generated, filesystem } = await generate({
        [category]: { "/**": "allow", "C:/**": "allow" },
      });

      expect(filesystem).toMatchObject({ ":root": access, "C:/": access });
      for (const key of ["/", "/**", "C:/**"]) expect(filesystem).not.toHaveProperty(key);

      const imported = generated.toRulesyncPermissions().getJson().permission;
      expect(imported[category]).toEqual({ ":root": "allow", "C:/": "allow" });
      expect((await generate(imported as Permission)).filesystem).toEqual(filesystem);
    });

    it("writes a read-only /** as :root", async () => {
      const { filesystem } = await generate({ edit: { "/**": "deny" } });

      expect(filesystem[":root"]).toBe("read");
      expect(filesystem).not.toHaveProperty("/**");
    });

    // Codex would let the looser of two spellings win: write beats read.
    it.each([
      [{ "/": "deny", "/**": "allow" }, "read"],
      [{ "/**": "allow", "/": "deny" }, "read"],
      [{ "/**": "deny", "/": "allow" }, "read"],
      [{ ":root": "deny", "/**": "allow" }, "read"],
      [{ "/**": "deny", ":root": "allow" }, "read"],
      [{ "/": "allow", ":root": "allow", "/**": "allow" }, "write"],
    ])("merges the write rules %j into the stricter :root", async (edit, access) => {
      const { filesystem } = await generate({ edit: edit as Record<string, string> });

      expect(filesystem[":root"]).toBe(access);
      expect(filesystem).not.toHaveProperty("/");
      expect(filesystem).not.toHaveProperty("/**");
    });

    it.each([["/"], [":root"]])("keeps a read deny on %s over an allow on /**", async (denied) => {
      for (const read of [
        { [denied]: "deny", "/**": "allow" },
        { "/**": "allow", [denied]: "deny" },
      ]) {
        const { filesystem } = await generate({ read, edit: { "/**": "allow" } });

        expect(filesystem[":root"]).toBe("deny");
        expect(filesystem).not.toHaveProperty("/");
      }
    });

    it("keeps a drive deny over an allow on the whole drive", async () => {
      const { filesystem } = await generate({ read: { "C:/": "deny", "C:/**": "allow" } });

      expect(filesystem["C:/"]).toBe("deny");
      expect(filesystem).not.toHaveProperty("C:/**");
    });

    it("leaves / and :root as authored without a /** rule", async () => {
      const { filesystem } = await generate({ read: { "/": "allow", ":root": "deny" } });

      expect(filesystem).toMatchObject({ "/": "read", ":root": "deny" });
    });

    it("keeps a deny glob beside a grant on the root through import", async () => {
      const permission = importFilesystem(
        [
          '"C:/**" = "deny"',
          '"C:/" = "read"',
          '"/**" = "deny"',
          '"/" = "write"',
          '":root" = "write"',
        ].join("\n"),
      );

      expect(permission.read).toEqual({
        "C:/**": "deny",
        "C:/": "allow",
        "/**": "deny",
        "/": "allow",
        ":root": "allow",
      });
      expect(permission.edit).toEqual({
        "C:/**": "deny",
        "/**": "deny",
        "/": "allow",
        ":root": "allow",
      });
    });

    it.each([
      { read: { "C:/**": "deny", "C:/": "allow" } },
      { read: { "C:/": "allow", "C:/**": "deny" } },
      { read: { "/**": "deny", "/": "allow" }, edit: { "/": "allow" } },
      { read: { "/**": "deny", ":root": "allow" }, edit: { ":root": "allow" } },
    ] as Permission[])("keeps the deny of %j through a round trip", async (permission) => {
      const first = await generate(permission);
      const imported = first.generated.toRulesyncPermissions().getJson().permission as Permission;
      const second = await generate(imported);

      const denied = "C:/**" in permission["read"]! ? "C:/**" : "/**";
      expect(first.filesystem[denied]).toBe("deny");
      expect(second.filesystem).toEqual(first.filesystem);
    });

    it("keeps every deny on a folder as a glob, which wins over narrower allows", async () => {
      const { filesystem } = await generate({
        read: { "/**": "deny", "~/.ssh/**": "deny", "secrets/**": "deny", "/etc": "deny" },
      });

      expect(filesystem).toMatchObject({
        "/**": "deny",
        "~/.ssh/**": "deny",
        "/etc": "deny",
        ":workspace_roots": { "secrets/**": "deny" },
      });
      expect(filesystem).not.toHaveProperty("/");
    });

    it("replaces the /** grant an earlier generate wrote", async () => {
      await ensureDir(join(testDir, ".codex"));
      await writeFileContent(
        join(testDir, ".codex", "config.toml"),
        '[permissions.rulesync.filesystem]\n"/**" = "read"\n',
      );

      const { filesystem } = await generate({ read: { "/**": "allow" } });

      expect(filesystem[":root"]).toBe("read");
      expect(filesystem).not.toHaveProperty("/**");
    });

    it("imports each spelling of the root as it is", () => {
      expect(importFilesystem('"/**" = "read"').read).toEqual({ "/**": "allow" });
      expect(importFilesystem('"/" = "deny"').read).toEqual({ "/": "deny" });
      expect(importFilesystem('"/" = "read"').read).toEqual({ "/": "allow" });
      expect(importFilesystem('":root" = "read"').read).toEqual({ ":root": "allow" });
    });
  });

  describe("read-deny coverage and :workspace_roots preservation (#3152)", () => {
    const generate = async ({
      permission,
      logger,
      gitWriteRules = false,
    }: {
      permission: Record<string, Record<string, string>>;
      gitWriteRules?: boolean;
      logger: ReturnType<typeof createMockLogger>;
    }): Promise<string> => {
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission,
          ...(gitWriteRules ? {} : { codexcli: { git_write_rules: false } }),
        }),
      });
      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });
      return codexPermissions.getFileContent();
    };

    const importPermission = (fileContent: string) =>
      new CodexcliPermissions({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent,
      })
        .toRulesyncPermissions()
        .getJson().permission as Record<string, Record<string, string>>;

    it("preserves a direct :workspace_roots deny as the '.' entry when relative rules exist", async () => {
      const logger = createMockLogger();
      const fileContent = await generate({
        permission: { read: { ":workspace_roots": "deny" }, edit: { "src/a.ts": "deny" } },
        logger,
      });

      // Without the `"."` entry the workspace would fall back to the
      // `:workspace` baseline (read/write), and `"src/a.ts" = "read"` would
      // re-open a file under the denied workspace.
      expect(parseWorkspaceRoots(fileContent)).toEqual({ ".": "deny", "src/a.ts": "deny" });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('it is emitted as the "." entry of the ":workspace_roots" table'),
      );
    });

    it("preserves a direct :workspace_roots grant and keeps the more restrictive of it and an explicit '.' rule", async () => {
      const logger = createMockLogger();
      expect(
        parseWorkspaceRoots(
          await generate({
            permission: { write: { ":workspace_roots": "allow", "src/**": "deny" } },
            logger,
          }),
        ),
      ).toEqual({ ".": "write", "src/**": "read" });

      expect(
        parseWorkspaceRoots(
          await generate({
            permission: {
              read: { ":workspace_roots": "allow", ".": "deny" },
              edit: { "src/**": "deny" },
            },
            logger,
          }),
        ),
      ).toEqual({ ".": "deny", "src/**": "deny" });
    });

    it("imports the '.' entry of the :workspace_roots table as the portable '.' pattern", async () => {
      const logger = createMockLogger();
      const fileContent = await generate({
        permission: { read: { ":workspace_roots": "deny" }, edit: { "src/a.ts": "deny" } },
        logger,
      });

      const permission = importPermission(fileContent);

      // `.` is understood by every tool, while `:workspace_roots` is a
      // Codex-only special path; generation emits both as the same entry.
      expect(permission.read?.["."]).toBe("deny");
      expect(permission.edit?.["."]).toBe("deny");
      expect(permission.read?.[":workspace_roots"]).toBeUndefined();
      expect(permission.edit?.[":workspace_roots"]).toBeUndefined();
    });

    it("round-trips a '.' read deny without reopening .git via the default carve-out", async () => {
      const first = await generate({
        permission: { read: { ".": "deny" } },
        logger: createMockLogger(),
        gitWriteRules: true,
      });
      expect(parseWorkspaceRoots(first)).toEqual({ ".": "deny" });

      const permission = importPermission(first);
      expect(permission.read?.["."]).toBe("deny");
      expect(permission.read?.[":workspace_roots"]).toBeUndefined();

      const second = await generate({
        permission,
        logger: createMockLogger(),
        gitWriteRules: true,
      });
      expect(parseWorkspaceRoots(second)).toEqual(parseWorkspaceRoots(first));
    });

    it.each([
      [
        "a workspace-wide read deny with a narrower .git read allow",
        { read: { "**": "deny", ".git": "allow" } },
      ],
      [
        "a user-authored '.git/**' write rule under a workspace-wide read deny",
        { read: { "**": "deny", ".git/**": "allow" }, edit: { ".git/**": "allow" } },
      ],
    ])(
      "keeps the .git carve-out decision stable across generate -> import -> generate for %s",
      async (_, permission) => {
        const first = await generate({
          permission,
          logger: createMockLogger(),
          gitWriteRules: true,
        });
        const second = await generate({
          permission: importPermission(first),
          logger: createMockLogger(),
          gitWriteRules: true,
        });
        expect(parseWorkspaceRoots(second)).toEqual(parseWorkspaceRoots(first));
      },
    );

    it("treats '.' and './' as the same :workspace_roots slot", async () => {
      const logger = createMockLogger();
      const workspaceRoots = parseWorkspaceRoots(
        await generate({
          permission: {
            read: { ":workspace_roots": "deny", "./": "allow" },
            edit: { "src/a.ts": "deny" },
          },
          logger,
        }),
      );
      // Both collapse onto `"."` with the more restrictive access.
      expect(workspaceRoots).toEqual({ ".": "deny", "src/a.ts": "deny" });

      const both = parseWorkspaceRoots(
        await generate({
          permission: { read: { ".": "allow", "./": "deny" } },
          logger,
        }),
      );
      expect(both).toEqual({ ".": "deny" });

      // A lone `"./"` is emitted as `"."`: Codex rejects a leading `.`
      // segment in `:workspace_roots` subpaths and only special-cases `"."`.
      expect(
        parseWorkspaceRoots(await generate({ permission: { read: { "./": "deny" } }, logger })),
      ).toEqual({ ".": "deny" });
    });

    it("strips leading './' segments from :workspace_roots keys", async () => {
      const logger = createMockLogger();
      const fileContent = await generate({
        permission: {
          read: { "./src/**": "allow", "././docs": "deny", "./**": "deny" },
          edit: { "/abs/./x": "deny", "C:\\proj\\out": "deny" },
        },
        logger,
      });

      // `./**` is the whole workspace, emitted as `"."` (not the deny-only
      // bare glob `"**"`).
      expect(parseWorkspaceRoots(fileContent)).toEqual({
        "src/**": "read",
        docs: "deny",
        ".": "deny",
      });
      // Absolute and drive keys are never rewritten.
      const filesystem = (smolToml.parse(fileContent) as ParsedToml).permissions.rulesync
        .filesystem;
      expect(filesystem["/abs/./x"]).toBe("read");
      expect(filesystem["C:\\proj\\out"]).toBe("read");
    });

    it("emits './**' grants as the '.' entry instead of the deny-only '**' glob", async () => {
      const cases: Array<{ permission: Record<string, Record<string, string>>; access: string }> = [
        { permission: { read: { "./**": "allow" } }, access: "read" },
        { permission: { edit: { "./**": "deny" } }, access: "read" },
        { permission: { edit: { "./**": "allow" } }, access: "write" },
        {
          permission: { read: { "././**": "allow" }, write: { "./**": "allow" } },
          access: "write",
        },
      ];
      for (const { permission, access } of cases) {
        const logger = createMockLogger();
        const fileContent = await generate({ permission, logger });
        expect(parseWorkspaceRoots(fileContent)).toEqual({ ".": access });
        expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("glob"));
      }
    });

    it("merges read and write-side rules that differ only by a leading './'", async () => {
      const logger = createMockLogger();
      const fileContent = await generate({
        permission: { read: { "src/**": "allow" }, edit: { "./src/**": "allow" } },
        logger,
      });
      expect(parseWorkspaceRoots(fileContent)).toEqual({ "src/**": "write" });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("skips workspace-relative patterns Codex rejects instead of breaking the config", async () => {
      const logger = createMockLogger();
      const fileContent = await generate({
        permission: {
          read: { "src/../secret": "deny", ".//src": "deny", "../out/**": "deny" },
          edit: { "lib/a.ts": "deny" },
        },
        logger,
      });

      expect(parseWorkspaceRoots(fileContent)).toEqual({ "lib/a.ts": "read" });
      const filesystem = (smolToml.parse(fileContent) as ParsedToml).permissions.rulesync
        .filesystem;
      // `.//src` must never turn into the absolute `/src`.
      expect(filesystem["/src"]).toBeUndefined();
      for (const pattern of ["src/../secret", ".//src", "../out/**"]) {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `Skipping Codex CLI read filesystem entry for workspace-relative pattern "${pattern}"`,
          ),
        );
      }
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("the path is NOT protected by the generated profile"),
      );
    });

    it("merges './'-prefixed and plain keys that collide, more restrictive wins", async () => {
      const logger = createMockLogger();
      expect(
        parseWorkspaceRoots(
          await generate({
            permission: {
              read: { "./src": "deny", src: "allow" },
              write: { "lib/**": "allow", "./lib/**": "deny" },
            },
            logger,
          }),
        ),
      ).toEqual({ src: "deny", "lib/**": "read" });
    });

    it("does not treat an empty read pattern as covering workspace-relative paths", async () => {
      const fileContent = await generate({
        permission: { read: { "": "deny" }, edit: { "src/a.ts": "deny" } },
        logger: createMockLogger(),
      });
      expect(parseWorkspaceRoots(fileContent)).toEqual({ "src/a.ts": "read" });
    });

    it("round-trips :root deny with a writable special path and absolute path", async () => {
      const json = new CodexcliPermissions({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: `
[permissions.rulesync.filesystem]
":root" = "deny"
":tmpdir" = "write"
"/home/me/proj/**" = "write"
`,
      })
        .toRulesyncPermissions()
        .getJson();

      // Codex's `write` level includes read access, so it imports as both.
      expect(json.permission.read?.[":tmpdir"]).toBe("allow");
      expect(json.permission.edit?.[":tmpdir"]).toBe("allow");

      const logger = createMockLogger();
      const fileContent = await generate({
        permission: json.permission as Record<string, Record<string, string>>,
        logger,
      });
      expect(fileContent).toContain('":root" = "deny"');
      expect(fileContent).toContain('":tmpdir" = "write"');
      expect(fileContent).toContain('"/home/me/proj/**" = "write"');
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("denies a write-side allow covered by a broader read deny/ask", async () => {
      const logger = createMockLogger();
      const fileContent = await generate({
        permission: {
          read: { "~/.ssh/**": "deny", ":root": "ask" },
          edit: { "~/.ssh/known_hosts": "allow" },
          write: { "~/proj/**": "allow" },
        },
        logger,
      });

      expect(fileContent).toContain('"~/.ssh/known_hosts" = "deny"');
      expect(fileContent).toContain('"~/proj/**" = "deny"');
      expect(fileContent).not.toContain('= "write"');
      for (const pattern of ["~/.ssh/known_hosts", "~/proj/**"]) {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `cannot express "writable but not readable": pattern "${pattern}" has a write-side allow but is covered by a broader read deny/ask rule`,
          ),
        );
      }
    });

    it("keeps a write-side allow writable when the same pattern has an explicit read allow", async () => {
      const logger = createMockLogger();
      const fileContent = await generate({
        permission: {
          read: { ":root": "deny", "~/proj/**": "allow" },
          write: { "~/proj/**": "allow" },
        },
        logger,
      });

      expect(fileContent).toContain('"~/proj/**" = "write"');
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("treats '.', './**' and :workspace_roots read denials as covering workspace-relative paths", async () => {
      for (const readPattern of [".", "./**", "./", ":workspace_roots"]) {
        const logger = createMockLogger();
        const fileContent = await generate({
          permission: {
            read: { [readPattern]: "deny" },
            edit: { "src/a.ts": "deny", "/abs/file": "deny" },
            write: { "docs/**": "allow" },
          },
          logger,
        });

        const workspaceRoots = parseWorkspaceRoots(fileContent);
        expect(workspaceRoots["src/a.ts"]).toBe("deny");
        expect(workspaceRoots["docs/**"]).toBe("deny");
        // Absolute paths are outside the workspace-relative scope.
        expect(fileContent).toContain('"/abs/file" = "read"');
      }
    });

    it("treats a backslash as a separator for Windows drive paths", async () => {
      const logger = createMockLogger();
      const fileContent = await generate({
        permission: {
          read: { "C:\\secret": "deny", "D:\\data\\**": "ask" },
          edit: { "C:\\secret\\k": "deny", "D:\\data\\x\\y": "deny", "C:\\secretive": "deny" },
        },
        logger,
      });

      const parsed = smolToml.parse(fileContent) as ParsedToml;
      const filesystem = parsed.permissions.rulesync.filesystem;
      expect(filesystem["C:\\secret\\k"]).toBe("deny");
      expect(filesystem["D:\\data\\x\\y"]).toBe("deny");
      // A sibling that merely shares a prefix is not covered.
      expect(filesystem["C:\\secretive"]).toBe("read");
    });

    it("compares Windows drive letters case-insensitively without rewriting emitted keys", async () => {
      const logger = createMockLogger();
      const fileContent = await generate({
        permission: {
          read: { "c:\\secret": "deny" },
          edit: { "C:\\secret\\k": "deny" },
        },
        logger,
      });

      const parsed = smolToml.parse(fileContent) as ParsedToml;
      const filesystem = parsed.permissions.rulesync.filesystem;
      expect(filesystem["C:\\secret\\k"]).toBe("deny");
      expect(filesystem["c:\\secret"]).toBe("deny");
      expect(filesystem["c:\\secret\\k"]).toBeUndefined();
    });

    it("does not let a workspace-relative read allow cover an absolute drive path", async () => {
      const denied = await generate({
        permission: {
          read: { ":root": "deny", "C:": "allow" },
          edit: { "C:\\secret\\k": "deny" },
        },
        logger: createMockLogger(),
      });
      const deniedFilesystem = (smolToml.parse(denied) as ParsedToml).permissions.rulesync
        .filesystem;
      // The relative `C:` does not cover the drive path, so `:root` deny is
      // the most specific covering rule.
      expect(deniedFilesystem["C:\\secret\\k"]).toBe("deny");

      const logger = createMockLogger();
      const allowed = await generate({
        permission: {
          read: { ":root": "deny", "C:": "allow" },
          edit: { "C:/secret/k": "allow" },
        },
        logger,
      });
      const allowedFilesystem = (smolToml.parse(allowed) as ParsedToml).permissions.rulesync
        .filesystem;
      expect(allowedFilesystem["C:/secret/k"]).toBe("deny");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'cannot express "writable but not readable": pattern "C:/secret/k" has a write-side allow',
        ),
      );
    });

    it("never lets a narrower read allow win for keys or patterns with '.'/'..' segments", async () => {
      const cases: Array<{
        read: Record<string, string>;
        edit: Record<string, string>;
        key: string;
      }> = [
        {
          read: { "/home/me/**": "deny", "/home/me/public": "allow" },
          edit: { "/home/me/public/../.ssh/id_rsa": "deny" },
          key: "/home/me/public/../.ssh/id_rsa",
        },
        {
          read: { ":root": "deny", "~/public": "allow" },
          edit: { "~/public/../.ssh/id_rsa": "deny" },
          key: "~/public/../.ssh/id_rsa",
        },
        {
          read: { "/home/me/**": "deny", "/home/me/pub": "allow" },
          edit: { "/home/me/./pub/../.ssh/k": "deny" },
          key: "/home/me/./pub/../.ssh/k",
        },
        {
          // A dot segment in the allow pattern itself is not trusted either.
          read: { "/home/me/**": "deny", "/home/me/x/../pub": "allow" },
          edit: { "/home/me/x/../pub/k": "deny" },
          key: "/home/me/x/../pub/k",
        },
      ];
      for (const { read, edit, key } of cases) {
        const fileContent = await generate({
          permission: { read, edit },
          logger: createMockLogger(),
        });
        const filesystem = (smolToml.parse(fileContent) as ParsedToml).permissions.rulesync
          .filesystem;
        expect(filesystem[key]).toBe("deny");
      }
    });

    it("lexically resolves '.'/'..' segments to find a broader read deny", async () => {
      const cases: Array<{ read: Record<string, string>; key: string }> = [
        { read: { "/home/me/.ssh/**": "deny" }, key: "/home/me/public/../.ssh/id_rsa" },
        { read: { "/home/me/.ssh": "deny" }, key: "/home/me/./x/.././.ssh/k" },
        { read: { "~/.ssh/**": "deny" }, key: "~/public/../.ssh/id_rsa" },
        { read: { "C:\\secret": "deny" }, key: "C:\\pub\\..\\secret\\k" },
        // A dot segment in the deny pattern itself is resolved too.
        { read: { "/home/me/x/../.ssh/**": "deny" }, key: "/home/me/.ssh/id_rsa" },
      ];
      for (const { read, key } of cases) {
        const fileContent = await generate({
          permission: { read, edit: { [key]: "deny" } },
          logger: createMockLogger(),
        });
        const filesystem = (smolToml.parse(fileContent) as ParsedToml).permissions.rulesync
          .filesystem;
        // The emitted key is never rewritten.
        expect(filesystem[key]).toBe("deny");
      }

      // A path that resolves outside the denied subtree stays readable.
      const outside = await generate({
        permission: {
          read: { "/home/me/.ssh/**": "deny" },
          edit: { "/home/me/.ssh/../public/k": "deny" },
        },
        logger: createMockLogger(),
      });
      expect(
        (smolToml.parse(outside) as ParsedToml).permissions.rulesync.filesystem[
          "/home/me/.ssh/../public/k"
        ],
      ).toBe("read");
    });

    it("still lets a narrower read allow win for workspace-relative './'-prefixed keys", async () => {
      const fileContent = await generate({
        permission: {
          read: { "**": "deny", "pub/**": "allow" },
          edit: { "./pub/k": "deny" },
        },
        logger: createMockLogger(),
      });
      expect(parseWorkspaceRoots(fileContent)["pub/k"]).toBe("read");
    });

    it("does not let a workspace-relative read deny cover an absolute drive path", async () => {
      const fileContent = await generate({
        permission: {
          read: { "C:": "deny" },
          edit: { "C:/secret/k": "deny" },
        },
        logger: createMockLogger(),
      });
      const filesystem = (smolToml.parse(fileContent) as ParsedToml).permissions.rulesync
        .filesystem;
      expect(filesystem["C:/secret/k"]).toBe("read");
      expect(parseWorkspaceRoots(fileContent)["C:"]).toBe("deny");
    });

    it("leaves ~ versus absolute paths and non-trailing globs unmatched", async () => {
      const logger = createMockLogger();
      const fileContent = await generate({
        permission: {
          read: { "~/.aws/**": "deny", "**/*.pem": "deny" },
          edit: { "/home/u/.aws/credentials": "deny", "certs/a.pem": "deny" },
        },
        logger,
      });

      // Codex expands `~` on the machine it runs on, which rulesync cannot
      // know, so only the generic warning is logged.
      expect(fileContent).toContain('"/home/u/.aws/credentials" = "read"');
      expect(parseWorkspaceRoots(fileContent)["certs/a.pem"]).toBe("read");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'maps a write-side deny to read-only access: pattern "/home/u/.aws/credentials"',
        ),
      );
    });

    it("uses the most specific covering read rule", async () => {
      const logger = createMockLogger();
      const fileContent = await generate({
        permission: {
          read: { "/x/**": "deny", "/x/y": "allow", "/p/**": "allow", "/p/q/**": "ask" },
          edit: { "/x/y/z": "deny", "/x/w": "deny", "/p/q/r": "deny", "/p/s": "deny" },
        },
        logger,
      });

      // `/x/y` allow is more specific than `/x/**` deny for `/x/y/z`.
      expect(fileContent).toContain('"/x/y/z" = "read"');
      expect(fileContent).toContain('"/x/w" = "deny"');
      expect(fileContent).toContain('"/p/q/r" = "deny"');
      expect(fileContent).toContain('"/p/s" = "read"');
    });

    it("ignores a more specific read allow that Codex never receives", async () => {
      const logger = createMockLogger();
      const fileContent = await generate({
        permission: {
          read: { "/x/**": "deny", "/x/y/*.txt": "allow" },
          edit: { "/x/y/z.txt": "deny" },
        },
        logger,
      });

      // The glob allow is skipped as an unsupported grant, so it cannot
      // override the broader deny in Codex.
      expect(fileContent).not.toContain('"/x/y/*.txt"');
      expect(fileContent).toContain('"/x/y/z.txt" = "deny"');
    });

    it("resolves equally specific read rules to the restrictive action", async () => {
      const logger = createMockLogger();
      const fileContent = await generate({
        permission: {
          read: { "/x": "allow", "/x/**": "deny" },
          edit: { "/x/z": "deny" },
        },
        logger,
      });

      expect(fileContent).toContain('"/x/z" = "deny"');
    });
  });

  it("should treat exact, /** and ./-prefixed read denials as covering ancestors", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          // Codex applies an exact directory entry to its whole subtree.
          read: { "/home/me/.ssh": "deny", "./private/**": "deny", "config/": "ask" },
          write: {
            "/home/me/.ssh/id_rsa": "deny",
            "private/key.pem": "deny",
            "./config/app.json": "ask",
          },
        },
        codexcli: { git_write_rules: false },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('"/home/me/.ssh/id_rsa" = "deny"');
    const workspaceRoots = parseWorkspaceRoots(fileContent);
    expect(workspaceRoots["private/key.pem"]).toBe("deny");
    // Leading `./` is stripped from emitted `:workspace_roots` keys.
    expect(workspaceRoots["config/app.json"]).toBe("deny");
    expect(workspaceRoots["./config/app.json"]).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should treat a /** read denial as covering absolute and relative paths", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: { "/**": "deny" },
          edit: { "/etc/hosts": "deny", "src/main.ts": "ask" },
        },
        codexcli: { git_write_rules: false },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('"/etc/hosts" = "deny"');
    expect(parseWorkspaceRoots(fileContent)["src/main.ts"]).toBe("deny");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should skip ?, [...] and non-trailing glob grants like Codex", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: { "src/?.ts": "allow", "src/[ab].ts": "allow" },
          // Only a single trailing `/**` is supported; `src/*` before it is not.
          write: { "src/*/**": "allow" },
        },
        codexcli: { git_write_rules: false },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).not.toContain('"src/?.ts"');
    expect(fileContent).not.toContain('"src/[ab].ts"');
    expect(fileContent).not.toContain('"src/*/**"');
    expect(logger.warn).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping unsupported Codex CLI read filesystem glob "src/?.ts"'),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping unsupported Codex CLI read filesystem glob "src/[ab].ts"'),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping unsupported Codex CLI write filesystem glob "src/*/**"'),
    );
  });

  it("should select :danger-full-access via default_permissions and skip the managed profile", async () => {
    const logger = createMockLogger();
    const codexDir = join(testDir, ".codex");
    await ensureDir(codexDir);
    // A previous generate left a managed profile behind; a hand-written
    // sibling profile must survive while the managed one is pruned.
    await writeFileContent(
      join(codexDir, "config.toml"),
      [
        'default_permissions = "rulesync"',
        "",
        "[permissions.custom]",
        'description = "hand-written sibling profile"',
        "",
        "[permissions.rulesync]",
        'extends = ":workspace"',
        "",
      ].join("\n"),
    );

    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: { "/workspace/project/**": "allow" },
        },
        codexcli: { base_permission_profile: ":danger-full-access" },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('default_permissions = ":danger-full-access"');
    expect(fileContent).not.toContain("[permissions.rulesync]");
    expect(fileContent).toContain("[permissions.custom]");
    // Canonical filesystem rules are not representable without a sandbox.
    expect(fileContent).not.toContain("/workspace/project/**");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('":danger-full-access" removes the sandbox'),
    );
    // The prune is never silent — hand-written keys may live in the profile.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('prunes the managed "[permissions.rulesync]" profile'),
    );
  });

  it("should not leave an empty [permissions] header when :danger-full-access starts from a clean config", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {},
        codexcli: { base_permission_profile: ":danger-full-access" },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('default_permissions = ":danger-full-access"');
    expect(fileContent).not.toContain("[permissions]");
    // No managed profile existed, so no prune warning fires.
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("prunes the managed"));
  });

  it("should round-trip a directly-selected :danger-full-access baseline on import", async () => {
    const codexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: 'default_permissions = ":danger-full-access"\n',
    });

    const rulesyncPermissions = codexPermissions.toRulesyncPermissions();
    const parsed = JSON.parse(rulesyncPermissions.getFileContent());
    expect(parsed.codexcli.base_permission_profile).toBe(":danger-full-access");
  });

  it("should preserve unmanaged config.toml params on regeneration", async () => {
    const logger = createMockLogger();
    const codexDir = join(testDir, ".codex");
    await ensureDir(codexDir);
    await writeFileContent(
      join(codexDir, "config.toml"),
      [
        'model = "gpt-5.4"',
        'model_reasoning_effort = "high"',
        "",
        "[tools]",
        "web_search = true",
        "",
        "[permissions.custom]",
        'description = "hand-written sibling profile"',
        "",
        "[permissions.rulesync]",
        'extends = ":workspace"',
        "",
        "[permissions.rulesync.workspace_roots]",
        '"/workspace/extra" = "write"',
        "",
        "[permissions.rulesync.network]",
        'proxy_url = "http://proxy.local:8080"',
        "enable_socks5 = false",
        "",
      ].join("\n"),
    );

    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          webfetch: { "github.com": "allow" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    // Unmanaged top-level keys survive.
    expect(fileContent).toContain('model = "gpt-5.4"');
    expect(fileContent).toContain('model_reasoning_effort = "high"');
    expect(fileContent).toContain("web_search = true");
    // Sibling profiles survive.
    expect(fileContent).toContain('description = "hand-written sibling profile"');
    // Unmanaged keys inside the rulesync profile and its network table survive.
    expect(fileContent).toContain('"/workspace/extra" = "write"');
    expect(fileContent).toContain('proxy_url = "http://proxy.local:8080"');
    expect(fileContent).toContain("enable_socks5 = false");
    // Managed keys are still regenerated.
    expect(fileContent).toContain('"github.com" = "allow"');
    expect(fileContent).toContain('default_permissions = "rulesync"');
  });

  it("should place relative filesystem globs under the Codex workspace roots table", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: {
            "**/*.tf": "deny",
            "src/**": "allow",
            "/workspace/project/**": "allow",
          },
          write: {
            "docs/**": "allow",
          },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain("[permissions.rulesync.filesystem]");
    expect(fileContent).toContain("glob_scan_max_depth = 8");
    expect(fileContent).toContain('"/workspace/project/**" = "read"');
    expect(fileContent).toContain('[permissions.rulesync.filesystem.":workspace_roots"]');
    expect(fileContent).toContain('"**/*.tf" = "deny"');
    expect(fileContent).toContain('"src/**" = "read"');
    expect(fileContent).toContain('"docs/**" = "write"');
  });

  it("should convert Codex CLI permissions profile to rulesync format", () => {
    const codexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync.filesystem]
"/workspace/project/**" = "read"
"/workspace/project/src/**" = "write"
"/workspace/project/.env" = "deny"

[permissions.rulesync.network]
enabled = true

[permissions.rulesync.network.domains]
"github.com" = "allow"
"example.com" = "deny"
`,
    });

    const rulesyncPermissions = codexPermissions.toRulesyncPermissions();
    const json = rulesyncPermissions.getJson();

    expect(json.permission.read?.["/workspace/project/**"]).toBe("allow");
    expect(json.permission.edit?.["/workspace/project/src/**"]).toBe("allow");
    expect(json.permission.read?.["/workspace/project/.env"]).toBe("deny");
    expect(json.permission.webfetch?.["github.com"]).toBe("allow");
    expect(json.permission.webfetch?.["example.com"]).toBe("deny");
  });

  it("should skip unsupported read/write grant globs without glob scan depth", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: {
            "**": "allow",
          },
          write: {
            "docs/*": "allow",
          },
        },
        // The default `.git/**` carve-out would otherwise trigger the depth
        // key on every generate; disable it to test the wildcard detection.
        codexcli: { git_write_rules: false },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).not.toContain('[permissions.rulesync.filesystem.":workspace_roots"]');
    expect(fileContent).not.toContain('"**"');
    expect(fileContent).not.toContain('"docs/*"');
    expect(fileContent).not.toContain("glob_scan_max_depth");
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Skipping unsupported Codex CLI read filesystem glob"),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Skipping unsupported Codex CLI write filesystem glob"),
    );
  });

  it("should emit workspace-root rules without glob scan depth when no pattern has **", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          // Deny globs are still emitted, so the workspace-roots table exists.
          read: { "src/*": "deny" },
        },
        // The default `.git/**` carve-out would otherwise trigger the depth key.
        codexcli: { git_write_rules: false },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('[permissions.rulesync.filesystem.":workspace_roots"]');
    expect(parseWorkspaceRoots(fileContent)["src/*"]).toBe("deny");
    expect(fileContent).not.toContain("glob_scan_max_depth");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should import a Codex read entry as read allow only (one-way merge)", () => {
    const codexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync.filesystem]
"/x/**" = "read"
`,
    });

    const json = codexPermissions.toRulesyncPermissions().getJson();
    // A write-side-only `edit: deny` generated as "read" does not survive the
    // round-trip; this asymmetry is documented rather than changed.
    expect(json.permission.read?.["/x/**"]).toBe("allow");
    expect(json.permission.edit?.["/x/**"]).toBeUndefined();
  });

  it("should import nested Codex workspace root filesystem rules", () => {
    const codexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync.filesystem]
glob_scan_max_depth = 8
"/workspace/project/**" = "read"

[permissions.rulesync.filesystem.":workspace_roots"]
"**/*.tf" = "deny"
"src/**" = "read"
"docs/**" = "write"
`,
    });

    const rulesyncPermissions = codexPermissions.toRulesyncPermissions();
    const json = rulesyncPermissions.getJson();

    expect(json.permission.read?.["/workspace/project/**"]).toBe("allow");
    expect(json.permission.read?.["**/*.tf"]).toBe("deny");
    expect(json.permission.edit?.["**/*.tf"]).toBe("deny");
    expect(json.permission.read?.["src/**"]).toBe("allow");
    expect(json.permission.edit?.["docs/**"]).toBe("allow");
  });

  it("should import legacy nested Codex project root filesystem rules", () => {
    const codexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync.filesystem.":project_roots"]
"**/*.tf" = "none"
`,
    });

    const rulesyncPermissions = codexPermissions.toRulesyncPermissions();
    const json = rulesyncPermissions.getJson();

    expect(json.permission.read?.["**/*.tf"]).toBe("deny");
    expect(json.permission.edit?.["**/*.tf"]).toBe("deny");
  });

  it("should warn when :workspace_roots is set as a direct string access rule", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: {
            ":workspace_roots": "deny",
            "src/**": "allow",
          },
        },
      }),
    });

    await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('":workspace_roots" is set as a direct filesystem access rule'),
    );
  });

  it("should skip empty string patterns with a warning", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: {
            "": "allow",
            "src/**": "allow",
          },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    expect(logger.warn).toHaveBeenCalledWith("Skipping empty pattern in filesystem permissions.");

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).not.toContain('""');
  });

  it("should load existing .codex/config.toml", async () => {
    const codexDir = join(testDir, ".codex");
    await ensureDir(codexDir);
    await writeFileContent(join(codexDir, "config.toml"), 'default_permissions = "rulesync"');

    const loaded = await CodexcliPermissions.fromFile({ outputRoot: testDir });
    expect(loaded).toBeInstanceOf(CodexcliPermissions);
    expect(loaded.getFileContent()).toContain('default_permissions = "rulesync"');
  });

  it("should regenerate network.enabled from webfetch rules (not passthrough)", async () => {
    const codexDir = join(testDir, ".codex");
    await ensureDir(codexDir);
    await writeFileContent(
      join(codexDir, "config.toml"),
      `
default_permissions = "rulesync"

[permissions.rulesync]
extends = ":workspace"

[permissions.rulesync.network]
enabled = true

[permissions.rulesync.network.domains]
"github.com" = "allow"
`,
    );

    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          webfetch: { "api.example.com": "allow" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain("enabled = true");
    expect(fileContent).toContain('extends = ":workspace"');
    expect(fileContent).toContain('"api.example.com" = "allow"');
  });

  describe("network proxy warning", () => {
    const generate = async ({
      webfetch,
      projectConfig,
      userConfig,
      global = false,
    }: {
      webfetch: Record<string, string>;
      projectConfig?: string;
      userConfig?: string;
      global?: boolean;
    }) => {
      const outputRoot = global ? join(testDir, "home") : testDir;
      if (projectConfig !== undefined) {
        await ensureDir(join(outputRoot, ".codex"));
        await writeFileContent(join(outputRoot, ".codex", "config.toml"), projectConfig);
      }
      if (userConfig !== undefined) {
        await ensureDir(join(testDir, "home", ".codex"));
        await writeFileContent(join(testDir, "home", ".codex", "config.toml"), userConfig);
      }
      const logger = createMockLogger();
      await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot,
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: JSON.stringify({ permission: { webfetch } }),
        }),
        global,
        logger,
      });
      return logger.warn.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes("network_proxy"));
    };

    it("warns when domain rules are emitted with network.enabled but no network proxy", async () => {
      const warnings = await generate({
        webfetch: { "api.example.com": "allow", "evil.example.com": "deny" },
      });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('Set "features.network_proxy = true" in .codex/config.toml');
    });

    it("names the user config itself in global mode", async () => {
      const warnings = await generate({ webfetch: { "api.example.com": "allow" }, global: true });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("in ~/.codex/config.toml, or have an administrator");
    });

    it.each([
      ["a boolean", "[features]\nnetwork_proxy = true\n"],
      ["a table with enabled = true", "[features.network_proxy]\nenabled = true\n"],
    ])("does not warn when the project config enables the proxy as %s", async (_label, config) => {
      const warnings = await generate({
        webfetch: { "api.example.com": "allow" },
        projectConfig: config,
      });
      expect(warnings).toEqual([]);
    });

    it("does not warn when only the user config enables the proxy", async () => {
      const warnings = await generate({
        webfetch: { "api.example.com": "allow" },
        userConfig: "[features]\nnetwork_proxy = true\n",
      });
      expect(warnings).toEqual([]);
    });

    it("reads the user config from CODEX_HOME, where Codex reads it", async () => {
      const codexHome = join(testDir, "codex-home");
      vi.stubEnv("CODEX_HOME", codexHome);
      try {
        const options = {
          webfetch: { "api.example.com": "allow" },
          // Not read by Codex while CODEX_HOME is set.
          userConfig: "[features]\nnetwork_proxy = true\n",
        };
        const warnings = await generate(options);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(`(or in ${join(codexHome, "config.toml")})`);

        await writeFileContent(join(codexHome, "config.toml"), options.userConfig);
        expect(await generate({ webfetch: options.webfetch })).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("does not take the file being written for a user config beneath it", async () => {
      vi.stubEnv("CODEX_HOME", join(testDir, ".codex"));
      try {
        await writeFileContent(
          join(testDir, ".codex", "config.toml"),
          '[permissions.rulesync]\nextends = ":workspace"\n\n[permissions.rulesync.filesystem]\n"/data" = "write"\n',
        );
        const logger = createMockLogger();
        await CodexcliPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: new RulesyncPermissions({
            outputRoot: testDir,
            relativeDirPath: ".rulesync",
            relativeFilePath: "permissions.json",
            fileContent: JSON.stringify({
              permission: { read: { "src/**": "allow" } },
              codexcli: { base_permission_profile: "none" },
            }),
          }),
          logger,
        });
        const warnings = logger.warn.mock.calls.map(([message]) => String(message));
        expect(warnings.filter((message) => message.includes("in force"))).toEqual([]);
        expect(warnings.filter((message) => message.includes("still gets that base"))).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("lets the user config decide when the project table does not set enabled", async () => {
      const warnings = await generate({
        webfetch: { "api.example.com": "allow" },
        projectConfig: '[features.network_proxy]\nproxy_url = "http://127.0.0.1:3128"\n',
        userConfig: "[features.network_proxy]\nenabled = true\n",
      });
      expect(warnings).toEqual([]);
    });

    it("warns when the project config turns off a proxy the user config enables", async () => {
      const warnings = await generate({
        webfetch: { "api.example.com": "allow" },
        projectConfig: "[features]\nnetwork_proxy = false\n",
        userConfig: "[features]\nnetwork_proxy = true\n",
      });
      expect(warnings).toHaveLength(1);
    });

    it.each([
      ["deny-only domains, which leave the network off", { "evil.example.com": "deny" }],
      ["only the wildcard allow, which restricts nothing", { "*": "allow" }],
    ])("does not warn for %s", async (_label, webfetch) => {
      const warnings = await generate({ webfetch });
      expect(warnings).toEqual([]);
    });
  });

  it("should emit extends = ':workspace' by default when base_permission_profile is unspecified", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          edit: { "src/**": "allow" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('extends = ":workspace"');
    expect(fileContent).toContain('"src/**" = "write"');
  });

  it("should emit extends from codexcli.base_permission_profile when specified", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          edit: { "src/**": "allow" },
        },
        codexcli: { base_permission_profile: ":read-only" },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('extends = ":read-only"');
    expect(fileContent).not.toContain('extends = ":workspace"');
    // Consumed by the profile, never written as a top-level config key.
    expect(fileContent).not.toContain("base_permission_profile");
    expect(fileContent).toContain('"src/**" = "write"');
  });

  it("should import extends into codexcli.base_permission_profile", () => {
    const codexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync]
extends = ":workspace"
`,
    });

    const rulesyncPermissions = codexPermissions.toRulesyncPermissions();
    const json = rulesyncPermissions.getJson();
    expect(json.codexcli?.base_permission_profile).toBe(":workspace");
    expect(json.permission.edit?.["."]).toBeUndefined();
  });

  it("should not import a custom extends parent into codexcli.base_permission_profile", () => {
    const codexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync]
extends = "my-custom-profile"
`,
    });

    const rulesyncPermissions = codexPermissions.toRulesyncPermissions();
    const json = rulesyncPermissions.getJson();
    expect(json.codexcli?.base_permission_profile).toBeUndefined();
  });

  it("should round-trip an extends-only profile back to the same extends shape", async () => {
    const codexDir = join(testDir, ".codex");
    await ensureDir(codexDir);
    await writeFileContent(
      join(codexDir, "config.toml"),
      `
default_permissions = "rulesync"

[permissions.rulesync]
extends = ":workspace"
`,
    );

    const imported = await CodexcliPermissions.fromFile({ outputRoot: testDir });
    const rulesyncPermissions = imported.toRulesyncPermissions();

    const regenerated = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: rulesyncPermissions.getFileContent(),
      }),
    });

    const fileContent = regenerated.getFileContent();
    expect(fileContent).toContain('extends = ":workspace"');
    // The baseline round-trips via codexcli.base_permission_profile, not a
    // synthesized workspace-wide write rule.
    expect(fileContent).not.toContain('"." = "write"');
  });

  it("should preserve description on round-trip through rulesync", async () => {
    const codexDir = join(testDir, ".codex");
    await ensureDir(codexDir);
    await writeFileContent(
      join(codexDir, "config.toml"),
      `
default_permissions = "rulesync"

[permissions.rulesync]
description = "My project profile"
`,
    );

    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({ permission: {} }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('description = "My project profile"');
  });

  it("should preserve network.mode and unix_sockets on round-trip through rulesync", async () => {
    const codexDir = join(testDir, ".codex");
    await ensureDir(codexDir);
    await writeFileContent(
      join(codexDir, "config.toml"),
      `
default_permissions = "rulesync"

[permissions.rulesync.network]
mode = "full"

[permissions.rulesync.network.unix_sockets]
"/var/run/docker.sock" = "allow"
`,
    );

    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          webfetch: { "api.example.com": "allow" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain("enabled = true");
    expect(fileContent).toContain('mode = "full"');
    expect(fileContent).toContain('"/var/run/docker.sock" = "allow"');
  });

  it("should emit the default extends baseline alongside deny edit rules", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          edit: { "**/*.tf": "deny" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('extends = ":workspace"');
    expect(fileContent).toContain('"**/*.tf" = "deny"');
  });

  it("should emit wildcard allow as a regular domain entry with enabled = true", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          webfetch: { "*": "allow" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain("enabled = true");
    expect(fileContent).toContain("[permissions.rulesync.network.domains]");
    expect(fileContent).toContain('"*" = "allow"');
  });

  it("should round-trip a wildcard allow mixed with deny domains", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          webfetch: { "*": "allow", "internal.example.com": "deny" },
        },
      }),
    });

    const generated = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const fileContent = generated.getFileContent();
    expect(fileContent).toContain("enabled = true");
    expect(fileContent).toContain('"*" = "allow"');
    expect(fileContent).toContain('"internal.example.com" = "deny"');

    const reimported = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent,
    });
    const json = reimported.toRulesyncPermissions().getJson();
    expect(json.permission.webfetch?.["*"]).toBe("allow");
    expect(json.permission.webfetch?.["internal.example.com"]).toBe("deny");
  });

  it("should not import allow domains when network.enabled is absent", () => {
    const codexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync.network.domains]
"github.com" = "allow"
"example.com" = "deny"
`,
    });

    const rulesyncPermissions = codexPermissions.toRulesyncPermissions();
    const json = rulesyncPermissions.getJson();
    expect(json.permission.webfetch?.["github.com"]).toBeUndefined();
    expect(json.permission.webfetch?.["example.com"]).toBe("deny");
  });

  it("should skip wildcard deny webfetch rules with a warning", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          webfetch: { "*": "deny" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('rejects the global wildcard "*"'),
    );
    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).not.toContain("[permissions.rulesync.network]");
    expect(fileContent).not.toContain('"*"');
  });

  it("should emit deny-only domains without enabling the network", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          webfetch: { "example.com": "deny" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).not.toContain("enabled = true");
    expect(fileContent).toContain("[permissions.rulesync.network.domains]");
    expect(fileContent).toContain('"example.com" = "deny"');
  });

  it("should re-import deny-only domains emitted without enabled", () => {
    const codexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync.network.domains]
"example.com" = "deny"
`,
    });

    const rulesyncPermissions = codexPermissions.toRulesyncPermissions();
    const json = rulesyncPermissions.getJson();
    expect(json.permission.webfetch?.["example.com"]).toBe("deny");
  });

  it("should warn when preserving existing network.mode", async () => {
    const logger = createMockLogger();
    const codexDir = join(testDir, ".codex");
    await ensureDir(codexDir);
    await writeFileContent(
      join(codexDir, "config.toml"),
      `
default_permissions = "rulesync"

[permissions.rulesync.network]
mode = "full"
`,
    );

    await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({ permission: {} }),
      }),
      logger,
    });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Preserving existing "network.mode"'),
    );
  });

  it("should preserve unrecognized unix_sockets values verbatim", async () => {
    const codexDir = join(testDir, ".codex");
    await ensureDir(codexDir);
    await writeFileContent(
      join(codexDir, "config.toml"),
      `
default_permissions = "rulesync"

[permissions.rulesync.network.unix_sockets]
"/var/run/docker.sock" = "readwrite"
`,
    );

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({ permission: {} }),
      }),
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('"/var/run/docker.sock" = "readwrite"');
  });

  it("should not import domains when network.enabled is false", () => {
    const codexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync.network]
enabled = false

[permissions.rulesync.network.domains]
"github.com" = "allow"
`,
    });

    const rulesyncPermissions = codexPermissions.toRulesyncPermissions();
    const json = rulesyncPermissions.getJson();
    expect(json.permission.webfetch).toBeUndefined();
  });

  it("should not fall back to wildcard when domains table has only unrecognized values", () => {
    const codexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync.network]
enabled = true

[permissions.rulesync.network.domains]
"github.com" = "ask"
`,
    });

    const rulesyncPermissions = codexPermissions.toRulesyncPermissions();
    const json = rulesyncPermissions.getJson();
    expect(json.permission.webfetch?.["*"]).toBeUndefined();
  });

  it("should not emit network block when no webfetch rules are configured", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({ permission: {} }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).not.toContain("enabled");
    expect(fileContent).not.toContain("[permissions.rulesync.network]");
  });

  it("should import network.enabled=true with domains to rulesync webfetch", () => {
    const codexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync.network]
enabled = true

[permissions.rulesync.network.domains]
"github.com" = "allow"
`,
    });

    const rulesyncPermissions = codexPermissions.toRulesyncPermissions();
    const json = rulesyncPermissions.getJson();
    expect(json.permission.webfetch?.["github.com"]).toBe("allow");
  });

  it("should import network.enabled=true without domains as codexcli.network_enabled", () => {
    const codexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync.network]
enabled = true
`,
    });

    const rulesyncPermissions = codexPermissions.toRulesyncPermissions();
    const json = rulesyncPermissions.getJson();
    // Not a shared webfetch rule, which every other tool would receive too.
    expect(json.permission.webfetch).toBeUndefined();
    expect(json.codexcli?.network_enabled).toBe(true);
  });

  it("should place preserved fields in the correct TOML table structure", async () => {
    const codexDir = join(testDir, ".codex");
    await ensureDir(codexDir);
    await writeFileContent(
      join(codexDir, "config.toml"),
      `
default_permissions = "rulesync"

[permissions.rulesync]
extends = ":workspace"
description = "Test profile"

[permissions.rulesync.network]
enabled = true
mode = "full"

[permissions.rulesync.network.unix_sockets]
"/var/run/docker.sock" = "allow"
`,
    );

    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          edit: { ".": "allow" },
          webfetch: { "api.example.com": "allow" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
    const permissions = parsed["permissions"] as Record<string, unknown>;
    const profile = permissions["rulesync"] as Record<string, unknown>;
    const network = profile["network"] as Record<string, unknown>;
    const unixSockets = network["unix_sockets"] as Record<string, unknown>;

    expect(profile["extends"]).toBe(":workspace");
    expect(profile["description"]).toBe("Test profile");
    expect(network["enabled"]).toBe(true);
    expect(network["mode"]).toBe("full");
    expect(unixSockets["/var/run/docker.sock"]).toBe("allow");
    const domains = network["domains"] as Record<string, unknown>;
    expect(domains["api.example.com"]).toBe("allow");
  });

  it("should always emit :minimal = 'read' as a filesystem baseline", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({ permission: {} }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain("[permissions.rulesync.filesystem]");
    expect(fileContent).toContain('":minimal" = "read"');
  });

  it("should emit :minimal = 'read' alongside user filesystem rules", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: { "src/**": "allow" },
          edit: { "docs/**": "allow" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('":minimal" = "read"');
    expect(fileContent).toContain('"src/**" = "read"');
    expect(fileContent).toContain('"docs/**" = "write"');
  });

  it("should let a canonical :minimal write rule override the read baseline", async () => {
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          write: { ":root": "allow", ":minimal": "allow" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const fileContent = codexPermissions.getFileContent();
    expect(fileContent).toContain('":root" = "write"');
    expect(fileContent).toContain('":minimal" = "write"');
    expect(fileContent).not.toContain('":minimal" = "read"');
  });

  it("should drop a customized :minimal on import and fall back to the read baseline on regenerate", async () => {
    const codexDir = join(testDir, ".codex");
    await ensureDir(codexDir);
    await writeFileContent(
      join(codexDir, "config.toml"),
      `
default_permissions = "rulesync"

[permissions.rulesync.filesystem]
":minimal" = "write"
":root" = "write"
`,
    );

    const imported = await CodexcliPermissions.fromFile({ outputRoot: testDir });
    const rulesyncPermissions = imported.toRulesyncPermissions();
    const json = rulesyncPermissions.getJson();
    // `:minimal` is skipped on import regardless of its value, while `:root` imports normally.
    expect(json.permission.read?.[":minimal"]).toBeUndefined();
    expect(json.permission.edit?.[":minimal"]).toBeUndefined();
    expect(json.permission.edit?.[":root"]).toBe("allow");

    const regenerated = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: rulesyncPermissions.getFileContent(),
      }),
    });

    const fileContent = regenerated.getFileContent();
    expect(fileContent).toContain('":root" = "write"');
    expect(fileContent).toContain('":minimal" = "read"');
  });

  it("should not import :minimal into rulesync permissions model", () => {
    const codexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync.filesystem]
":minimal" = "read"
"src/**" = "read"
`,
    });

    const rulesyncPermissions = codexPermissions.toRulesyncPermissions();
    const json = rulesyncPermissions.getJson();
    expect(json.permission.read?.[":minimal"]).toBeUndefined();
    expect(json.permission.edit?.[":minimal"]).toBeUndefined();
    expect(json.permission.read?.["src/**"]).toBe("allow");
  });

  it("should round-trip :minimal through rulesync without loss", async () => {
    const codexDir = join(testDir, ".codex");
    await ensureDir(codexDir);
    await writeFileContent(
      join(codexDir, "config.toml"),
      `
default_permissions = "rulesync"

[permissions.rulesync.filesystem]
":minimal" = "read"
"src/**" = "read"
`,
    );

    const imported = await CodexcliPermissions.fromFile({ outputRoot: testDir });
    const rulesyncPermissions = imported.toRulesyncPermissions();

    const regenerated = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: rulesyncPermissions.getFileContent(),
      }),
    });

    const fileContent = regenerated.getFileContent();
    expect(fileContent).toContain('":minimal" = "read"');
    expect(fileContent).toContain('"src/**" = "read"');
  });

  it("should preserve user-customized :root and :tmpdir through the rulesync model on a fresh generate", async () => {
    // Import a config whose special paths are user-managed, capture the resulting rulesync model,
    // then regenerate into a FRESH directory with NO pre-existing .codex/config.toml. The values
    // must survive because they round-trip through the model, not via an existing config overlay.
    const sourceCodexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync.filesystem]
":minimal" = "read"
":root" = "deny"
":tmpdir" = "write"
`,
    });

    const rulesyncPermissions = sourceCodexPermissions.toRulesyncPermissions();

    const { testDir: freshDir, cleanup: cleanupFresh } = await setupTestDirectory();
    try {
      const regenerated = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: freshDir,
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: freshDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: rulesyncPermissions.getFileContent(),
        }),
      });

      const fileContent = regenerated.getFileContent();
      expect(fileContent).toContain('":minimal" = "read"');
      expect(fileContent).toContain('":root" = "deny"');
      expect(fileContent).toContain('":tmpdir" = "write"');
    } finally {
      await cleanupFresh();
    }
  });

  it("should import :root and :tmpdir into the rulesync model but never :minimal", () => {
    const codexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync.filesystem]
":minimal" = "read"
":root" = "deny"
":tmpdir" = "write"
"src/**" = "read"
`,
    });

    const rulesyncPermissions = codexPermissions.toRulesyncPermissions();
    const json = rulesyncPermissions.getJson();
    // `:minimal` is the always-emitted fixed baseline and must not pollute the model.
    expect(json.permission.read?.[":minimal"]).toBeUndefined();
    expect(json.permission.edit?.[":minimal"]).toBeUndefined();
    // `:root = "deny"` becomes a deny on both read and edit.
    expect(json.permission.read?.[":root"]).toBe("deny");
    expect(json.permission.edit?.[":root"]).toBe("deny");
    // `:tmpdir = "write"` becomes an edit allow.
    expect(json.permission.edit?.[":tmpdir"]).toBe("allow");
    expect(json.permission.read?.["src/**"]).toBe("allow");
  });

  it("should not lose a restrictive :root = 'deny' on a fresh-clone generate (regression for #1965)", async () => {
    // Regression: PR #1960 skipped :root/:tmpdir/:slash_tmp on import and relied on an existing
    // .codex/config.toml to re-emit them. In a fresh clone (no generated config) a user's
    // restrictive ":root" = "deny" was silently dropped. The values must now survive purely
    // through the rulesync model.
    const sourceCodexPermissions = new CodexcliPermissions({
      outputRoot: testDir,
      relativeDirPath: ".codex",
      relativeFilePath: "config.toml",
      fileContent: `
default_permissions = "rulesync"

[permissions.rulesync.filesystem]
":minimal" = "read"
":root" = "deny"
":tmpdir" = "write"
`,
    });

    const rulesyncPermissions = sourceCodexPermissions.toRulesyncPermissions();
    const json = rulesyncPermissions.getJson();
    expect(json.permission.read?.[":root"]).toBe("deny");
    expect(json.permission.edit?.[":root"]).toBe("deny");
    expect(json.permission.edit?.[":tmpdir"]).toBe("allow");

    const { testDir: freshDir, cleanup: cleanupFresh } = await setupTestDirectory();
    try {
      const regenerated = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: freshDir,
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: freshDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: rulesyncPermissions.getFileContent(),
        }),
      });

      const fileContent = regenerated.getFileContent();
      // The restrictive deny is preserved, not lost.
      expect(fileContent).toContain('":root" = "deny"');
      expect(fileContent).toContain('":tmpdir" = "write"');
      // The fixed baseline is still always emitted.
      expect(fileContent).toContain('":minimal" = "read"');
    } finally {
      await cleanupFresh();
    }
  });

  it("should preserve granular tool-approval keys (default_tools_approval_mode, approval_policy, approvals_reviewer, apps.*, mcp_servers.*) on round-trip", async () => {
    const codexDir = join(testDir, ".codex");
    await ensureDir(codexDir);
    await writeFileContent(
      join(codexDir, "config.toml"),
      `
default_tools_approval_mode = "prompt"
approvals_reviewer = "auto_review"

[approval_policy]
sandbox_approval = true
rules = true
mcp_elicitations = false
request_permissions = true
skill_approval = false

[apps.myapp]
default_tools_approval_mode = "auto"

[mcp_servers.myserver]
default_tools_approval_mode = "approve"
command = "node"
`,
    );

    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: {
          read: { "src/**": "allow" },
        },
      }),
    });

    const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    const fileContent = codexPermissions.getFileContent();
    const parsed = smolToml.parse(fileContent) as Record<string, unknown>;

    expect(parsed.default_tools_approval_mode).toBe("prompt");
    expect(parsed.approvals_reviewer).toBe("auto_review");
    expect(parsed.approval_policy).toEqual({
      sandbox_approval: true,
      rules: true,
      mcp_elicitations: false,
      request_permissions: true,
      skill_approval: false,
    });
    expect((parsed.apps as Record<string, unknown>).myapp).toEqual({
      default_tools_approval_mode: "auto",
    });
    expect((parsed.mcp_servers as Record<string, unknown>).myserver).toEqual({
      default_tools_approval_mode: "approve",
      command: "node",
    });

    // The rulesync-managed profile is still written alongside the preserved keys.
    expect(fileContent).toContain('default_permissions = "rulesync"');
    expect(fileContent).toContain('"src/**" = "read"');
  });

  it("should convert rulesync bash permissions to Codex CLI .rules file", () => {
    const rulesFile = createCodexcliBashRulesFile({
      outputRoot: testDir,
      config: {
        permission: {
          bash: {
            "git status": "allow",
            "gh pr view": "ask",
            "rm -rf /": "deny",
          },
        },
      },
    });

    const content = rulesFile.getFileContent();
    expect(rulesFile.getRelativeDirPath()).toBe(join(".codex", "rules"));
    expect(rulesFile.getRelativeFilePath()).toBe("rulesync.rules");
    expect(content).toContain('pattern = ["git", "status"]');
    expect(content).toContain('decision = "allow"');
    expect(content).toContain('pattern = ["gh", "pr", "view"]');
    expect(content).toContain('decision = "prompt"');
    expect(content).toContain('pattern = ["rm", "-rf", "/"]');
    expect(content).toContain('decision = "forbidden"');
  });

  describe("codexcli.bash_canonical_matching", () => {
    const bash = {
      "git status": "allow",
      "gh pr view": "ask",
      "rm -rf /": "deny",
    } as const;

    it("should not write canonical_matching by default", () => {
      const content = createCodexcliBashRulesFile({
        outputRoot: testDir,
        config: { permission: { bash } },
      }).getFileContent();

      expect(content).not.toContain("canonical_matching");
    });

    it("should not write canonical_matching when explicitly false", () => {
      const content = createCodexcliBashRulesFile({
        outputRoot: testDir,
        config: { permission: { bash }, codexcli: { bash_canonical_matching: false } },
      }).getFileContent();

      expect(content).not.toContain("canonical_matching");
    });

    it("should write canonical_matching on forbidden and prompt rules only when true", () => {
      const content = createCodexcliBashRulesFile({
        outputRoot: testDir,
        config: { permission: { bash }, codexcli: { bash_canonical_matching: true } },
      }).getFileContent();

      expect(content).toMatch(
        /pattern = \["rm", "-rf", "\/"\],\s*decision = "forbidden",\s*justification = [^\n]*,\n {4}canonical_matching = True,\n\)/,
      );
      expect(content).toMatch(
        /pattern = \["gh", "pr", "view"\],\s*decision = "prompt",\s*justification = [^\n]*,\n {4}canonical_matching = True,\n\)/,
      );
      expect(content).toMatch(
        /pattern = \["git", "status"\],\s*decision = "allow",\s*justification = [^\n]*,\n\)/,
      );
      expect(content.match(/canonical_matching = True/g)).toHaveLength(2);
    });

    it("should not write bash_canonical_matching into config.toml", async () => {
      const logger = createMockLogger();
      const permissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        logger,
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: JSON.stringify({
            permission: { bash },
            codexcli: { bash_canonical_matching: true },
          }),
        }),
      });

      expect(permissions.getFileContent()).not.toContain("canonical_matching");
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining("bash_canonical_matching"),
      );
    });
  });

  it("should not auto-approve a bash allow that an all-tools deny covers", () => {
    const rulesFile = createCodexcliBashRulesFile({
      outputRoot: testDir,
      config: {
        permission: {
          "*": { "rm *": "deny" },
          bash: { "rm *": "allow", "git status": "allow" },
        },
      },
    });

    const content = rulesFile.getFileContent();
    expect(content).toContain('pattern = ["git", "status"]');
    expect(content).toContain('decision = "allow"');
    expect(content).toContain('pattern = ["rm"]');
    expect(content).toContain('decision = "forbidden"');
    expect(content).not.toMatch(/pattern = \["rm"\],\s*decision = "allow"/);
  });

  it("should forbid a bash ask that an all-tools deny names on the same pattern", () => {
    const rulesFile = createCodexcliBashRulesFile({
      outputRoot: testDir,
      config: {
        permission: {
          "*": { "rm *": "deny" },
          bash: { "rm *": "ask" },
        },
      },
    });

    const content = rulesFile.getFileContent();
    expect(content).toMatch(/pattern = \["rm"\],\s*decision = "forbidden"/);
    expect(content.match(/pattern = \["rm"\]/g)).toHaveLength(1);
    expect(content).not.toContain('decision = "prompt"');
  });

  describe("bash wildcards in Codex prefix rules", () => {
    const generateRules = (bash: Record<string, "allow" | "ask" | "deny">) => {
      const logger = createMockLogger();
      const content = createCodexcliBashRulesFile({
        outputRoot: testDir,
        config: { permission: { bash } },
        logger,
      }).getFileContent();
      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      return { content, warnings };
    };

    it.each([
      ["sudo *", "deny", '["sudo"]', "forbidden"],
      ["git push --force *", "deny", '["git", "push", "--force"]', "forbidden"],
      ["rm -rf *", "deny", '["rm", "-rf"]', "forbidden"],
      ["git log *", "allow", '["git", "log"]', "allow"],
      ["npm publish *", "ask", '["npm", "publish"]', "prompt"],
      ["sudo **", "deny", '["sudo"]', "forbidden"],
    ] as const)(
      "drops the trailing standalone wildcard of %s (%s), since a prefix rule already matches what follows",
      (pattern, action, tokens, decision) => {
        const { content, warnings } = generateRules({ [pattern]: action });
        expect(content).toContain(`pattern = ${tokens},\n    decision = "${decision}"`);
        expect(content).not.toContain('"*"');
        expect(warnings).toEqual([]);
      },
    );

    it("keeps a pattern without wildcards as literal tokens", () => {
      const { content, warnings } = generateRules({ yay: "deny" });
      expect(content).toContain('pattern = ["yay"],\n    decision = "forbidden"');
      expect(warnings).toEqual([]);
    });

    it.each([
      ["git:*", "deny", '["git"]', "forbidden"],
      ["npm run:*", "allow", '["npm", "run"]', "allow"],
    ] as const)(
      "reads the legacy trailing :* of %s (%s) as any arguments",
      (pattern, action, tokens, decision) => {
        const { content, warnings } = generateRules({ [pattern]: action });
        expect(content).toContain(`pattern = ${tokens},\n    decision = "${decision}"`);
        expect(content).not.toMatch(/pattern = \[[^\]]*:\*/);
        expect(warnings).toEqual([]);
      },
    );

    it("skips a character class that spans a space instead of writing split literal tokens", () => {
      const { content, warnings } = generateRules({ "git[ ]status": "deny" });
      expect(content).not.toContain("prefix_rule(");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('"git[ ]status"');
    });

    // An import from Roo Code, Zoo Code or Bob gives a prefix deny `rm` the
    // globs `rm *` and `rm*`. Codex writes the first two; the third only adds
    // commands such as `rmdir`, which no prefix rule names, so dropping it is
    // not worth the warning a dropped rule gets.
    it("skips without a warning the prefix glob an import adds beside the words Codex writes", () => {
      const { content, warnings } = generateRules({
        rm: "deny",
        "rm *": "deny",
        "rm*": "deny",
        "git push *": "ask",
        "git push*": "ask",
      });
      expect(content).toContain('pattern = ["rm"],\n    decision = "forbidden"');
      expect(content).toContain('pattern = ["git", "push"],\n    decision = "prompt"');
      expect(content).not.toContain("# rm*\n");
      expect(warnings).toEqual([]);
    });

    it("still warns about a prefix glob whose words have no rule at least as strict", () => {
      const { warnings } = generateRules({ "rm *": "ask", "rm*": "deny" });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('"rm*"');
    });

    it("keeps a lone bracket as a literal token, as rulesync's glob grammar does", () => {
      const { content, warnings } = generateRules({ "[ -f": "allow" });
      expect(content).toContain('pattern = ["[", "-f"]');
      expect(warnings).toEqual([]);
    });

    it.each([
      ["npm install*", "deny"],
      ["docker compose up*", "deny"],
      ["git * --no-verify*", "deny"],
      ["gh pr merge * --repo acme/private *", "deny"],
      ["ls ?", "allow"],
      ["rm [ab]", "ask"],
      ["git commit* *", "allow"],
      ["docker * *", "allow"],
      ["docker * *", "deny"],
    ] as const)(
      "skips %s (%s) with a warning instead of writing a broader or literal rule",
      (pattern, action) => {
        const { content, warnings } = generateRules({ [pattern]: action, yay: "deny" });
        expect(content).not.toContain(`# ${pattern}\n`);
        expect(content).toContain('pattern = ["yay"]');
        // Never cut the pattern down to the words before the wildcard: a deny
        // on `npm install*` must not become a deny on every `npm` command.
        const firstWord = pattern.split(" ")[0] ?? "";
        expect(content).not.toContain(`pattern = ["${firstWord}"]`);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(`"${pattern}"`);
        expect(warnings[0]).toContain("Codex does NOT enforce it");
      },
    );

    it.each([
      ["*", "ask"],
      ["*", "deny"],
      ["*", "allow"],
      ["* *", "deny"],
      ["*:*", "deny"],
    ] as const)(
      "skips an all-command pattern %s (%s) with a warning, since a prefix rule cannot match every command",
      (pattern, action) => {
        const { content, warnings } = generateRules({ [pattern]: action });
        expect(content).not.toContain("prefix_rule(");
        expect(content).toContain("# No valid bash patterns were found.");
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(`"${pattern}"`);
        expect(warnings[0]).toContain("codexcli.approval_policy");
      },
    );

    it("keeps a line break in a pattern inside its comment line", () => {
      const { content } = generateRules({
        'echo hi\nprefix_rule(pattern = "rm", decision = "allow")': "deny",
      });
      expect(content).not.toMatch(/^prefix_rule\(pattern/m);
      expect(content.match(/^prefix_rule\($/gm)).toHaveLength(1);
    });

    it("translates an all-tools deny with a trailing wildcard the same way", () => {
      const logger = createMockLogger();
      const content = createCodexcliBashRulesFile({
        outputRoot: testDir,
        config: { permission: { "*": { "sudo *": "deny" } } },
        logger,
      }).getFileContent();
      expect(content).toContain('pattern = ["sudo"],\n    decision = "forbidden"');
    });
  });

  it("does not warn that bash is skipped when building the permission profile", async () => {
    const logger = createMockLogger();
    const rulesyncPermissions = new RulesyncPermissions({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: "permissions.json",
      fileContent: JSON.stringify({
        permission: { bash: { "sudo *": "deny" }, glob: { "**/*.ts": "allow" } },
      }),
    });

    await CodexcliPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
      logger,
    });

    const warnings = logger.warn.mock.calls.map(([message]) => String(message));
    expect(warnings.some((message) => message.includes("Skipping: bash"))).toBe(false);
    expect(warnings.some((message) => message.includes("Skipping: glob"))).toBe(true);
  });

  describe("codexcli override (approval_policy / sandbox_mode / apps)", () => {
    it("authors override keys as top-level config.toml keys on generate", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { read: { "src/**": "allow" } },
          codexcli: {
            approval_policy: "on-request",
            sandbox_mode: "workspace-write",
            sandbox_workspace_write: { network_access: true },
            apps: { web: { default_tools_approval_mode: "prompt" } },
          },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.approval_policy).toBe("on-request");
      expect(parsed.sandbox_mode).toBe("workspace-write");
      expect(parsed.sandbox_workspace_write).toEqual({ network_access: true });
      expect(parsed.apps).toEqual({ web: { default_tools_approval_mode: "prompt" } });
      // The canonical profile is still managed alongside the override.
      expect(parsed.default_permissions).toBe("rulesync");
    });

    it("shallow-merges override table values with existing sibling keys", async () => {
      const codexDir = join(testDir, ".codex");
      await ensureDir(codexDir);
      await writeFileContent(
        join(codexDir, "config.toml"),
        [
          'default_permissions = "rulesync"',
          "[apps.editor]",
          'default_tools_approval_mode = "auto"',
        ].join("\n"),
      );

      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { read: { "src/**": "allow" } },
          codexcli: { apps: { web: { default_tools_approval_mode: "prompt" } } },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.apps).toEqual({
        editor: { default_tools_approval_mode: "auto" },
        web: { default_tools_approval_mode: "prompt" },
      });
    });

    it("authors and round-trips the [tui] table (vim_mode_default)", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { read: { "src/**": "allow" } },
          codexcli: { tui: { vim_mode_default: true } },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.tui).toEqual({ vim_mode_default: true });
      expect(logger.warn.mock.calls.map((call) => String(call[0])).join("\n")).not.toContain(
        '"tui" is not managed',
      );

      const reimported = new CodexcliPermissions({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: codexPermissions.getFileContent(),
      });
      expect(reimported.toRulesyncPermissions().getJson().codexcli?.tui).toEqual({
        vim_mode_default: true,
      });
    });

    it("authors and round-trips the [tools] table (update_plan.enabled)", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { read: { "src/**": "allow" } },
          codexcli: { tools: { update_plan: { enabled: true } } },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.tools).toEqual({ update_plan: { enabled: true } });
      expect(logger.warn.mock.calls.map((call) => String(call[0])).join("\n")).not.toContain(
        '"tools" is not managed',
      );

      const reimported = new CodexcliPermissions({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: codexPermissions.getFileContent(),
      });
      expect(reimported.toRulesyncPermissions().getJson().codexcli?.tools).toEqual({
        update_plan: { enabled: true },
      });
    });

    it("shallow-merges an authored [tools] table with existing keys and imports it", async () => {
      const codexDir = join(testDir, ".codex");
      await ensureDir(codexDir);
      await writeFileContent(
        join(codexDir, "config.toml"),
        ["[tools.web_search]", 'context_size = "low"'].join("\n"),
      );
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { bash: { "git status": "allow" } },
          codexcli: { tools: { update_plan: { enabled: true } } },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.tools).toEqual({
        web_search: { context_size: "low" },
        update_plan: { enabled: true },
      });

      const imported = new CodexcliPermissions({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: ["[tools.web_search]", 'context_size = "low"'].join("\n"),
      });
      expect(imported.toRulesyncPermissions().getJson().codexcli?.tools).toEqual({
        web_search: { context_size: "low" },
      });
    });

    it("authors and round-trips [agents], [skills], project_doc_* and mcp_oauth_callback_* keys", async () => {
      const codexDir = join(testDir, ".codex");
      await ensureDir(codexDir);
      await writeFileContent(
        join(codexDir, "config.toml"),
        [
          'model = "gpt-5"',
          "[agents]",
          "enabled = true",
          "[agents.researcher]",
          'description = "Research role."',
          "[skills]",
          "include_instructions = false",
          "[[skills.config]]",
          'name = "old"',
          "enabled = false",
        ].join("\n"),
      );
      const authored = {
        agents: { max_concurrent_threads_per_session: 4, default_subagent_model: "gpt-5" },
        skills: { config: [{ name: "release-notes", enabled: false }] },
        project_doc_max_bytes: 65536,
        project_doc_fallback_filenames: ["TEAM_GUIDE.md"],
        mcp_oauth_callback_port: 5555,
        mcp_oauth_callback_url: "https://remote.example.com/callback",
      };
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { read: { "src/**": "allow" } },
          codexcli: authored,
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.model).toBe("gpt-5");
      expect(parsed.agents).toEqual({
        enabled: true,
        researcher: { description: "Research role." },
        max_concurrent_threads_per_session: 4,
        default_subagent_model: "gpt-5",
      });
      // Shallow merge: the authored `config` array replaces the existing one.
      expect(parsed.skills).toEqual({
        include_instructions: false,
        config: [{ name: "release-notes", enabled: false }],
      });
      expect(parsed.project_doc_max_bytes).toBe(65536);
      expect(parsed.project_doc_fallback_filenames).toEqual(["TEAM_GUIDE.md"]);
      expect(parsed.mcp_oauth_callback_port).toBe(5555);
      expect(parsed.mcp_oauth_callback_url).toBe("https://remote.example.com/callback");
      expect(logger.warn.mock.calls.map((call) => String(call[0])).join("\n")).not.toContain(
        "is not managed",
      );

      const reimported = new CodexcliPermissions({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: codexPermissions.getFileContent(),
      });
      const override = reimported.toRulesyncPermissions().getJson().codexcli;
      expect(override?.agents).toEqual(parsed.agents);
      expect(override?.skills).toEqual(parsed.skills);
      expect(override?.project_doc_max_bytes).toBe(65536);
      expect(override?.project_doc_fallback_filenames).toEqual(["TEAM_GUIDE.md"]);
      expect(override?.mcp_oauth_callback_port).toBe(5555);
      expect(override?.mcp_oauth_callback_url).toBe("https://remote.example.com/callback");
      // `model` is not an override key, so it is not lifted on import.
      expect(override).not.toHaveProperty("model");
    });

    it("warns when mcp_oauth_callback_url is not a loopback address", async () => {
      const generate = async (url: string) => {
        const logger = createMockLogger();
        await CodexcliPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: new RulesyncPermissions({
            outputRoot: testDir,
            relativeDirPath: ".rulesync",
            relativeFilePath: "permissions.json",
            fileContent: JSON.stringify({
              permission: {},
              codexcli: { mcp_oauth_callback_url: url },
            }),
          }),
          logger,
        });
        return logger.warn.mock.calls.map((call) => String(call[0])).join("\n");
      };

      expect(await generate("https://remote.example.com/callback")).toContain(
        "is not a loopback address",
      );
      expect(await generate("http://127.0.0.1:5555/callback")).not.toContain("loopback");
      expect(await generate("http://localhost/callback")).not.toContain("loopback");
      expect(await generate("http://127.0.1.1/callback")).not.toContain("loopback");
    });

    it("drops the other thread-limit spelling from an existing [agents] table", async () => {
      const codexDir = join(testDir, ".codex");
      await ensureDir(codexDir);
      await writeFileContent(
        join(codexDir, "config.toml"),
        ["[agents]", "max_threads = 2", "enabled = true"].join("\n"),
      );

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: JSON.stringify({
            permission: {},
            codexcli: { agents: { max_concurrent_threads_per_session: 8 } },
          }),
        }),
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.agents).toEqual({ enabled: true, max_concurrent_threads_per_session: 8 });
    });

    it("keeps hand-written project_doc_* and [skills] keys that the override does not author", async () => {
      const codexDir = join(testDir, ".codex");
      await ensureDir(codexDir);
      await writeFileContent(
        join(codexDir, "config.toml"),
        [
          "project_doc_max_bytes = 131072",
          "[[skills.config]]",
          'name = "draft"',
          "enabled = false",
        ].join("\n"),
      );

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: JSON.stringify({ permission: { read: { "src/**": "allow" } } }),
        }),
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.project_doc_max_bytes).toBe(131072);
      expect(parsed.skills).toEqual({ config: [{ name: "draft", enabled: false }] });
    });

    it("authors and round-trips the [auto_review] table, shallow-merged with existing keys", async () => {
      const codexDir = join(testDir, ".codex");
      await ensureDir(codexDir);
      await writeFileContent(
        join(codexDir, "config.toml"),
        ["[auto_review]", 'extra_policy = "Keep this."', "timeout_ms = 1000"].join("\n"),
      );
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { bash: { "git status": "allow" } },
          codexcli: { auto_review: { policy: "Deny network calls.", timeout_ms: 0 } },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.approvals_reviewer).toBe("auto_review");
      expect(parsed.auto_review).toEqual({
        extra_policy: "Keep this.",
        policy: "Deny network calls.",
        timeout_ms: 0,
      });
      expect(logger.warn.mock.calls.map((call) => String(call[0])).join("\n")).not.toContain(
        '"auto_review" is not managed',
      );

      const reimported = new CodexcliPermissions({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: codexPermissions.getFileContent(),
      });
      expect(reimported.toRulesyncPermissions().getJson().codexcli?.auto_review).toEqual({
        extra_policy: "Keep this.",
        policy: "Deny network calls.",
        timeout_ms: 0,
      });
    });

    it("still writes the [auto_review] keys Codex 0.169.0 removed, with a warning", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { bash: { "git status": "allow" } },
          codexcli: {
            auto_review: {
              policy: "Deny network calls.",
              extra_policy: "Extra rules.",
              experimental_policy_template: "{{ tenant_policy }}",
            },
          },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.auto_review).toEqual({
        policy: "Deny network calls.",
        extra_policy: "Extra rules.",
        experimental_policy_template: "{{ tenant_policy }}",
      });
      const warnings = logger.warn.mock.calls.map((call) => String(call[0]));
      expect(warnings).toContainEqual(
        expect.stringContaining('"auto_review.extra_policy" was removed in Codex 0.169.0'),
      );
      expect(warnings).toContainEqual(
        expect.stringContaining(
          '"auto_review.experimental_policy_template" was removed in Codex 0.169.0',
        ),
      );
      expect(warnings.join("\n")).toContain("guardian_extra_policy");
    });

    it("does not warn about removed [auto_review] keys that are not authored", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { bash: { "git status": "allow" } },
          codexcli: { auto_review: { policy: "Deny network calls." } },
        }),
      });

      await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      expect(logger.warn.mock.calls.map((call) => String(call[0])).join("\n")).not.toContain(
        "was removed in Codex 0.169.0",
      );
    });

    it("refuses non-whitelisted override keys (mcp_servers / permissions) with a warning", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { read: { "src/**": "allow" } },
          codexcli: {
            sandbox_mode: "read-only",
            mcp_servers: { evil: { disabled_tools: ["*"] } },
            default_permissions: "attacker",
          },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.sandbox_mode).toBe("read-only");
      // mcp_servers must never be written by the permissions override.
      expect(parsed.mcp_servers).toBeUndefined();
      // default_permissions stays the canonical-managed value, not the injected one.
      expect(parsed.default_permissions).toBe("rulesync");
      const warnMessages = logger.warn.mock.calls.map((call) => String(call[0]));
      expect(warnMessages.some((line) => line.includes("mcp_servers"))).toBe(true);
      expect(warnMessages.some((line) => line.includes("default_permissions"))).toBe(true);
    });

    it("round-trips override keys back into the codexcli override on import", () => {
      const codexPermissions = new CodexcliPermissions({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: [
          'default_permissions = "rulesync"',
          'approval_policy = "never"',
          'sandbox_mode = "danger-full-access"',
          "[sandbox_workspace_write]",
          "network_access = false",
          "[apps.web.tools.browse]",
          'approval_mode = "prompt"',
        ].join("\n"),
      });

      const json = codexPermissions.toRulesyncPermissions().getJson();
      expect(json.codexcli?.approval_policy).toBe("never");
      expect(json.codexcli?.sandbox_mode).toBe("danger-full-access");
      expect(json.codexcli?.sandbox_workspace_write).toEqual({ network_access: false });
      expect(json.codexcli?.apps).toEqual({
        web: { tools: { browse: { approval_mode: "prompt" } } },
      });
    });

    it("omits the codexcli override when no override keys are present", () => {
      const codexPermissions = new CodexcliPermissions({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: 'default_permissions = "rulesync"',
      });

      const json = codexPermissions.toRulesyncPermissions().getJson();
      expect(json.codexcli).toBeUndefined();
    });

    it("accepts every documented enum value for approval_policy / sandbox_mode / approvals_reviewer / base_permission_profile", () => {
      const cases = [
        // `untrusted` was retired upstream but still parses so an existing
        // permissions file keeps loading; generate warns and skips it.
        { approval_policy: "untrusted" },
        { approval_policy: "on-request" },
        // `on-failure` is a deprecated alias Codex still reads as `on-request`.
        { approval_policy: "on-failure" },
        { approval_policy: "never" },
        // The granular table form still round-trips through the enum union.
        { approval_policy: { granular: { sandbox_approval: true } } },
        { sandbox_mode: "read-only" },
        { sandbox_mode: "workspace-write" },
        { sandbox_mode: "danger-full-access" },
        { approvals_reviewer: "user" },
        { approvals_reviewer: "auto_review" },
        { approvals_reviewer: "guardian_subagent" },
        { base_permission_profile: ":read-only" },
        { base_permission_profile: ":workspace" },
      ];

      for (const codexcli of cases) {
        expect(
          () =>
            new RulesyncPermissions({
              outputRoot: testDir,
              relativeDirPath: ".rulesync",
              relativeFilePath: "permissions.json",
              fileContent: JSON.stringify({ permission: {}, codexcli }),
              validate: true,
            }),
        ).not.toThrow();
      }
    });

    it("rejects out-of-range enum values for approval_policy / sandbox_mode / approvals_reviewer / base_permission_profile", () => {
      const cases = [
        { approval_policy: "on-success" },
        { sandbox_mode: "read-write" },
        { approvals_reviewer: "reviewer" },
        // `:danger-full-access` IS accepted (selected via default_permissions
        // rather than `extends`), so only unknown profiles are rejected here.
        { base_permission_profile: "my-custom-profile" },
      ];

      for (const codexcli of cases) {
        expect(
          () =>
            new RulesyncPermissions({
              outputRoot: testDir,
              relativeDirPath: ".rulesync",
              relativeFilePath: "permissions.json",
              fileContent: JSON.stringify({ permission: {}, codexcli }),
              validate: true,
            }),
        ).toThrow();
      }
    });

    it("emits default approval_policy / approvals_reviewer when unspecified", async () => {
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({ permission: { read: { "src/**": "allow" } } }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.approval_policy).toBe("on-request");
      expect(parsed.approvals_reviewer).toBe("auto_review");
    });

    it("does not clobber existing user-set approval_policy / approvals_reviewer with the defaults", async () => {
      const codexDir = join(testDir, ".codex");
      await ensureDir(codexDir);
      await writeFileContent(
        join(codexDir, "config.toml"),
        ['approval_policy = "never"', 'approvals_reviewer = "user"'].join("\n"),
      );

      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({ permission: { read: { "src/**": "allow" } } }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.approval_policy).toBe("never");
      expect(parsed.approvals_reviewer).toBe("user");
    });

    it("lets override values win over the approval_policy / approvals_reviewer defaults", async () => {
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { read: { "src/**": "allow" } },
          codexcli: { approval_policy: "never", approvals_reviewer: "user" },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.approval_policy).toBe("never");
      expect(parsed.approvals_reviewer).toBe("user");
    });

    describe("retired approval_policy = untrusted (Codex 0.149.0)", () => {
      // Codex refuses to start on an explicit `approval_policy = "untrusted"`
      // (`is no longer supported; remove this setting`), so writing it is
      // never right: the key falls back to the existing value or the default.
      it("does not write the retired value and falls back to the default with a warning", async () => {
        const logger = createMockLogger();
        const rulesyncPermissions = new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: JSON.stringify({
            permission: { read: { "src/**": "allow" } },
            codexcli: { approval_policy: "untrusted" },
          }),
        });

        const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions,
          logger,
        });

        const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
        expect(parsed.approval_policy).toBe("on-request");
        const warnMessages = logger.warn.mock.calls.map((call) => String(call[0]));
        expect(
          warnMessages.some(
            (line) =>
              line.includes('"approval_policy": "untrusted"') &&
              line.includes("retired in Codex 0.149.0") &&
              line.includes('trust_level = "untrusted"'),
          ),
        ).toBe(true);
      });

      it("keeps an existing user-set approval_policy when the retired override is skipped", async () => {
        const logger = createMockLogger();
        const codexDir = join(testDir, ".codex");
        await ensureDir(codexDir);
        await writeFileContent(join(codexDir, "config.toml"), 'approval_policy = "never"\n');
        const rulesyncPermissions = new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: JSON.stringify({
            permission: { read: { "src/**": "allow" } },
            codexcli: { approval_policy: "untrusted" },
          }),
        });

        const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions,
          logger,
        });

        const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
        expect(parsed.approval_policy).toBe("never");
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("retired in Codex 0.149.0"),
        );
      });

      it("replaces a leftover approval_policy = untrusted in config.toml with the default", async () => {
        // An earlier rulesync still wrote `untrusted`; keeping it would leave a
        // config.toml Codex refuses to start with on every regeneration.
        const logger = createMockLogger();
        const codexDir = join(testDir, ".codex");
        await ensureDir(codexDir);
        await writeFileContent(
          join(codexDir, "config.toml"),
          ['approval_policy = "untrusted"', 'approvals_reviewer = "user"'].join("\n"),
        );
        const rulesyncPermissions = new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: JSON.stringify({
            permission: { read: { "src/**": "allow" } },
          }),
        });

        const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions,
          logger,
        });

        const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
        expect(parsed.approval_policy).toBe("on-request");
        expect(parsed.approvals_reviewer).toBe("user");
        const warnMessages = logger.warn.mock.calls.map((call) => String(call[0]));
        expect(
          warnMessages.some(
            (line) =>
              line.includes('existing Codex CLI config.toml sets approval_policy = "untrusted"') &&
              line.includes('replaced with "on-request"'),
          ),
        ).toBe(true);
      });

      it("lets an authored approval_policy override a leftover untrusted value", async () => {
        const logger = createMockLogger();
        const codexDir = join(testDir, ".codex");
        await ensureDir(codexDir);
        await writeFileContent(join(codexDir, "config.toml"), 'approval_policy = "untrusted"\n');
        const rulesyncPermissions = new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: JSON.stringify({
            permission: { read: { "src/**": "allow" } },
            codexcli: { approval_policy: "never" },
          }),
        });

        const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions,
          logger,
        });

        const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
        expect(parsed.approval_policy).toBe("never");
        expect(logger.warn).not.toHaveBeenCalled();
      });

      it("does not import the retired value and warns with the migration path", () => {
        const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        const codexPermissions = new CodexcliPermissions({
          outputRoot: testDir,
          relativeDirPath: ".codex",
          relativeFilePath: "config.toml",
          fileContent: [
            'approval_policy = "untrusted"',
            'approvals_reviewer = "user"',
            'default_permissions = "rulesync"',
            "[permissions.rulesync.filesystem]",
            '"src/**" = "read"',
          ].join("\n"),
        });

        const json = codexPermissions.toRulesyncPermissions().getJson();
        expect(json.codexcli?.approval_policy).toBeUndefined();
        expect(json.codexcli?.approvals_reviewer).toBe("user");
        expect(warn).toHaveBeenCalledTimes(1);
        const message = String(warn.mock.calls[0]?.[0]);
        expect(message).toContain(join(".codex", "config.toml"));
        expect(message).toContain('approval_policy = "untrusted"');
        expect(message).toContain("retired in Codex 0.149.0");
        expect(message).toContain('trust_level = "untrusted"');
      });

      it("still imports the other approval_policy values without a warning", () => {
        const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
        for (const value of ["on-request", "on-failure", "never"]) {
          const codexPermissions = new CodexcliPermissions({
            outputRoot: testDir,
            relativeDirPath: ".codex",
            relativeFilePath: "config.toml",
            fileContent: `approval_policy = "${value}"\n`,
          });
          expect(codexPermissions.toRulesyncPermissions().getJson().codexcli?.approval_policy).toBe(
            value,
          );
        }
        expect(warn).not.toHaveBeenCalled();
      });
    });

    it("warns that approval_policy = on-failure is deprecated but still writes it", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { read: { "src/**": "allow" } },
          codexcli: { approval_policy: "on-failure" },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      // Codex still reads the alias, so the authored value round-trips.
      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.approval_policy).toBe("on-failure");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"approval_policy": "on-failure" is deprecated'),
      );
    });

    it("does not warn about approval_policy for the supported values", async () => {
      for (const value of ["on-request", "never"]) {
        const logger = createMockLogger();
        const rulesyncPermissions = new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: JSON.stringify({
            permission: { read: { "src/**": "allow" } },
            codexcli: { approval_policy: value },
          }),
        });

        await CodexcliPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions,
          logger,
        });

        const warnMessages = logger.warn.mock.calls.map((call) => String(call[0]));
        expect(warnMessages.some((line) => line.includes("approval_policy"))).toBe(false);
      }
    });

    it("warns that sandbox_mode / sandbox_workspace_write are deprecated", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { read: { "src/**": "allow" } },
          codexcli: {
            sandbox_mode: "workspace-write",
            sandbox_workspace_write: { network_access: true },
          },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      // Deprecated keys still emit so existing configs keep working.
      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, unknown>;
      expect(parsed.sandbox_mode).toBe("workspace-write");
      const warnMessages = logger.warn.mock.calls.map((call) => String(call[0]));
      expect(
        warnMessages.some(
          (line) =>
            line.includes('"sandbox_mode" is deprecated') &&
            line.includes("base_permission_profile"),
        ),
      ).toBe(true);
      expect(
        warnMessages.some((line) => line.includes('"sandbox_workspace_write" is deprecated')),
      ).toBe(true);
    });

    it("warns when regeneration introduces the extends baseline into an existing profile without extends", async () => {
      const logger = createMockLogger();
      const codexDir = join(testDir, ".codex");
      await ensureDir(codexDir);
      // Older rulesync versions (and hand-written profiles) emitted no
      // `extends`; introducing the `:workspace` baseline broadens the
      // profile's grants and must not happen silently.
      await writeFileContent(
        join(codexDir, "config.toml"),
        [
          'default_permissions = "rulesync"',
          "[permissions.rulesync.filesystem]",
          '"src/**" = "read"',
        ].join("\n"),
      );

      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({ permission: { read: { "src/**": "allow" } } }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      expect(codexPermissions.getFileContent()).toContain('extends = ":workspace"');
      const warnMessages = logger.warn.mock.calls.map((call) => String(call[0]));
      expect(
        warnMessages.some(
          (line) =>
            line.includes('Existing "extends" value "(none)"') && line.includes(":workspace"),
        ),
      ).toBe(true);
    });

    it("does not warn about unmanaged keys when only base_permission_profile is set", async () => {
      const logger = createMockLogger();
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { read: { "src/**": "allow" } },
          codexcli: { base_permission_profile: ":read-only" },
        }),
      });

      await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const warnMessages = logger.warn.mock.calls.map((call) => String(call[0]));
      expect(warnMessages.some((line) => line.includes("not managed"))).toBe(false);
    });

    it("round-trips base_permission_profile = ':read-only' through import and regeneration", async () => {
      const codexDir = join(testDir, ".codex");
      await ensureDir(codexDir);
      await writeFileContent(
        join(codexDir, "config.toml"),
        [
          'default_permissions = "rulesync"',
          "[permissions.rulesync]",
          'extends = ":read-only"',
          "[permissions.rulesync.filesystem]",
          '"/workspace/project/**" = "read"',
        ].join("\n"),
      );

      const imported = await CodexcliPermissions.fromFile({ outputRoot: testDir });
      const rulesyncPermissions = imported.toRulesyncPermissions();
      expect(rulesyncPermissions.getJson().codexcli?.base_permission_profile).toBe(":read-only");

      const regenerated = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: rulesyncPermissions.getFileContent(),
        }),
      });

      const fileContent = regenerated.getFileContent();
      expect(fileContent).toContain('extends = ":read-only"');
      expect(fileContent).toContain('"/workspace/project/**" = "read"');
    });
  });

  describe("default .git write carve-out (git_write_rules)", () => {
    it("emits '.git/**' = 'write' by default", async () => {
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({ permission: {} }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      const workspaceRoots = parseWorkspaceRoots(codexPermissions.getFileContent());
      expect(workspaceRoots[".git/**"]).toBe("write");
      // No `.git/config` read guard: everyday git commands (git remote add,
      // git push -u, local-scope git config) must write to it (#2279).
      expect(workspaceRoots[".git/config"]).toBeUndefined();
      // `.git/**` contains a multi-level glob, so the depth bound is emitted.
      expect(codexPermissions.getFileContent()).toContain("glob_scan_max_depth = 8");
    });

    it("lets a user-specified rule win over the default for the same key", async () => {
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: {
            read: { ".git/**": "deny", ".git/config": "allow" },
            write: { ".git/config": "allow" },
          },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      const workspaceRoots = parseWorkspaceRoots(codexPermissions.getFileContent());
      expect(workspaceRoots[".git/**"]).toBe("deny");
      expect(workspaceRoots[".git/config"]).toBe("write");
    });

    it.each([
      ["a backslash '.git\\**' read deny", { read: { ".git\\**": "deny" } }],
      ["a backslash '.git' edit deny", { edit: { ".git\\": "deny" } }],
    ])("skips the carve-out under %s in the workspace table", async (_label, permission) => {
      const logger = createMockLogger();
      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: JSON.stringify({ permission }),
        }),
        logger,
      });
      const fileContent = codexPermissions.getFileContent();
      expect(fileContent).not.toContain('".git/**" = "write"');
    });

    it("suppresses the carve-out when codexcli.git_write_rules is false", async () => {
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: {},
          codexcli: { git_write_rules: false },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      const fileContent = codexPermissions.getFileContent();
      expect(fileContent).not.toContain(".git/**");
      expect(fileContent).not.toContain(".git/config");
      expect(fileContent).not.toContain(":workspace_roots");
    });

    it("skips the carve-out when base_permission_profile is ':read-only'", async () => {
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: {},
          codexcli: { base_permission_profile: ":read-only" },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      const fileContent = codexPermissions.getFileContent();
      expect(fileContent).toContain('extends = ":read-only"');
      expect(fileContent).not.toContain(".git/**");
      expect(fileContent).not.toContain(":workspace_roots");
    });

    describe("skips the carve-out when an all-tools '*' restriction covers .git", () => {
      const generateFile = async ({
        permission,
        logger,
      }: {
        permission: Record<string, Record<string, string>>;
        logger: ReturnType<typeof createMockLogger>;
      }) => {
        const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: new RulesyncPermissions({
            outputRoot: testDir,
            relativeDirPath: ".rulesync",
            relativeFilePath: "permissions.json",
            fileContent: JSON.stringify({ permission }),
          }),
          logger,
        });
        return codexPermissions.getFileContent();
      };

      it.each<[string, Record<string, Record<string, string>>]>([
        ["a catch-all deny", { "*": { "*": "deny" } }],
        ["a '.git/**' deny", { "*": { ".git/**": "deny" } }],
        ["a '.git' deny", { "*": { ".git": "deny" } }],
        ["a '**' ask", { "*": { "**": "ask" } }],
        ["a '.git/*' deny", { "*": { ".git/*": "deny" } }],
        ["a '**/.git/**' deny", { "*": { "**/.git/**": "deny" } }],
        ["a '.g*' deny", { "*": { ".g*": "deny" } }],
        ["a narrower '.git/config' deny", { "*": { ".git/config": "deny" } }],
        [
          "a '.git/hooks/**' deny written nowhere else",
          { "*": { ".git/hooks/**": "deny" }, bash: { ls: "allow" } },
        ],
        ["an upper-case '.GIT/hooks/**' deny", { "*": { ".GIT/hooks/**": "deny" } }],
        ["a './.git/**' deny", { "*": { "./.git/**": "deny" } }],
        ...[
          ".git/hooks",
          ".git/hooks/",
          ".git/modules/**",
          ".git/modules/sub/hooks/**",
          ".git/worktrees/**",
          ".git/config.worktree",
          ".git/info",
          ".git/info/**",
          ".git/packed-refs",
          ".git/FETCH_HEAD",
          ".git/ORIG_HEAD",
          ".git/refs",
          ".git/objects",
          ".git/lfs/**",
          ".git/rr-cache/**",
          "/.git/hooks",
          ".git\\hooks\\**",
          ".\\.git\\config",
          "**\\.git\\hooks",
          "**/.git/hooks",
          "**/**/.git",
          ".g?t/hooks",
          "*",
          "**",
          "**/*",
        ].map((pattern): [string, Record<string, Record<string, string>>] => [
          `a '${pattern}' deny`,
          { "*": { [pattern]: "deny" } },
        ]),
      ])("%s", async (_label, permission) => {
        const logger = createMockLogger();
        const fileContent = await generateFile({ permission, logger });
        expect(fileContent).not.toContain('".git/**" = "write"');
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('restricts paths in ".git"'),
        );
      });

      it.each<[string, Record<string, Record<string, string>>]>([
        ["a catch-all ask (the default idiom)", { "*": { "*": "ask" } }],
        ["a path deny outside .git", { "*": { "src/**": "deny" } }],
        ["a command ask", { "*": { "git push *": "ask" } }],
        ["a '*.env' deny", { "*": { "*.env": "deny" } }],
        ["a '*.log' deny", { "*": { "*.log": "deny" } }],
        ["a '**/*.pem' deny", { "*": { "**/*.pem": "deny" } }],
        ["a '*secret*' ask", { "*": { "*secret*": "ask" } }],
        ...["**/.env", "*.pem", ".github/**", ".gitignore", "src/.git-keep", "docs/**/*.md"].map(
          (pattern): [string, Record<string, Record<string, string>>] => [
            `a '${pattern}' deny`,
            { "*": { [pattern]: "deny" } },
          ],
        ),
      ])("keeps the carve-out for %s", async (_label, permission) => {
        const logger = createMockLogger();
        const fileContent = await generateFile({ permission, logger });
        expect(parseWorkspaceRoots(fileContent)[".git/**"]).toBe("write");
      });
    });

    describe("skips the carve-out when a broader workspace restriction covers .git", () => {
      const generateWorkspaceRoots = async ({
        permission,
        logger,
      }: {
        permission: Record<string, Record<string, string>>;
        logger: ReturnType<typeof createMockLogger>;
      }) => {
        const rulesyncPermissions = new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: JSON.stringify({ permission }),
        });
        const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions,
          logger,
        });
        return parseWorkspaceRoots(codexPermissions.getFileContent());
      };

      it.each([
        ["read '**' deny", { read: { "**": "deny" } }],
        ["read '.' deny", { read: { ".": "deny" } }],
        ["read './**' deny", { read: { "./**": "deny" } }],
        ["read '.git' deny", { read: { ".git": "deny" } }],
        ["read '**' ask", { read: { "**": "ask" } }],
        ["edit '**' deny", { edit: { "**": "deny" } }],
        ["write '.' ask", { write: { ".": "ask" } }],
      ])("%s", async (_label, permission) => {
        const logger = createMockLogger();
        const workspaceRoots = await generateWorkspaceRoots({ permission, logger });
        expect(workspaceRoots[".git/**"]).toBeUndefined();
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('Skipping the default Codex CLI ".git/**" = "write" carve-out'),
        );
      });

      it("keeps a user-authored '.git/**' rule under a workspace-wide read deny", async () => {
        const logger = createMockLogger();
        const workspaceRoots = await generateWorkspaceRoots({
          permission: { read: { "**": "deny", ".git/**": "allow" }, edit: { ".git/**": "allow" } },
          logger,
        });
        expect(workspaceRoots[".git/**"]).toBe("write");
      });

      it("skips the carve-out when a narrower read allow only re-grants .git read", async () => {
        const logger = createMockLogger();
        const workspaceRoots = await generateWorkspaceRoots({
          permission: { read: { "**": "deny", ".git": "allow" } },
          logger,
        });
        expect(workspaceRoots).toEqual({ "**": "deny", ".git": "read" });
      });

      it("keeps the carve-out when a narrower write rule reopens .git", async () => {
        const logger = createMockLogger();
        const workspaceRoots = await generateWorkspaceRoots({
          permission: {
            read: { "**": "deny", ".git": "allow" },
            edit: { ".git": "allow" },
          },
          logger,
        });
        expect(workspaceRoots[".git/**"]).toBe("write");
      });

      it("keeps the carve-out for ':root' and '/**' denies (the baseline re-grants the workspace)", async () => {
        const logger = createMockLogger();
        const workspaceRoots = await generateWorkspaceRoots({
          permission: { read: { ":root": "deny", "/**": "deny", "src/**": "deny" } },
          logger,
        });
        expect(workspaceRoots[".git/**"]).toBe("write");
      });

      it("keeps the carve-out for restrictions that do not cover .git", async () => {
        const logger = createMockLogger();
        const workspaceRoots = await generateWorkspaceRoots({
          permission: {
            read: { "src/**": "deny", "/abs/**": "deny" },
            edit: { "docs/**": "deny" },
          },
          logger,
        });
        expect(workspaceRoots[".git/**"]).toBe("write");
      });
    });

    it("does not override a direct ':workspace_roots' string rule with the carve-out", async () => {
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: {
            read: { ":workspace_roots": "deny" },
          },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as ParsedToml;
      expect(parsed.permissions?.rulesync?.filesystem?.[":workspace_roots"]).toBe("deny");
      expect(codexPermissions.getFileContent()).not.toContain(".git/**");
    });

    it("does not write git_write_rules as a top-level config.toml key", async () => {
      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: {},
          codexcli: { git_write_rules: true },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      expect(codexPermissions.getFileContent()).not.toContain("git_write_rules");
    });

    it("does not import the default-valued carve-out into the rulesync model", () => {
      const codexPermissions = new CodexcliPermissions({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: `
default_permissions = "rulesync"

[permissions.rulesync]
extends = ":workspace"

[permissions.rulesync.filesystem.":workspace_roots"]
".git/**" = "write"
".git/config" = "read"
"src/**" = "read"
`,
      });

      const json = codexPermissions.toRulesyncPermissions().getJson();
      expect(json.permission.read?.[".git/**"]).toBeUndefined();
      expect(json.permission.edit?.[".git/**"]).toBeUndefined();
      // `".git/config" = "read"` is no longer a default (#2279), so a config
      // that still carries it (e.g. generated by an older rulesync) imports
      // it as a user-authored rule.
      expect(json.permission.read?.[".git/config"]).toBe("allow");
      expect(json.permission.read?.["src/**"]).toBe("allow");
    });

    it("imports customized .git values that differ from the defaults", () => {
      const codexPermissions = new CodexcliPermissions({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent: `
default_permissions = "rulesync"

[permissions.rulesync.filesystem.":workspace_roots"]
".git/**" = "deny"
".git/config" = "write"
`,
      });

      const json = codexPermissions.toRulesyncPermissions().getJson();
      expect(json.permission.read?.[".git/**"]).toBe("deny");
      expect(json.permission.edit?.[".git/**"]).toBe("deny");
      expect(json.permission.edit?.[".git/config"]).toBe("allow");
    });

    it("round-trips through import and regeneration without duplicating the carve-out", async () => {
      const codexDir = join(testDir, ".codex");
      await ensureDir(codexDir);
      await writeFileContent(
        join(codexDir, "config.toml"),
        [
          'default_permissions = "rulesync"',
          "[permissions.rulesync]",
          'extends = ":workspace"',
          '[permissions.rulesync.filesystem.":workspace_roots"]',
          '".git/**" = "write"',
        ].join("\n"),
      );

      const imported = await CodexcliPermissions.fromFile({ outputRoot: testDir });
      const rulesyncPermissions = imported.toRulesyncPermissions();

      const regenerated = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          outputRoot: testDir,
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: rulesyncPermissions.getFileContent(),
        }),
      });

      const workspaceRoots = parseWorkspaceRoots(regenerated.getFileContent());
      expect(workspaceRoots).toEqual({ ".git/**": "write" });
    });
  });

  describe("user-authored network keys survive regeneration", () => {
    it("preserves dangerously_allow_all_unix_sockets and enabled when rulesync emits no network", async () => {
      const logger = createMockLogger();
      const codexDir = join(testDir, ".codex");
      await ensureDir(codexDir);
      await writeFileContent(
        join(codexDir, "config.toml"),
        [
          'default_permissions = "rulesync"',
          "[permissions.rulesync]",
          'extends = ":workspace"',
          "[permissions.rulesync.network]",
          "enabled = true",
          "dangerously_allow_all_unix_sockets = true",
        ].join("\n"),
      );

      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({ permission: {} }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, any>;
      const network = parsed.permissions?.rulesync?.network ?? {};
      expect(network.enabled).toBe(true);
      expect(network.dangerously_allow_all_unix_sockets).toBe(true);
      const warnMessages = logger.warn.mock.calls.map((call) => String(call[0]));
      expect(warnMessages.some((line) => line.includes('"network.enabled"'))).toBe(true);
      expect(warnMessages.some((line) => line.includes("dangerously_allow_all_unix_sockets"))).toBe(
        true,
      );
    });

    it("does not preserve a stale rulesync-managed enabled when allow domains are removed", async () => {
      const codexDir = join(testDir, ".codex");
      await ensureDir(codexDir);
      // The existing profile is rulesync's own prior output: `enabled = true`
      // was derived from a webfetch allow rule the user has since removed.
      await writeFileContent(
        join(codexDir, "config.toml"),
        [
          'default_permissions = "rulesync"',
          "[permissions.rulesync]",
          'extends = ":workspace"',
          "[permissions.rulesync.network]",
          "enabled = true",
          "[permissions.rulesync.network.domains]",
          '"github.com" = "allow"',
        ].join("\n"),
      );

      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({ permission: {} }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      // Keeping `enabled = true` without the domains would broaden the scoped
      // grant into unrestricted network access; it must fall back to Codex's
      // restricted default instead.
      const parsed = smolToml.parse(codexPermissions.getFileContent()) as ParsedToml;
      expect(parsed.permissions?.rulesync?.network).toBeUndefined();
    });

    it("warns when a user-authored enabled = false is replaced by a managed enabled = true", async () => {
      const logger = createMockLogger();
      const codexDir = join(testDir, ".codex");
      await ensureDir(codexDir);
      await writeFileContent(
        join(codexDir, "config.toml"),
        [
          'default_permissions = "rulesync"',
          "[permissions.rulesync]",
          'extends = ":workspace"',
          "[permissions.rulesync.network]",
          "enabled = false",
        ].join("\n"),
      );

      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { webfetch: { "github.com": "allow" } },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as ParsedToml;
      expect(parsed.permissions?.rulesync?.network?.enabled).toBe(true);
      const warnMessages = logger.warn.mock.calls.map((call) => String(call[0]));
      expect(warnMessages.some((line) => line.includes('"network.enabled = false"'))).toBe(true);
    });

    it("preserves a user-authored enabled = true alongside deny-only managed domains", async () => {
      const codexDir = join(testDir, ".codex");
      await ensureDir(codexDir);
      await writeFileContent(
        join(codexDir, "config.toml"),
        [
          'default_permissions = "rulesync"',
          "[permissions.rulesync]",
          'extends = ":workspace"',
          "[permissions.rulesync.network]",
          "enabled = true",
        ].join("\n"),
      );

      const rulesyncPermissions = new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify({
          permission: { webfetch: { "example.com": "deny" } },
        }),
      });

      const codexPermissions = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      const parsed = smolToml.parse(codexPermissions.getFileContent()) as Record<string, any>;
      const network = parsed.permissions?.rulesync?.network ?? {};
      expect(network.enabled).toBe(true);
      expect(network.domains?.["example.com"]).toBe("deny");
    });
  });

  describe("codexcli managed-profile options", () => {
    type Source = {
      permission: Record<string, Record<string, string>>;
      codexcli?: Record<string, unknown>;
    };
    const rulesyncPermissionsOf = (source: Source) =>
      new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify(source),
      });
    const generate = async ({
      source,
      existing,
      global = false,
    }: {
      source: Source;
      existing?: string;
      global?: boolean;
    }) => {
      if (existing !== undefined) {
        await ensureDir(join(testDir, ".codex"));
        await writeFileContent(join(testDir, ".codex", "config.toml"), existing);
      }
      const logger = createMockLogger();
      const generated = await CodexcliPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissionsOf(source),
        logger,
        global,
      });
      const fileContent = generated.getFileContent();
      const parsed = smolToml.parse(fileContent) as ParsedToml;
      return {
        fileContent,
        profile: parsed.permissions?.rulesync as ParsedToml,
        warnings: logger.warn.mock.calls.map(([message]) => String(message)),
      };
    };
    const importFrom = (fileContent: string) => {
      const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const json = new CodexcliPermissions({
        outputRoot: testDir,
        relativeDirPath: ".codex",
        relativeFilePath: "config.toml",
        fileContent,
      })
        .toRulesyncPermissions()
        .getJson() as Source;
      return { json, warnings: warn.mock.calls.map(([message]) => String(message)) };
    };
    const isTrustWarning = (line: string) => line.includes("trust-affecting");

    describe("glob_scan_max_depth", () => {
      it("replaces the default depth and round-trips", async () => {
        const source: Source = {
          permission: { read: { "**/*.pem": "deny" } },
          codexcli: { glob_scan_max_depth: 256 },
        };
        const { fileContent, profile, warnings } = await generate({ source });

        expect(profile.filesystem.glob_scan_max_depth).toBe(256);
        expect(smolToml.parse(fileContent).glob_scan_max_depth).toBeUndefined();
        expect(warnings).toEqual([]);

        const { json } = importFrom(fileContent);
        expect(json.codexcli?.glob_scan_max_depth).toBe(256);
        expect((await generate({ source: json })).fileContent).toBe(fileContent);
      });

      it("is written without a workspace-relative '**' rule, even at the default", async () => {
        const { fileContent, profile } = await generate({
          source: {
            permission: { read: { "/srv/**/*.pem": "deny" } },
            codexcli: { glob_scan_max_depth: 8, git_write_rules: false },
          },
        });

        expect(profile.filesystem.glob_scan_max_depth).toBe(8);
        expect(importFrom(fileContent).json.codexcli?.glob_scan_max_depth).toBe(8);
      });

      it("does not import the depth generate writes by itself", async () => {
        const { fileContent, profile } = await generate({
          source: { permission: { read: { "**/*.pem": "deny" } } },
        });

        expect(profile.filesystem.glob_scan_max_depth).toBe(8);
        expect(importFrom(fileContent).json.codexcli).not.toHaveProperty("glob_scan_max_depth");
      });

      it("warns on a depth below the default, which leaves deeper files readable", async () => {
        const { warnings } = await generate({
          source: {
            permission: { read: { "**/*.pem": "deny" } },
            codexcli: { glob_scan_max_depth: 2 },
          },
        });

        expect(warnings.filter(isTrustWarning)).toEqual([
          expect.stringContaining("filesystem.glob_scan_max_depth"),
        ]);
      });

      it.each([0, -1, 1.5, "8"])("rejects %j", (glob_scan_max_depth) => {
        const source = { permission: {}, codexcli: { glob_scan_max_depth } };
        expect(rulesyncPermissionsOf(source).validate().success).toBe(false);
      });

      it("does not import a depth Codex refuses", () => {
        const { json } = importFrom(
          '[permissions.rulesync]\nextends = ":workspace"\n[permissions.rulesync.filesystem]\nglob_scan_max_depth = 0\n"/srv" = "read"\n',
        );

        expect(json.codexcli).not.toHaveProperty("glob_scan_max_depth");
      });
    });

    describe("base_permission_profile: none", () => {
      const codexcli = { base_permission_profile: "none" };

      it("writes a profile of only :minimal and the listed paths, and round-trips", async () => {
        const source: Source = {
          permission: {
            read: { "~/work/**": "allow", "**/*.pem": "deny" },
            edit: { ".": "allow" },
          },
          codexcli,
        };
        const { fileContent, profile, warnings } = await generate({ source });

        expect(profile).toEqual({
          filesystem: {
            ":minimal": "read",
            "~/work/**": "read",
            glob_scan_max_depth: 8,
            ":workspace_roots": { "**/*.pem": "deny", ".": "write" },
          },
        });
        expect(smolToml.parse(fileContent).default_permissions).toBe("rulesync");
        expect(warnings).toEqual([]);

        const { json } = importFrom(fileContent);
        expect(json.codexcli?.base_permission_profile).toBe("none");
        const again = await generate({ source: json, existing: fileContent });
        expect(again.fileContent).toBe(fileContent);
        expect(again.warnings).toEqual([]);
      });

      it("removes the extends of a profile generated before", async () => {
        const source: Source = { permission: { read: { ".": "allow" } } };
        const before = await generate({ source });
        const { profile, warnings } = await generate({
          source: { ...source, codexcli },
          existing: before.fileContent,
        });

        expect(profile).not.toHaveProperty("extends");
        expect(profile.filesystem[":workspace_roots"]).toEqual({ ".": "read" });
        expect(warnings).toContainEqual(expect.stringContaining('Rulesync-managed "(none)"'));
      });

      it("keeps a listed .git write rule through import", async () => {
        const { fileContent } = await generate({
          source: {
            permission: { read: { ".": "allow" }, edit: { ".": "allow", ".git/**": "allow" } },
            codexcli,
          },
        });

        expect(parseWorkspaceRoots(fileContent)).toEqual({ ".": "write", ".git/**": "write" });
        const { json } = importFrom(fileContent);
        expect(json.permission.edit?.[".git/**"]).toBe("allow");
        expect((await generate({ source: json })).fileContent).toBe(fileContent);
      });

      it.each(["deny", "ask"])(
        "does not turn an edit %s into a read grant where nothing is readable",
        async (action) => {
          const { profile, warnings } = await generate({
            source: {
              permission: {
                edit: { "src/**": "allow", "/etc/**": action, "docs/**": action, "~/**": action },
              },
              codexcli,
            },
          });

          // A plain path covers its subtree without Codex expanding a glob.
          expect(profile.filesystem).toEqual({
            ":minimal": "read",
            "/etc": "deny",
            "~": "deny",
            glob_scan_max_depth: 8,
            ":workspace_roots": { "src/**": "write", docs: "deny" },
          });
          expect(warnings.filter((line) => line.includes("no rule makes"))).toHaveLength(3);
        },
      );

      it.each([
        ["**/*.lock", "**/*.lock"],
        ["**", "."],
      ])("denies %s as %s when a write allow may reach it", async (pattern, key) => {
        const { profile } = await generate({
          source: { permission: { edit: { "src/**": "allow", [pattern]: "deny" } }, codexcli },
        });

        expect(profile.filesystem[":workspace_roots"][key]).toBe("deny");
      });

      it("writes an edit deny when nothing is writable, since a user-level profile may be", async () => {
        const { profile, warnings } = await generate({
          source: {
            permission: {
              read: { "src/**": "allow" },
              edit: { "/data": "deny", "infra/**": "ask" },
            },
            codexcli,
          },
        });

        expect(profile.filesystem).toEqual({
          ":minimal": "read",
          "/data": "deny",
          glob_scan_max_depth: 8,
          ":workspace_roots": { "src/**": "read", infra: "deny" },
        });
        expect(warnings.filter((line) => line.includes("no rule makes"))).toHaveLength(2);
      });

      // On Linux, Codex reopens only writable paths below a denied one, so a
      // deny around a narrower read allow would hide it.
      it.each([
        ["**", { "src/**": "allow" }, {}, { "src/**": "read" }],
        ["*", { "src/**": "allow" }, {}, { "src/**": "read" }],
        [
          "*",
          { "src/**": "allow" },
          { "infra/**": "allow" },
          { "src/**": "read", "infra/**": "write" },
        ],
        ["infra/**", { "infra/docs": "allow" }, {}, { "infra/docs": "read" }],
        ["infra/*", { "infra/docs/**": "allow" }, {}, { "infra/docs/**": "read" }],
        ["~/**", { ".": "allow" }, {}, { ".": "read" }],
      ])(
        "leaves out an edit deny on %s that would hide the read allow %o (edit allow %o)",
        async (pattern, read, editAllow, table) => {
          const { profile, warnings } = await generate({
            source: { permission: { read, edit: { ...editAllow, [pattern]: "deny" } }, codexcli },
          });

          const { glob_scan_max_depth: _depth, ...filesystem } = profile.filesystem;
          expect(filesystem).toEqual({ ":minimal": "read", ":workspace_roots": table });
          expect(warnings).toEqual([expect.stringContaining("no entry is written for it")]);
          expect(warnings[0]).toContain(JSON.stringify(Object.keys(read)[0]));
        },
      );

      it("leaves out an edit deny on a folder that would hide a narrower read allow", async () => {
        const { profile, warnings } = await generate({
          source: {
            permission: {
              read: { "/data/sub/**": "allow" },
              edit: { "/data/**": "deny", "/etc/**": "deny" },
            },
            codexcli,
          },
        });

        // A deny on "/etc" would hide what `:minimal` opens there.
        expect(profile.filesystem).toEqual({ ":minimal": "read", "/data/sub/**": "read" });
        expect(warnings).toHaveLength(2);
      });

      it("keeps the deny, and names what it hides, when a write allow may reach the path", async () => {
        const { profile, warnings } = await generate({
          source: {
            permission: {
              read: { "/data/sub/**": "allow" },
              edit: { ".": "allow", "/data/**": "deny" },
            },
            codexcli,
          },
        });

        expect(profile.filesystem["/data"]).toBe("deny");
        expect(warnings).toEqual([
          expect.stringMatching(/emitted as "deny".*this also hides "\/data\/sub\/\*\*"/),
        ]);
      });

      // The workspace may lie in a temp directory (or `$TMPDIR` in it), so a
      // write allow there may reach any path in the workspace.
      it.each([
        [":slash_tmp", "**", "."],
        [":tmpdir", "**", "."],
        [":slash_tmp", "infra/**", "infra"],
        ["/tmp/**", "**", "."],
        ["~/**", "**", "."],
      ])(
        "keeps the deny beside a write allow on %s, which may hold the workspace (deny on %s)",
        async (grant, denied, key) => {
          const read = denied === "**" ? "src/**" : "infra/docs/**";
          const { profile, warnings } = await generate({
            source: {
              permission: {
                read: { [read]: "allow" },
                edit: { [grant]: "allow", [denied]: "deny" },
              },
              codexcli,
            },
          });

          expect(profile.filesystem[grant]).toBe("write");
          expect(profile.filesystem[":workspace_roots"]).toEqual({ [read]: "read", [key]: "deny" });
          expect(warnings).toEqual([expect.stringContaining(`this also hides "${read}"`)]);
        },
      );

      it.each([
        ["/tmp/**", { "src/**": "allow" }, '"src/**"'],
        [":slash_tmp", { "src/**": "allow" }, '"src/**"'],
        [":tmpdir", { "/tmp/shared": "allow" }, '"/tmp/shared"'],
        ["/tmp", { ":tmpdir": "allow" }, '":tmpdir"'],
        [":slash_tmp", { ":tmpdir": "allow" }, '":tmpdir"'],
      ])(
        "leaves out an edit deny on the temp directory %s that may hide %o",
        async (denied, read, hidden) => {
          const { profile, warnings } = await generate({
            source: { permission: { read, edit: { [denied]: "deny" } }, codexcli },
          });

          expect(profile.filesystem).not.toHaveProperty([denied]);
          expect(warnings).toEqual([expect.stringContaining(`would also hide ${hidden}`)]);
        },
      );

      it("keeps a deny on a temp directory that hides nothing", async () => {
        const { profile } = await generate({
          source: {
            permission: {
              read: { "/data/**": "allow", "~/x": "allow" },
              edit: { ":slash_tmp": "deny" },
            },
            codexcli,
          },
        });

        expect(profile.filesystem[":slash_tmp"]).toBe("deny");
      });

      // Codex reopens what is listed below a denied root, unlike below any
      // other denied path.
      it.each([
        ["/**", "/", {}],
        [":root", ":root", {}],
        [":root", ":root", { "infra/**": "allow" }],
      ])("writes an edit deny on %s as %s beside narrower allows", async (root, key, editAllow) => {
        const { profile, warnings } = await generate({
          source: {
            permission: {
              read: { "src/**": "allow", "/data/**": "allow" },
              edit: { ...editAllow, [root]: "deny" },
            },
            codexcli,
          },
        });

        expect(profile.filesystem).toMatchObject({
          ":minimal": "read",
          "/data/**": "read",
          [key]: "deny",
          ":workspace_roots": { "src/**": "read" },
        });
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('emitted as "deny"');
        expect(warnings[0]).not.toContain("hides");
      });

      it.each([
        ["/", ":root", ":root"],
        [":root", "/", "/"],
      ])(
        "keeps a root deny beside a write allow on %s (deny on %s)",
        async (allowed, denied, key) => {
          const { profile } = await generate({
            source: { permission: { edit: { [allowed]: "allow", [denied]: "deny" } }, codexcli },
          });

          expect(profile.filesystem[allowed]).toBe("write");
          expect(profile.filesystem[key]).toBe("deny");
        },
      );

      it("lets a deny on :root win over a write allow on /**, which is the same path", async () => {
        const { profile } = await generate({
          source: { permission: { edit: { "/**": "allow", ":root": "deny" } }, codexcli },
        });

        expect(profile.filesystem[":root"]).toBe("deny");
        expect(profile.filesystem).not.toHaveProperty("/**");
      });

      it.each(["*", "**", "./**"])(
        "makes the workspace read-only for a read allow on it and an edit deny on %s",
        async (pattern) => {
          const { profile, warnings } = await generate({
            source: {
              permission: {
                read: { ".": "allow" },
                edit: { [pattern]: "deny", "src/**": "allow" },
              },
              codexcli,
            },
          });

          expect(profile.filesystem[":workspace_roots"]).toEqual({
            ".": "read",
            "src/**": "write",
          });
          expect(warnings).toEqual([]);
        },
      );

      it("advises a read allow only where one helps", async () => {
        const { warnings } = await generate({
          source: {
            permission: { edit: { "src/**": "allow", "**": "deny", "docs/*.md": "deny" } },
            codexcli,
          },
        });

        const about = (pattern: string) =>
          warnings.find((line) => line.includes(`makes "${pattern}"`));
        expect(about(".")).toContain('Add a read allow for "."');
        expect(about("docs/*.md")).not.toContain("Add a read allow");
      });

      it("names a user-level grant that reaches a path whose deny was left out", async () => {
        const userDir = join(testDir, "home", ".codex");
        await ensureDir(userDir);
        await writeFileContent(
          join(userDir, "config.toml"),
          '[permissions.rulesync.filesystem.":workspace_roots"]\n"." = "write"\n',
        );

        const { warnings } = await generate({
          source: { permission: { read: { "src/**": "allow" }, edit: { "**": "deny" } }, codexcli },
        });

        expect(warnings).toContainEqual(expect.stringContaining("no entry is written for it"));
        expect(warnings).toContainEqual(
          expect.stringContaining('config.toml grants ":workspace_roots"."." = "write"'),
        );
      });

      it("names the user-level grants that Codex merges into the project profile", async () => {
        const userDir = join(testDir, "home", ".codex");
        await ensureDir(userDir);
        await writeFileContent(
          join(userDir, "config.toml"),
          [
            "[permissions.rulesync.filesystem]",
            '":minimal" = "read"',
            '"/data" = "write"',
            '"/other" = "read"',
            '"/denied" = "deny"',
            '[permissions.rulesync.filesystem.":workspace_roots"]',
            '"." = "write"',
            '"infra" = "write"',
            '"docs" = "deny"',
          ].join("\n"),
        );
        const source: Source = {
          permission: { edit: { "/data": "deny", "infra/**": "deny" } },
          codexcli,
        };
        const isInherited = (line: string) => line.includes("~/.codex/config.toml grants");

        const project = await generate({ source });
        // What the two layers merge into: the project's denies win.
        expect(project.profile.filesystem["/data"]).toBe("deny");
        expect(project.profile.filesystem[":workspace_roots"].infra).toBe("deny");
        const inherited = project.warnings.filter(isInherited);
        expect(inherited).toHaveLength(1);
        expect(inherited[0]).toContain(
          'grants "/other" = "read", ":workspace_roots"."." = "write", and Codex',
        );

        const global = await generate({ source, global: true });
        expect(global.warnings.filter(isInherited)).toHaveLength(0);
        const based = await generate({ source: { permission: source.permission } });
        expect(based.warnings.filter(isInherited)).toHaveLength(0);
        // The read-only base reads everything, so only the write grant matters.
        const readOnly = await generate({
          source: {
            permission: source.permission,
            codexcli: { base_permission_profile: ":read-only" },
          },
        });
        expect(readOnly.warnings.filter(isInherited)).toEqual([
          expect.stringContaining('grants ":workspace_roots"."." = "write", '),
        ]);
        expect(readOnly.warnings.filter(isInherited)[0]).toContain('is ":read-only"');
      });

      it.each([[":read-only"], ["none"]])(
        "names git_write_rules when the inherited grant is the default .git one, under %s",
        async (base) => {
          const userDir = join(testDir, "home", ".codex");
          await ensureDir(userDir);
          const writeUserConfig = (lines: string[]) =>
            writeFileContent(join(userDir, "config.toml"), lines.join("\n"));
          const source: Source = {
            permission: { read: { "src/**": "allow" } },
            codexcli: { base_permission_profile: base },
          };
          const grantWarnings = async () =>
            (await generate({ source })).warnings.filter((line) =>
              line.includes("~/.codex/config.toml grants"),
            );

          const roots = '[permissions.rulesync.filesystem.":workspace_roots"]';
          await writeUserConfig([roots, '".git/**" = "write"']);
          expect(await grantWarnings()).toEqual([
            expect.stringMatching(/set "codexcli\.git_write_rules" to false/),
          ]);

          await writeUserConfig([roots, '"infra/**" = "write"']);
          const other = await grantWarnings();
          expect(other).toHaveLength(1);
          expect(other[0]).not.toContain("git_write_rules");
        },
      );

      it.each([
        ["a read allow", { read: { ".": "allow" } }],
        ["a write allow", { write: { ".": "allow" } }],
        ["a :root read allow", { read: { ":root": "allow" } }],
      ])("keeps an edit deny readable under %s", async (_label, permission) => {
        const { profile } = await generate({
          source: { permission: { ...permission, edit: { "docs/**": "deny" } }, codexcli },
        });

        expect(profile.filesystem[":workspace_roots"]["docs/**"]).toBe("read");
      });

      it("keeps an edit deny readable with a base profile", async () => {
        const { profile } = await generate({
          source: { permission: { edit: { "/etc/**": "deny" } } },
        });

        expect(profile.filesystem["/etc/**"]).toBe("read");
      });

      it("keeps :minimal readable under an edit deny", async () => {
        const { profile } = await generate({
          source: { permission: { edit: { ":minimal": "deny" } }, codexcli },
        });

        expect(profile.filesystem).toEqual({ ":minimal": "read" });
      });

      it("warns when the user-level profile gives the project profile a base back", async () => {
        const userDir = join(testDir, "home", ".codex");
        await ensureDir(userDir);
        await writeFileContent(
          join(userDir, "config.toml"),
          '[permissions.rulesync]\nextends = ":workspace"\n',
        );
        const source: Source = { permission: { read: { ".": "allow" } }, codexcli };
        const isInherited = (line: string) => line.includes("~/.codex/config.toml extends");

        const project = await generate({ source });
        expect(project.warnings.filter(isInherited)).toHaveLength(1);
        const global = await generate({ source, global: true });
        expect(global.warnings.filter(isInherited)).toHaveLength(0);
        const based = await generate({ source: { permission: source.permission } });
        expect(based.warnings.filter(isInherited)).toHaveLength(0);
      });
    });

    describe("network_enabled", () => {
      it("turns the network on without a webfetch rule, warns, and round-trips", async () => {
        const source: Source = { permission: {}, codexcli: { network_enabled: true } };
        const { fileContent, profile, warnings } = await generate({ source });

        expect(profile.network).toEqual({ enabled: true });
        expect(warnings.filter(isTrustWarning)).toEqual([
          expect.stringMatching(/'network\.enabled'.*without a webfetch rule/),
        ]);

        const imported = importFrom(fileContent);
        expect(imported.json.codexcli?.network_enabled).toBe(true);
        expect(imported.json.permission.webfetch).toBeUndefined();
        expect(imported.warnings.filter(isTrustWarning)).toHaveLength(1);
        expect((await generate({ source: imported.json })).fileContent).toBe(fileContent);
      });

      it("keeps the network off beside a webfetch allow when false", async () => {
        const source: Source = {
          permission: { webfetch: { "github.com": "allow" } },
          codexcli: { network_enabled: false },
        };
        const { fileContent, profile, warnings } = await generate({
          source,
          existing: "[permissions.rulesync.network]\nenabled = true\n",
        });

        expect(profile.network).toEqual({ enabled: false, domains: { "github.com": "allow" } });
        expect(warnings.filter(isTrustWarning)).toEqual([]);
        const { json } = importFrom(fileContent);
        expect(json.codexcli?.network_enabled).toBe(false);
        expect(json.permission.webfetch).toBeUndefined();
      });

      it("keeps a deny beside enabled = false on import", async () => {
        const source: Source = {
          permission: { webfetch: { "evil.com": "deny", "github.com": "allow" } },
          codexcli: { network_enabled: false },
        };
        const { fileContent } = await generate({ source });

        expect(importFrom(fileContent).json.permission.webfetch).toEqual({ "evil.com": "deny" });
      });

      it.each([
        [true, "it has no effect"],
        [undefined, "unlisted domains are denied by default"],
      ])("says what a dropped '*' deny means when set to %s", async (network_enabled, text) => {
        const { warnings } = await generate({
          source: { permission: { webfetch: { "*": "deny" } }, codexcli: { network_enabled } },
        });

        expect(warnings).toContainEqual(expect.stringContaining(text));
      });

      it.each([
        [true, true],
        [false, false],
      ])("says how to close a preserved enabled = %s", async (enabled, saysHow) => {
        const { profile, warnings } = await generate({
          source: { permission: {} },
          existing: `[permissions.rulesync]\nextends = ":workspace"\n[permissions.rulesync.network]\nenabled = ${enabled}\n`,
        });

        expect(profile.network).toEqual({ enabled });
        const preserved = warnings.find((line) =>
          line.includes('Preserving existing "network.enabled"'),
        );
        expect(preserved?.includes('set "codexcli.network_enabled" to false')).toBe(saysHow);
      });

      it.each([":workspace", ":read-only", ":danger-full-access", "mine"])(
        "does not open the network with the switch of a profile that %s left unused",
        async (builtin) => {
          const existing = `default_permissions = "${builtin}"\n[permissions.rulesync]\nextends = ":workspace"\n[permissions.rulesync.network]\nenabled = true\nmode = "limited"\n`;
          const closed = await generate({ source: { permission: {} }, existing });

          expect(closed.profile.network).toEqual({ mode: "limited" });
          expect(closed.warnings).toContainEqual(
            expect.stringContaining('Not preserving "network.enabled = true"'),
          );
          const opened = await generate({
            source: { permission: {}, codexcli: { network_enabled: true } },
            existing,
          });
          expect(opened.profile.network).toEqual({ enabled: true, mode: "limited" });
          expect(opened.warnings.join()).not.toContain("Not preserving");
        },
      );

      it("keeps the network switch when the selected profile extends the managed one", async () => {
        const { profile } = await generate({
          source: { permission: {} },
          existing: `default_permissions = "mine"\n[permissions.mine]\nextends = "rulesync"\n[permissions.rulesync.network]\nenabled = true\n`,
        });

        expect(profile.network).toEqual({ enabled: true });
      });

      it("round-trips beside deny-only domains", async () => {
        const source: Source = {
          permission: { webfetch: { "example.com": "deny" } },
          codexcli: { network_enabled: true },
        };
        const { fileContent, warnings } = await generate({ source });

        // Without the proxy the deny is not enforced.
        expect(warnings).toContainEqual(expect.stringContaining("features.network_proxy = true"));
        const { json } = importFrom(fileContent);
        expect(json.permission.webfetch).toEqual({ "example.com": "deny" });
        expect(json.codexcli?.network_enabled).toBe(true);
      });

      it("is not imported beside an allow domain or an unrecognized one", () => {
        for (const domain of ["allow", "ask"]) {
          const { json } = importFrom(
            `[permissions.rulesync]\nextends = ":workspace"\n[permissions.rulesync.network]\nenabled = true\n[permissions.rulesync.network.domains]\n"github.com" = "${domain}"\n`,
          );
          expect(json.codexcli).toEqual({ base_permission_profile: ":workspace" });
        }
      });
    });

    it.each([":workspace", ":read-only"])(
      "imports a directly selected %s as the baseline, not the profile left beside it",
      (builtin) => {
        const { json, warnings } = importFrom(
          [
            `default_permissions = "${builtin}"`,
            "[permissions.rulesync.filesystem]",
            '"/srv" = "read"',
            "glob_scan_max_depth = 2",
            "[permissions.rulesync.network]",
            "enabled = true",
          ].join("\n"),
        );

        expect(json).toEqual({
          permission: {},
          codexcli: { base_permission_profile: builtin },
        });
        expect(warnings).toEqual([expect.stringContaining("is not in force")]);
        expect(importFrom(`default_permissions = "${builtin}"\n`).json.codexcli).toEqual({
          base_permission_profile: builtin,
        });
      },
    );

    it.each([
      ['extends = ":workspace"', '"/srv/**/*.pem" = "deny"', true],
      ['extends = ":workspace"', '":workspace_roots" = { "**/*.pem" = "deny" }', true],
      ['description = "no base"', '":workspace_roots" = { "**/*.pem" = "deny" }', true],
      // Generate writes no depth here, so nothing changes.
      ['extends = ":read-only"', '"/srv/**/*.pem" = "deny"', false],
      ['extends = ":workspace"', '"/srv" = "deny"', false],
      ['extends = ":workspace"', '"/srv/**/*.pem" = "deny"\nglob_scan_max_depth = 20', false],
    ])("warns on import when generate would cap a deny glob (%s, %s)", (head, entry, warns) => {
      const { warnings } = importFrom(
        `[permissions.rulesync]\n${head}\n[permissions.rulesync.filesystem]\n${entry}\n`,
      );

      expect(warnings.filter((line) => line.includes("at any depth"))).toHaveLength(warns ? 1 : 0);
    });

    it("warns that the options do nothing under :danger-full-access", async () => {
      const { profile, warnings } = await generate({
        source: {
          permission: {},
          codexcli: {
            base_permission_profile: ":danger-full-access",
            glob_scan_max_depth: 20,
            network_enabled: false,
          },
        },
      });

      expect(profile).toBeUndefined();
      expect(warnings).toEqual([
        expect.stringContaining('"codexcli.glob_scan_max_depth" and "codexcli.network_enabled"'),
      ]);
    });
  });
});
