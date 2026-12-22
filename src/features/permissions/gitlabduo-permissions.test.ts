import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { RulesyncPermissionsFileSchema } from "../../types/permissions.js";
import { readFileContentOrNull, writeFileContent } from "../../utils/file.js";
import { parseJsonc } from "../../utils/jsonc.js";
import * as v from "../../utils/valibot.js";
import { GitlabduoPermissions, toGitlabduoCommandResource } from "./gitlabduo-permissions.js";
import { mergeGitlabduoSandbox } from "./gitlabduo-sandbox.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

function rulesyncPermissions(config: Record<string, unknown>): RulesyncPermissions {
  return new RulesyncPermissions({
    relativeDirPath: ".rulesync",
    relativeFilePath: "permissions.json",
    fileContent: JSON.stringify(config),
  });
}

const allow = (resource: string) => ({ action: "run_command", resource, effect: "allow" });

describe("GitlabduoPermissions", () => {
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

  const settingsPath = () => join(testDir, ".gitlab", "duo", "settings.json");

  const generate = async ({
    config,
    logger,
  }: {
    config: Record<string, unknown>;
    logger?: ReturnType<typeof createMockLogger>;
  }): Promise<string> => {
    const permissions = await GitlabduoPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissions(config),
      global: true,
      ...(logger !== undefined && { logger }),
    });
    return permissions.getFileContent();
  };

  const warnings = (logger: ReturnType<typeof createMockLogger>): string =>
    logger.warn.mock.calls.map((call) => String(call[0])).join("\n");

  describe("getSettablePaths", () => {
    it("points at the user settings file", () => {
      expect(GitlabduoPermissions.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: join(".gitlab", "duo"),
        relativeFilePath: "settings.json",
      });
    });
  });

  describe("project scope", () => {
    it("refuses to generate or read outside --global", async () => {
      await expect(
        GitlabduoPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: rulesyncPermissions({ permission: {} }),
        }),
      ).rejects.toThrow("--global");
      await expect(GitlabduoPermissions.fromFile({ outputRoot: testDir })).rejects.toThrow(
        "--global",
      );
    });
  });

  describe("fromRulesyncPermissions", () => {
    it("writes bash allow rules as run_command allow statements", async () => {
      const content = await generate({
        config: { permission: { bash: { "git status": "allow", "npm run *": "allow" } } },
      });
      expect(parseJsonc(content)).toEqual({
        permissions: [allow("git status"), allow("npm run *")],
      });
    });

    it("writes a trailing ':*' as one more argument", async () => {
      const content = await generate({ config: { permission: { bash: { "git:*": "allow" } } } });
      expect(parseJsonc(content)).toEqual({ permissions: [allow("git *")] });
    });

    it("never writes a deny or ask statement, and reports the deny as not enforced", async () => {
      const logger = createMockLogger();
      const content = await generate({
        config: {
          permission: { bash: { "git status": "allow", "rm *": "deny", "git push *": "ask" } },
        },
        logger,
      });
      expect(parseJsonc(content)).toEqual({ permissions: [allow("git status")] });
      expect(warnings(logger)).toContain("the deny rule(s) for rm * were not written");
    });

    it.each([
      { name: "a narrower deny", restriction: { "git push *": "deny" } },
      { name: "a narrower ask", restriction: { "git push *": "ask" } },
      { name: "a catch-all ask", restriction: { "*": "ask" } },
      { name: "a flag deny", restriction: { "* --force": "deny" } },
    ])("withholds an allow that overlaps $name", async ({ restriction }) => {
      const logger = createMockLogger();
      const content = await generate({
        config: { permission: { bash: { "git *": "allow", ...restriction } } },
        logger,
      });
      expect(parseJsonc(content)).toEqual({});
      expect(warnings(logger)).toContain("was not given the allow rule(s) for git *");
    });

    it.each([
      {
        name: "a ':*' allow beside a literal deny",
        bash: { "git:*": "allow", "git push": "deny" },
      },
      {
        name: "a literal allow beside a ':*' ask",
        bash: { "git push --force": "allow", "git push:*": "ask" },
      },
      { name: "a double-spaced allow", bash: { "git  push": "allow", "git push": "deny" } },
      { name: "a double-spaced deny", bash: { "git push": "allow", "git  push": "deny" } },
      { name: "a single-quoted deny", bash: { "git push": "allow", "git 'push'": "deny" } },
      {
        name: "a double-quoted deny",
        bash: { "git commit -m x": "allow", 'git commit -m "x"': "deny" },
      },
      { name: "a backslash-escaped ask", bash: { "git push": "allow", "git pu\\sh": "ask" } },
      { name: "a tab and leading space", bash: { " git\tpush": "allow", "git push": "ask" } },
    ])("withholds $name as Duo would match it", async ({ bash }) => {
      const content = await generate({ config: { permission: { bash } } });
      expect(parseJsonc(content)).toEqual({});
    });

    it("withholds an allow that an all-tools ':*' deny overlaps", async () => {
      const content = await generate({
        config: {
          permission: { "*": { "git push:*": "deny" }, bash: { "git push --force": "allow" } },
        },
      });
      expect(parseJsonc(content)).toEqual({});
    });

    it("withholds an allow that an all-tools '*' deny overlaps", async () => {
      const content = await generate({
        config: { permission: { "*": { "rm *": "deny" }, bash: { "rm *": "allow", ls: "allow" } } },
      });
      expect(parseJsonc(content)).toEqual({ permissions: [allow("ls")] });
    });

    it.each(["*", "git **", "git status; rm -rf /", "echo $(id)", 'git commit -m "x"', "ls [ab]"])(
      "skips the allow pattern %j the server refuses or reads differently",
      async (pattern) => {
        const logger = createMockLogger();
        const content = await generate({
          config: { permission: { bash: { [pattern]: "allow" } } },
          logger,
        });
        expect(parseJsonc(content)).toEqual({});
        expect(warnings(logger)).toContain("were skipped");
      },
    );

    it("skips allow rules of other categories with a warning", async () => {
      const logger = createMockLogger();
      const content = await generate({
        config: { permission: { read: { "src/**": "allow" }, bash: { ls: "allow" } } },
        logger,
      });
      expect(parseJsonc(content)).toEqual({ permissions: [allow("ls")] });
      expect(warnings(logger)).toContain("the allow rules of 'read' were skipped");
    });

    it("keeps other keys, comments and other tools' statements, and replaces run_command ones", async () => {
      await writeFileContent(
        settingsPath(),
        [
          "{",
          "  // my settings",
          '  "defaultMode": "plan",',
          '  "permissions": [',
          '    { "action": "read_file", "resource": "*", "effect": "allow" },',
          '    { "action": "run_command", "resource": "make", "effect": "allow" }',
          "  ]",
          "}",
        ].join("\n"),
      );
      const content = await generate({ config: { permission: { bash: { ls: "allow" } } } });
      expect(content).toContain("// my settings");
      expect(parseJsonc(content)).toEqual({
        defaultMode: "plan",
        permissions: [{ action: "read_file", resource: "*", effect: "allow" }, allow("ls")],
      });
    });

    it("removes the key when nothing is left to write", async () => {
      await writeFileContent(
        settingsPath(),
        JSON.stringify({ defaultMode: "plan", permissions: [allow("make")] }),
      );
      const content = await generate({ config: { permission: {} } });
      expect(parseJsonc(content)).toEqual({ defaultMode: "plan" });
    });

    it("leaves a permissions value that is not an array untouched", async () => {
      const original = JSON.stringify({ permissions: "allow everything" });
      await writeFileContent(settingsPath(), original);
      const logger = createMockLogger();
      const content = await generate({
        config: { permission: { bash: { ls: "allow" } } },
        logger,
      });
      expect(content).toBe(original);
      expect(warnings(logger)).toContain("is not an array");
    });

    it("does not create the file on a run that reads a missing one", async () => {
      const content = await generate({ config: { permission: {} } });
      expect(content).toBe("{}");
      expect(await readFileContentOrNull(settingsPath())).toBeNull();
    });
  });

  describe("toRulesyncPermissions", () => {
    it("imports run_command statements under bash, skipping allows that hold a glob", async () => {
      await writeFileContent(
        settingsPath(),
        JSON.stringify({
          permissions: [
            allow("git status"),
            allow("git checkout *"),
            allow("ls; rm -rf ~"),
            allow("git  log"),
            { action: "run_command", resource: "rm *", effect: "deny" },
            { action: "run_command", resource: "git status", effect: "ask" },
            { action: "read_file", resource: "*", effect: "allow" },
            { action: "run_command", resource: "x", effect: "maybe" },
          ],
        }),
      );
      const permissions = await GitlabduoPermissions.fromFile({
        outputRoot: testDir,
        global: true,
      });
      expect(permissions.toRulesyncPermissions().getJson()).toEqual({
        permission: { bash: { "git status": "ask", "rm *": "deny" } },
      });
    });
  });
});

