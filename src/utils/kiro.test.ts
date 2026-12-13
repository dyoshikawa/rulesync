import { mkdir, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { KiroCliCommand } from "../features/commands/kiro-cli-command.js";
import { KiroCommand } from "../features/commands/kiro-command.js";
import { KiroIdeCommand } from "../features/commands/kiro-ide-command.js";
import { RulesyncCommand } from "../features/commands/rulesync-command.js";
import { KiroCliHooks } from "../features/hooks/kiro-cli-hooks.js";
import { KiroIdeHooks } from "../features/hooks/kiro-ide-hooks.js";
import { KiroCliIgnore } from "../features/ignore/kiro-cli-ignore.js";
import { KiroIgnore } from "../features/ignore/kiro-ignore.js";
import { RulesyncIgnore } from "../features/ignore/rulesync-ignore.js";
import { KiroCliMcp } from "../features/mcp/kiro-cli-mcp.js";
import { KiroMcp } from "../features/mcp/kiro-mcp.js";
import { RulesyncMcp } from "../features/mcp/rulesync-mcp.js";
import {
  KiroCliCapabilityPermissions,
  KiroCliScopedPermissions,
  KiroScopedPermissions,
} from "../features/permissions/kiro-capability-permissions.js";
import { KiroCliRule } from "../features/rules/kiro-cli-rule.js";
import { KiroIdeRule } from "../features/rules/kiro-ide-rule.js";
import { KiroRule } from "../features/rules/kiro-rule.js";
import { KiroCliSkill } from "../features/skills/kiro-cli-skill.js";
import { KiroIdeSkill } from "../features/skills/kiro-ide-skill.js";
import { KiroSkill } from "../features/skills/kiro-skill.js";
import { KiroCliSubagent } from "../features/subagents/kiro-cli-subagent.js";
import { KiroIdeSubagent } from "../features/subagents/kiro-ide-subagent.js";
import { KiroSubagent } from "../features/subagents/kiro-subagent.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { writeFileContent } from "./file.js";
import {
  assertKiroHomeOutsideInputRoots,
  getKiroCliHome,
  getKiroCliHomeWarning,
  getKiroRelativeDirPath,
  getKiroRulesyncOutputRoot,
  resolveKiroHome,
} from "./kiro.js";

// `realpathSync.native` is wrapped so a test can make link resolution fail; it
// delegates to the real implementation otherwise.
const realpathNative = vi.hoisted(() => ({
  mock: vi.fn<(path: string) => string>(),
  actual: undefined as unknown as (path: string) => string,
}));
vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  realpathNative.actual = (path) => actual.realpathSync.native(path);
  realpathNative.mock.mockImplementation(realpathNative.actual);
  return {
    ...actual,
    realpathSync: Object.assign(
      (...args: Parameters<typeof actual.realpathSync>) => actual.realpathSync(...args),
      { native: realpathNative.mock },
    ),
  };
});