describe("GitlabduoPermissions sandbox policy", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    // An empty value is not an absolute path, so Duo (and rulesync) ignore it.
    vi.stubEnv("XDG_CONFIG_HOME", "");
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const sandboxPath = () => join(testDir, ".gitlab", "duo", "sandbox.json");

  const auxiliaryFiles = async ({
    config,
    global = true,
    logger = createMockLogger(),
  }: {
    config: Record<string, unknown>;
    global?: boolean;
    logger?: ReturnType<typeof createMockLogger>;
  }) =>
    GitlabduoPermissions.getAuxiliaryFiles({
      outputRoot: testDir,
      config: rulesyncPermissions(config).getJson(),
      global,
      logger,
    });

  it("writes the gitlabduo.sandbox override to ~/.gitlab/duo/sandbox.json", async () => {
    const files = await auxiliaryFiles({
      config: {
        permission: {},
        gitlabduo: {
          sandbox: {
            filesystem: { denyRead: ["~/.ssh"], allowWrite: ["~/cache"] },
            network: { allowedDomains: ["registry.npmjs.org"] },
          },
        },
      },
    });
    expect(files).toHaveLength(1);
    expect(files[0]?.getFilePath()).toBe(sandboxPath());
    expect(JSON.parse(files[0]?.getFileContent() ?? "")).toEqual({
      filesystem: { denyRead: ["~/.ssh"], allowWrite: ["~/cache"] },
      network: { allowedDomains: ["registry.npmjs.org"] },
    });
  });

  it("writes nothing without the override, in project scope, or for an empty override", async () => {
    const sandbox = { filesystem: { denyRead: ["~/.ssh"] } };
    expect(await auxiliaryFiles({ config: { permission: {} } })).toEqual([]);
    expect(
      await auxiliaryFiles({ config: { permission: {}, gitlabduo: { sandbox } }, global: false }),
    ).toEqual([]);
    expect(
      await auxiliaryFiles({ config: { permission: {}, gitlabduo: { sandbox: {} } } }),
    ).toEqual([]);
  });

  it("keeps keys the override does not name and removes keys set to an empty list", async () => {
    await writeFileContent(
      sandboxPath(),
      JSON.stringify({
        filesystem: { denyRead: ["~/.aws"], allowRead: ["~/docs"] },
        network: { deniedDomains: ["example.com"] },
        srt: { enableWeakerNestedSandbox: true },
      }),
    );
    const files = await auxiliaryFiles({
      config: {
        permission: {},
        gitlabduo: {
          sandbox: { filesystem: { denyRead: ["~/.ssh"] }, network: { deniedDomains: [] } },
        },
      },
    });
    expect(JSON.parse(files[0]?.getFileContent() ?? "")).toEqual({
      filesystem: { denyRead: ["~/.ssh"], allowRead: ["~/docs"] },
      srt: { enableWeakerNestedSandbox: true },
    });
  });

  it("refuses to rewrite a policy file it cannot parse", async () => {
    await writeFileContent(sandboxPath(), "{ not json");
    await expect(
      auxiliaryFiles({
        config: { permission: {}, gitlabduo: { sandbox: { filesystem: { denyRead: ["x"] } } } },
      }),
    ).rejects.toThrow(/Failed to parse/);
  });

  it("warns about entries GitLab Duo drops", async () => {
    const logger = createMockLogger();
    await auxiliaryFiles({
      config: {
        permission: {},
        gitlabduo: {
          sandbox: {
            filesystem: { denyWrite: ["/tmp/**", "~/.ssh", "/"] },
            network: { deniedDomains: ["gitlab.com", "example.com"] },
          },
        },
      },
      logger,
    });
    const messages = logger.warn.mock.calls.map((call) => String(call[0]));
    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain("/tmp/**, /");
    expect(messages[0]).not.toContain("~/.ssh");
    expect(messages[1]).toContain("gitlab.com");
    expect(messages[1]).not.toContain("example.com");
  });

  it("rejects an unknown sandbox key on the rulesync source", () => {
    const parse = (sandbox: unknown) =>
      v.safeParse(RulesyncPermissionsFileSchema, { permission: {}, gitlabduo: { sandbox } })
        .success;
    expect(parse({ filesystem: { denyReads: ["~/.ssh"] } })).toBe(false);
    expect(parse({ proxy: {} })).toBe(false);
    expect(parse({ network: { allowLocalBinding: "yes" } })).toBe(false);
    expect(parse({ srt: { ignoreViolations: { "npm *": ["/a"] } } })).toBe(true);
  });

  it("imports the policy into gitlabduo.sandbox", async () => {
    await writeFileContent(
      sandboxPath(),
      JSON.stringify({
        filesystem: { denyRead: ["~/.ssh"] },
        network: { allowLocalBinding: true },
      }),
    );
    const permissions = await GitlabduoPermissions.fromFile({ outputRoot: testDir, global: true });
    expect(permissions.toRulesyncPermissions().getJson()).toEqual({
      permission: {},
      gitlabduo: {
        sandbox: { filesystem: { denyRead: ["~/.ssh"] }, network: { allowLocalBinding: true } },
      },
    });
  });

  it("imports Duo's default policy (all lists empty) as no override", async () => {
    await writeFileContent(
      sandboxPath(),
      JSON.stringify({
        filesystem: { allowRead: [], denyRead: [], allowWrite: [], denyWrite: [] },
        network: { allowedDomains: [], deniedDomains: [] },
        srt: { ignoreViolations: {} },
      }),
    );
    const permissions = await GitlabduoPermissions.fromFile({ outputRoot: testDir, global: true });
    expect(permissions.toRulesyncPermissions().getJson()).toEqual({ permission: {} });
  });

  it("imports only the non-empty entries of a policy", async () => {
    await writeFileContent(
      sandboxPath(),
      JSON.stringify({
        filesystem: { allowRead: [], denyRead: ["~/.ssh"] },
        network: { allowedDomains: [] },
      }),
    );
    const permissions = await GitlabduoPermissions.fromFile({ outputRoot: testDir, global: true });
    expect(permissions.toRulesyncPermissions().getJson()).toEqual({
      permission: {},
      gitlabduo: { sandbox: { filesystem: { denyRead: ["~/.ssh"] } } },
    });
  });

  it("warns when the merged policy holds a key Duo rejects, and keeps it", async () => {
    const logger = createMockLogger();
    await writeFileContent(sandboxPath(), JSON.stringify({ filesystem: { denyReads: ["x"] } }));
    const files = await auxiliaryFiles({
      config: { permission: {}, gitlabduo: { sandbox: { filesystem: { denyRead: ["~/.ssh"] } } } },
      logger,
    });
    expect(JSON.parse(files[0]?.getFileContent() ?? "")).toEqual({
      filesystem: { denyReads: ["x"], denyRead: ["~/.ssh"] },
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(logger.warn.mock.calls[0]?.[0])).toContain("Duo rejects");
  });

  it("warns that Duo reads another file when XDG_CONFIG_HOME is set", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", join(testDir, "xdg"));
    const logger = createMockLogger();
    await auxiliaryFiles({
      config: { permission: {}, gitlabduo: { sandbox: { filesystem: { denyRead: ["~/.ssh"] } } } },
      logger,
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(logger.warn.mock.calls[0]?.[0])).toContain(
      join(testDir, "xdg", "gitlab", "duo", "sandbox.json"),
    );
  });

  it("does not import a policy GitLab Duo would reject", async () => {
    const logger = createMockLogger();
    await writeFileContent(sandboxPath(), JSON.stringify({ filesystem: { denyReads: ["x"] } }));
    const permissions = await GitlabduoPermissions.fromFile({
      outputRoot: testDir,
      global: true,
      logger,
    });
    expect(permissions.toRulesyncPermissions().getJson()).toEqual({ permission: {} });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe("mergeGitlabduoSandbox", () => {
  it("replaces a map key wholesale and drops a section left empty", () => {
    expect(
      mergeGitlabduoSandbox({
        existing: { srt: { ignoreViolations: { "npm *": ["/a"] } }, other: 1 },
        sandbox: { srt: { ignoreViolations: {} } },
      }),
    ).toEqual({ other: 1 });
  });
});

describe("toGitlabduoCommandResource", () => {
  it.each([
    ["git status", "git status"],
    ["  git   status  ", "git status"],
    ["git checkout feature-*", "git checkout feature-*"],
    ["npm run:*", "npm run *"],
    ["* --version", "* --version"],
    ["\tgit\t push ", "git push"],
  ])("writes %j as %j", (pattern, expected) => {
    expect(toGitlabduoCommandResource(pattern)).toBe(expected);
  });

  it.each(["*", "", ":*", " :* ", "git ** push", "a|b", "a\\b", "x".repeat(257)])(
    "refuses %j",
    (pattern) => {
      expect(toGitlabduoCommandResource(pattern)).toBeNull();
    },
  );
});