describe("resolveKiroHome", () => {
  describe("POSIX paths", () => {
    const resolvePosix = (value: string | undefined) =>
      resolveKiroHome({ value, homeDirectory: "/home/me", platform: "linux" });

    it("accepts an absolute path and normalizes it", () => {
      expect(resolvePosix("/work/kiro")).toBe("/work/kiro");
      expect(resolvePosix("/work/kiro/")).toBe("/work/kiro");
      expect(resolvePosix("/work/./other/../kiro")).toBe("/work/kiro");
      expect(resolvePosix("/home/me/.kiro-work")).toBe("/home/me/.kiro-work");
      expect(resolvePosix("/home/me/profiles/work")).toBe("/home/me/profiles/work");
    });

    it("falls back to the default for unset and blank values", () => {
      expect(resolvePosix(undefined)).toBeUndefined();
      expect(resolvePosix("")).toBeUndefined();
      expect(resolvePosix("   ")).toBeUndefined();
    });

    it("does not trim, so a value with leading whitespace is relative and falls back", () => {
      expect(resolvePosix(" /work/kiro")).toBeUndefined();
      expect(resolvePosix("\t/work/kiro")).toBeUndefined();
      // Trailing whitespace is part of the directory name, as for Kiro.
      expect(resolvePosix("/work/kiro ")).toBe("/work/kiro ");
    });

    it("falls back for a relative path, including an unexpanded ~", () => {
      expect(resolvePosix("kiro")).toBeUndefined();
      expect(resolvePosix("./kiro")).toBeUndefined();
      expect(resolvePosix("~/kiro")).toBeUndefined();
      expect(resolvePosix("~")).toBeUndefined();
    });

    it("falls back for the filesystem root, the home directory and its ancestors", () => {
      expect(resolvePosix("/")).toBeUndefined();
      expect(resolvePosix("//")).toBeUndefined();
      expect(resolvePosix("/home/me")).toBeUndefined();
      expect(resolvePosix("/home/me/")).toBeUndefined();
      expect(resolvePosix("/home/me/sub/..")).toBeUndefined();
      expect(resolvePosix("/home")).toBeUndefined();
    });

    it("does not mistake a sibling sharing the home prefix for an ancestor", () => {
      expect(resolvePosix("/home/me2")).toBe("/home/me2");
      expect(resolvePosix("/home/..kiro")).toBe("/home/..kiro");
    });
  });

  describe("macOS paths", () => {
    const resolveDarwin = (value: string | undefined) =>
      resolveKiroHome({ value, homeDirectory: "/Users/me", platform: "darwin" });

    it("compares the home directory and its ancestors case-insensitively", () => {
      expect(resolveDarwin("/users/ME")).toBeUndefined();
      expect(resolveDarwin("/USERS")).toBeUndefined();
      expect(resolveDarwin("/Users/me/kiro-work")).toBe("/Users/me/kiro-work");
    });

    it("compares case-sensitively on Linux", () => {
      expect(
        resolveKiroHome({ value: "/users/ME", homeDirectory: "/Users/me", platform: "linux" }),
      ).toBe("/users/ME");
    });
  });

  describe("Windows paths", () => {
    const resolveWin32 = (value: string | undefined) =>
      resolveKiroHome({ value, homeDirectory: "C:\\Users\\me", platform: "win32" });

    it("accepts an absolute drive or UNC path and normalizes it", () => {
      expect(resolveWin32("D:\\kiro\\work")).toBe("D:\\kiro\\work");
      expect(resolveWin32("D:/kiro/work/")).toBe("D:\\kiro\\work");
      expect(resolveWin32("C:\\Users\\me\\.kiro-work")).toBe("C:\\Users\\me\\.kiro-work");
      expect(resolveWin32("\\\\server\\share\\kiro")).toBe("\\\\server\\share\\kiro");
    });

    it("falls back for a relative or drive-relative path", () => {
      expect(resolveWin32("kiro")).toBeUndefined();
      expect(resolveWin32("C:kiro")).toBeUndefined();
      expect(resolveWin32("~\\kiro")).toBeUndefined();
    });

    it("falls back for a drive root, a UNC share root, the home directory and its ancestors", () => {
      expect(resolveWin32("C:\\")).toBeUndefined();
      expect(resolveWin32("D:/")).toBeUndefined();
      expect(resolveWin32("\\\\server\\share\\")).toBeUndefined();
      expect(resolveWin32("C:\\Users\\me")).toBeUndefined();
      expect(resolveWin32("C:\\Users")).toBeUndefined();
    });

    it("falls back for the device namespaces", () => {
      expect(resolveWin32("\\\\?\\C:\\kiro")).toBeUndefined();
      expect(resolveWin32("\\\\.\\C:\\kiro")).toBeUndefined();
      expect(resolveWin32("//?/C:/kiro")).toBeUndefined();
      expect(resolveWin32("//./C:/kiro")).toBeUndefined();
    });

    it("compares the home directory case-insensitively", () => {
      expect(resolveWin32("c:\\users\\ME")).toBeUndefined();
      expect(resolveWin32("c:\\USERS")).toBeUndefined();
    });
  });
});

describe("Kiro CLI global directory", () => {
  const originalKiroHome = process.env.KIRO_HOME;
  const originalHomeDir = process.env.HOME_DIR;
  const homeDir = resolve("/rulesync-home");
  const kiroHome = resolve("/custom-kiro");

  beforeEach(() => {
    process.env.HOME_DIR = homeDir;
  });

  afterEach(() => {
    if (originalKiroHome === undefined) delete process.env.KIRO_HOME;
    else process.env.KIRO_HOME = originalKiroHome;
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
  });

  it("reads KIRO_HOME, ignoring values Kiro itself ignores", () => {
    delete process.env.KIRO_HOME;
    expect(getKiroCliHome()).toBeUndefined();

    process.env.KIRO_HOME = kiroHome;
    expect(getKiroCliHome()).toBe(kiroHome);

    for (const ignored of ["relative/kiro", "~/kiro", homeDir, resolve("/"), " ", ` ${kiroHome}`]) {
      process.env.KIRO_HOME = ignored;
      expect(getKiroCliHome()).toBeUndefined();
    }
  });

  it("treats KIRO_HOME naming ~/.kiro itself as the default", () => {
    process.env.KIRO_HOME = join(homeDir, ".kiro");
    expect(getKiroCliHome()).toBeUndefined();
  });

  it("strips the .kiro prefix only for kiro-cli in global scope with KIRO_HOME", () => {
    delete process.env.KIRO_HOME;
    const settings = join(".kiro", "settings");
    expect(
      getKiroRelativeDirPath({ toolTarget: "kiro-cli", global: true, relativeDirPath: settings }),
    ).toBe(settings);

    process.env.KIRO_HOME = kiroHome;
    expect(
      getKiroRelativeDirPath({ toolTarget: "kiro-cli", global: true, relativeDirPath: settings }),
    ).toBe("settings");
    expect(
      getKiroRelativeDirPath({ toolTarget: "kiro-cli", global: true, relativeDirPath: ".kiro" }),
    ).toBe(".");
    expect(
      getKiroRelativeDirPath({ toolTarget: "kiro-cli", global: false, relativeDirPath: settings }),
    ).toBe(settings);
    expect(
      getKiroRelativeDirPath({ toolTarget: "kiro-ide", global: true, relativeDirPath: settings }),
    ).toBe(settings);
    expect(
      getKiroRelativeDirPath({ toolTarget: "kiro", global: true, relativeDirPath: settings }),
    ).toBe(settings);
  });

  it("refuses a global path outside .kiro when KIRO_HOME is set", () => {
    process.env.KIRO_HOME = kiroHome;
    expect(() =>
      getKiroRelativeDirPath({
        toolTarget: "kiro-cli",
        global: true,
        relativeDirPath: join(".kiro", "..", "outside"),
      }),
    ).toThrow("Kiro global path must be within .kiro");
    expect(() =>
      getKiroRelativeDirPath({ toolTarget: "kiro-cli", global: true, relativeDirPath: "other" }),
    ).toThrow("Kiro global path must be within .kiro");
  });

  it("keeps imported rulesync sources under the rulesync home", () => {
    delete process.env.KIRO_HOME;
    expect(getKiroRulesyncOutputRoot({ nativeOutputRoot: homeDir })).toBe(homeDir);

    process.env.KIRO_HOME = kiroHome;
    expect(getKiroRulesyncOutputRoot({ nativeOutputRoot: kiroHome })).toBe(homeDir);
    expect(getKiroRulesyncOutputRoot({ nativeOutputRoot: homeDir })).toBe(homeDir);
    const project = resolve("/project");
    expect(getKiroRulesyncOutputRoot({ nativeOutputRoot: project })).toBe(project);
  });

  describe("with symbolic links", () => {
    let testDir: string;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
    });

    afterEach(async () => {
      await cleanup();
    });

    it("falls back for a value that reaches the home directory or ~/.kiro through a link", async () => {
      const realHome = join(testDir, "home");
      await mkdir(join(realHome, ".kiro"), { recursive: true });
      process.env.HOME_DIR = realHome;

      const homeLink = join(testDir, "home-link");
      const kiroLink = join(testDir, "kiro-link");
      try {
        await symlink(realHome, homeLink, "junction");
        await symlink(join(realHome, ".kiro"), kiroLink, "junction");
      } catch {
        // Symbolic links can be unavailable (e.g. unprivileged Windows).
        return;
      }

      process.env.KIRO_HOME = homeLink;
      expect(getKiroCliHome()).toBeUndefined();
      process.env.KIRO_HOME = kiroLink;
      expect(getKiroCliHome()).toBeUndefined();

      // A not-yet-existing directory beneath a link is judged by the link's
      // target: here, a profile inside the real home is fine.
      process.env.KIRO_HOME = join(homeLink, "kiro-work");
      expect(getKiroCliHome()).toBe(join(homeLink, "kiro-work"));
      process.env.KIRO_HOME = join(testDir, "kiro-work");
      expect(getKiroCliHome()).toBe(join(testDir, "kiro-work"));
    });

    it("warns only when Kiro uses KIRO_HOME but rulesync falls back", async () => {
      const realHome = join(testDir, "home");
      await mkdir(join(realHome, ".kiro"), { recursive: true });
      process.env.HOME_DIR = realHome;

      const homeLink = join(testDir, "home-link");
      const kiroLink = join(testDir, "kiro-link");
      try {
        await symlink(realHome, homeLink, "junction");
        await symlink(join(realHome, ".kiro"), kiroLink, "junction");
      } catch {
        return;
      }

      process.env.KIRO_HOME = homeLink;
      expect(getKiroCliHomeWarning()).toContain("through a symbolic link");
      expect(getKiroCliHomeWarning()).toContain(JSON.stringify(homeLink));

      // A link to ~/.kiro is the default directory, so Kiro and rulesync agree.
      process.env.KIRO_HOME = kiroLink;
      expect(getKiroCliHomeWarning()).toBeUndefined();
      // Kiro ignores these as well, so both fall back to ~/.kiro.
      process.env.KIRO_HOME = realHome;
      expect(getKiroCliHomeWarning()).toBeUndefined();
      process.env.KIRO_HOME = "relative/kiro";
      expect(getKiroCliHomeWarning()).toBeUndefined();
      delete process.env.KIRO_HOME;
      expect(getKiroCliHomeWarning()).toBeUndefined();
      process.env.KIRO_HOME = join(testDir, "kiro-work");
      expect(getKiroCliHomeWarning()).toBeUndefined();
    });

    it("warns when the links of KIRO_HOME cannot be resolved", () => {
      process.env.HOME_DIR = join(testDir, "home");
      process.env.KIRO_HOME = join(testDir, "kiro-work");
      realpathNative.mock.mockImplementation(() => {
        throw new Error("EINVAL");
      });
      try {
        expect(getKiroCliHome()).toBeUndefined();
        expect(getKiroCliHomeWarning()).toContain("could not be resolved");
      } finally {
        realpathNative.mock.mockImplementation(realpathNative.actual);
      }
    });

    it("refuses a KIRO_HOME that reaches an input root only through a link", async () => {
      process.env.HOME_DIR = join(testDir, "home");
      const project = join(testDir, "project");
      const sourceDir = join(project, ".rulesync");
      await mkdir(sourceDir, { recursive: true });
      const sourceLink = join(testDir, "source-link");
      try {
        await symlink(sourceDir, sourceLink, "junction");
      } catch {
        return;
      }

      for (const kiroHomeValue of [sourceLink, join(sourceLink, "nested")]) {
        process.env.KIRO_HOME = kiroHomeValue;
        expect(() => assertKiroHomeOutsideInputRoots({ inputRoots: [sourceDir] })).toThrow(
          "KIRO_HOME",
        );
      }
      // A dangling link is judged by where it points, so a link to a directory
      // inside the sources that does not exist yet is refused too.
      const danglingLink = join(testDir, "dangling-link");
      await symlink(join(sourceDir, "not-yet"), danglingLink);
      process.env.KIRO_HOME = danglingLink;
      expect(() => assertKiroHomeOutsideInputRoots({ inputRoots: [sourceDir] })).toThrow(
        "KIRO_HOME",
      );

      // The input root spelled through the link is caught the same way.
      process.env.KIRO_HOME = join(sourceDir, "nested");
      expect(() => assertKiroHomeOutsideInputRoots({ inputRoots: [sourceLink] })).toThrow(
        "KIRO_HOME",
      );
    });
  });

  describe("assertKiroHomeOutsideInputRoots", () => {
    it("allows an unset KIRO_HOME and one beside the sources", () => {
      delete process.env.KIRO_HOME;
      expect(() => assertKiroHomeOutsideInputRoots({ inputRoots: [homeDir] })).not.toThrow();

      // An input root is the source directory itself, so a KIRO_HOME beside it
      // touches no source.
      process.env.KIRO_HOME = join(homeDir, "kiro-work");
      expect(() =>
        assertKiroHomeOutsideInputRoots({ inputRoots: [join(homeDir, ".rulesync")] }),
      ).not.toThrow();
      expect(() =>
        assertKiroHomeOutsideInputRoots({ inputRoots: [resolve("/project")] }),
      ).not.toThrow();
    });

    it("refuses a KIRO_HOME that equals, contains or lies inside an input root", () => {
      const project = resolve("/work/project");
      const sourceDir = join(project, ".rulesync");
      for (const kiroHomeValue of [
        project,
        resolve("/work"),
        sourceDir,
        join(sourceDir, "nested"),
      ]) {
        process.env.KIRO_HOME = kiroHomeValue;
        expect(() =>
          assertKiroHomeOutsideInputRoots({
            inputRoots: [resolve("/other/.rulesync"), sourceDir],
          }),
        ).toThrow("KIRO_HOME");
      }
    });

    it("names the configuration file when kiro-cli comes only from it", () => {
      const sourceDir = resolve("/work/project/.rulesync");
      process.env.KIRO_HOME = sourceDir;
      const configFilePaths = [
        resolve("/work/project/rulesync.jsonc"),
        resolve("/work/project/rulesync.local.jsonc"),
      ];
      expect(() =>
        assertKiroHomeOutsideInputRoots({ inputRoots: [sourceDir], configFilePaths }),
      ).toThrow(configFilePaths.map((filePath) => JSON.stringify(filePath)).join(" / "));
      // Without it, the error does not mention a configuration file.
      expect(() => assertKiroHomeOutsideInputRoots({ inputRoots: [sourceDir] })).toThrow(
        /^(?![\s\S]*configuration file)/,
      );
    });
  });
});

describe("Kiro adapters under KIRO_HOME", () => {
  const originalKiroHome = process.env.KIRO_HOME;
  const originalHomeDir = process.env.HOME_DIR;
  let testDir: string;
  let cleanup: () => Promise<void>;
  let kiroHome: string;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
    process.env.HOME_DIR = join(resolve(testDir), "home");
    kiroHome = join(resolve(testDir), "kiro-work");
    process.env.KIRO_HOME = kiroHome;
  });

  afterEach(async () => {
    await cleanup();
    if (originalKiroHome === undefined) delete process.env.KIRO_HOME;
    else process.env.KIRO_HOME = originalKiroHome;
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
  });

  type PathsOf = (options: { global: boolean }) => string;
  const cases: Array<{ feature: string; cli: PathsOf; others: PathsOf[]; canonical: string }> = [
    {
      feature: "rules",
      cli: (o) => KiroCliRule.getSettablePaths(o).nonRoot!.relativeDirPath,
      others: [
        (o) => KiroIdeRule.getSettablePaths(o).nonRoot!.relativeDirPath,
        (o) => KiroRule.getSettablePaths(o).nonRoot!.relativeDirPath,
      ],
      canonical: join(".kiro", "steering"),
    },
    {
      feature: "commands",
      cli: (o) => KiroCliCommand.getSettablePaths(o).relativeDirPath,
      others: [
        (o) => KiroIdeCommand.getSettablePaths(o).relativeDirPath,
        (o) => KiroCommand.getSettablePaths(o).relativeDirPath,
      ],
      canonical: join(".kiro", "prompts"),
    },
    {
      feature: "skills",
      cli: (o) => KiroCliSkill.getSettablePaths(o).relativeDirPath,
      others: [
        (o) => KiroIdeSkill.getSettablePaths(o).relativeDirPath,
        (o) => KiroSkill.getSettablePaths(o).relativeDirPath,
      ],
      canonical: join(".kiro", "skills"),
    },
    {
      feature: "subagents",
      cli: (o) => KiroCliSubagent.getSettablePaths(o).relativeDirPath,
      others: [
        (o) => KiroIdeSubagent.getSettablePaths(o).relativeDirPath,
        (o) => KiroSubagent.getSettablePaths(o).relativeDirPath,
      ],
      canonical: join(".kiro", "agents"),
    },
    {
      feature: "hooks",
      cli: (o) => KiroCliHooks.getSettablePaths(o).relativeDirPath,
      others: [(o) => KiroIdeHooks.getSettablePaths(o).relativeDirPath],
      canonical: join(".kiro", "hooks"),
    },
    {
      feature: "mcp",
      cli: (o) => KiroCliMcp.getSettablePaths(o).relativeDirPath,
      others: [(o) => KiroMcp.getSettablePaths(o).relativeDirPath],
      canonical: join(".kiro", "settings"),
    },
    {
      feature: "ignore",
      cli: (o) => KiroCliIgnore.getSettablePaths(o).relativeDirPath,
      others: [(o) => KiroIgnore.getSettablePaths(o).relativeDirPath],
      canonical: join(".kiro", "settings"),
    },
    {
      feature: "permissions",
      cli: (o) => KiroCliScopedPermissions.getSettablePaths(o).relativeDirPath,
      others: [(o) => KiroScopedPermissions.getSettablePaths(o).relativeDirPath],
      canonical: join(".kiro", "settings"),
    },
  ];

  it.each(cases)(
    "relocates only the kiro-cli global path for $feature",
    ({ cli, others, canonical }) => {
      expect(cli({ global: true })).toBe(canonical.slice(".kiro".length + 1));
      for (const other of others) {
        expect(other({ global: true })).toBe(canonical);
      }
    },
  );

  it("keeps project-scope paths for kiro-cli", () => {
    expect(KiroCliRule.getSettablePaths({ global: false }).nonRoot!.relativeDirPath).toBe(
      join(".kiro", "steering"),
    );
    expect(KiroCliMcp.getSettablePaths({ global: false }).relativeDirPath).toBe(
      join(".kiro", "settings"),
    );
    expect(KiroCliIgnore.getSettablePaths({ global: false }).relativeDirPath).toBe(".");
  });

  it("keeps the kiro-cli subclass and relocated path through the factories", async () => {
    const mcp = await KiroCliMcp.fromRulesyncMcp({
      outputRoot: kiroHome,
      rulesyncMcp: new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: { s: { command: "node" } } }),
      }),
      global: true,
    });
    expect(mcp).toBeInstanceOf(KiroCliMcp);
    expect(mcp.getRelativeDirPath()).toBe("settings");
    expect(mcp.toRulesyncMcp().getOutputRoot()).toBe(process.env.HOME_DIR);
    expect(await KiroCliMcp.fromFile({ outputRoot: kiroHome, global: true })).toBeInstanceOf(
      KiroCliMcp,
    );
    expect(
      KiroCliMcp.forDeletion({
        outputRoot: kiroHome,
        relativeDirPath: "settings",
        relativeFilePath: "mcp.json",
        global: true,
      }),
    ).toBeInstanceOf(KiroCliMcp);

    const ignore = KiroCliIgnore.fromRulesyncIgnore({
      outputRoot: kiroHome,
      rulesyncIgnore: new RulesyncIgnore({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: ".aiignore",
        fileContent: "secret/\n",
      }),
      global: true,
    });
    expect(ignore).toBeInstanceOf(KiroCliIgnore);
    expect(ignore.getRelativeDirPath()).toBe("settings");

    const command = KiroCliCommand.fromRulesyncCommand({
      outputRoot: kiroHome,
      rulesyncCommand: new RulesyncCommand({
        outputRoot: testDir,
        relativeDirPath: join(".rulesync", "commands"),
        relativeFilePath: "c.md",
        frontmatter: { targets: ["*"], description: "" },
        body: "Body",
        validate: true,
      }),
      global: true,
    });
    expect(command).toBeInstanceOf(KiroCliCommand);
    expect(command.getRelativeDirPath()).toBe("prompts");

    expect(
      KiroCliSkill.forDeletion({
        outputRoot: kiroHome,
        relativeDirPath: "skills",
        dirName: "s",
        global: true,
      }),
    ).toBeInstanceOf(KiroCliSkill);
    expect(
      KiroCliSubagent.forDeletion({
        outputRoot: kiroHome,
        relativeDirPath: "agents",
        relativeFilePath: "a.json",
      }),
    ).toBeInstanceOf(KiroCliSubagent);
    expect(
      KiroCliHooks.forDeletion({
        outputRoot: kiroHome,
        relativeDirPath: "hooks",
        relativeFilePath: "rulesync.json",
      }),
    ).toBeInstanceOf(KiroCliHooks);

    const permissions = await KiroCliScopedPermissions.fromFile({
      outputRoot: kiroHome,
      global: true,
    });
    expect(permissions).toBeInstanceOf(KiroCliCapabilityPermissions);
    expect(permissions.getRelativeDirPath()).toBe("settings");
  });

  it("does not treat a global steering file named AGENTS.md as a nested rule", async () => {
    await writeFileContent(join(kiroHome, "steering", "AGENTS.md"), "Global steering.\n");

    const rule = await KiroCliRule.fromFile({
      outputRoot: kiroHome,
      relativeFilePath: "AGENTS.md",
      global: true,
    });
    expect(rule).toBeInstanceOf(KiroCliRule);
    expect(rule.getRelativeDirPath()).toBe("steering");

    const rulesyncRule = rule.toRulesyncRule();
    expect(rulesyncRule.getRelativeFilePath()).toBe("AGENTS.md");
    expect(rulesyncRule.getFrontmatter().agentsmd).toBeUndefined();
  });
});
