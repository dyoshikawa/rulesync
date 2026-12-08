import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { readFileContent, writeFileContent } from "../../utils/file.js";
import { loadYaml } from "../../utils/yaml.js";
import { OmpPermissions } from "./omp-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

function rulesyncPermissionsFrom(config: Record<string, unknown>): RulesyncPermissions {
  return new RulesyncPermissions({
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
    fileContent: JSON.stringify(config),
  });
}

function createLogger() {
  return { warn: vi.fn() };
}

describe("OmpPermissions", () => {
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

  it("should write .omp/config.yml at project scope and .omp/agent/config.yml at global scope", () => {
    expect(OmpPermissions.getSettablePaths()).toEqual({
      relativeDirPath: ".omp",
      relativeFilePath: "config.yml",
    });
    expect(OmpPermissions.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: join(".omp", "agent"),
      relativeFilePath: "config.yml",
    });
  });

  it("should map catch-all rules to tools.approval and bash rules to ordered bash.patterns", async () => {
    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {
          bash: { "git *": "allow", "git push *": "ask", "rm -rf *": "deny", "*": "allow" },
          read: { "*": "allow" },
          edit: { "*": "ask" },
          websearch: { "*": "deny" },
          agent: { "*": "ask" },
        },
      }),
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: {
        approval: {
          // An ask rule makes the bash policy prompt, and the catch-all allow
          // becomes a trailing pattern.
          bash: "prompt",
          read: "allow",
          edit: "prompt",
          web_search: "deny",
          task: "prompt",
        },
      },
      bash: {
        patterns: [
          { match: "rm -rf *", approval: "deny" },
          { match: "git push *", approval: "prompt" },
          { match: "git *", approval: "allow" },
          { match: "*", approval: "allow" },
        ],
      },
    });
  });

  it("should write a bash catch-all ask or deny as a pattern so it shadows narrower allows", async () => {
    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { bash: { "git status": "allow", "*": "ask" } },
      }),
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: { approval: { bash: "prompt" } },
      bash: {
        patterns: [
          { match: "*", approval: "prompt" },
          { match: "git status", approval: "allow" },
        ],
      },
    });
  });

  it("should keep unrelated settings and unmanaged approval keys while replacing managed ones", async () => {
    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      [
        "theme:",
        "  dark: titanium",
        "tools:",
        "  approvalMode: write",
        "  approval:",
        "    read: deny",
        "    eval: prompt",
        "bash:",
        "  enabled: true",
        "  patterns:",
        "    - match: old *",
        "      approval: allow",
        "",
      ].join("\n"),
    );

    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { edit: { "*": "allow" } },
      }),
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      theme: { dark: "titanium" },
      tools: { approvalMode: "write", approval: { eval: "prompt", edit: "allow" } },
      bash: { enabled: true },
    });
  });

  it("should keep path-scoped bash.patterns entries so they cannot loosen rulesync restrictions", async () => {
    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      [
        "bash:",
        "  allowedEnvVars: [GOOS]",
        "  patterns:",
        "    - path: ~/work/service",
        "      patterns:",
        "        - match: make lint*",
        "          approval: allow",
        "    - pathPrefixes: [./vendor]",
        "      match: curl *",
        "      approval: prompt",
        "    - paths: [./prod, ./ops]",
        "      match: kubectl delete *",
        "      approval: deny",
        "    - match: old *",
        "      approval: allow",
        "    - path: ~",
        "      match: unscoped *",
        "      approval: allow",
        "",
      ].join("\n"),
    );

    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { bash: { "rm -rf *": "deny", "git push *": "ask", "git *": "allow" } },
      }),
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: { approval: { bash: "prompt" } },
      bash: {
        allowedEnvVars: ["GOOS"],
        patterns: [
          // Deny-only scoped entries lead; scoped prompts follow rulesync's
          // denies; scoped allows follow rulesync's prompts. Unscoped entries
          // (including `path: ~`, which holds no string) are rulesync-owned.
          { paths: ["./prod", "./ops"], match: "kubectl delete *", approval: "deny" },
          { match: "rm -rf *", approval: "deny" },
          { pathPrefixes: ["./vendor"], match: "curl *", approval: "prompt" },
          { match: "git push *", approval: "prompt" },
          { path: "~/work/service", patterns: [{ match: "make lint*", approval: "allow" }] },
          { match: "git *", approval: "allow" },
        ],
      },
    });
  });

  it("should keep path-scoped bash.patterns entries when no bash rule is authored", async () => {
    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      [
        "bash:",
        "  patterns:",
        "    - path: ./a",
        "      match: x *",
        "      approval: allow",
        "",
      ].join("\n"),
    );

    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: { read: { "*": "allow" } } }),
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: { approval: { read: "allow" } },
      bash: { patterns: [{ path: "./a", match: "x *", approval: "allow" }] },
    });
  });

  it("should warn about kept scoped entries a mixed deny or a catch-all restriction weakens", async () => {
    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      [
        "bash:",
        "  patterns:",
        "    - path: ./mixed",
        "      patterns:",
        "        - match: git push*",
        "          approval: deny",
        "        - match: git *",
        "          approval: allow",
        "    - path: ./prompting",
        "      match: curl *",
        "      approval: prompt",
        "",
      ].join("\n"),
    );
    const logger = createLogger();

    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { bash: { "*": "deny", "ls *": "allow" } },
      }),
      logger: logger as never,
    });

    // Kept whole, so the mixed entry's deny follows rulesync's patterns.
    expect(loadYaml(permissions.getFileContent())).toEqual({
      bash: {
        patterns: [
          { match: "*", approval: "deny" },
          { path: "./prompting", match: "curl *", approval: "prompt" },
          {
            path: "./mixed",
            patterns: [
              { match: "git push*", approval: "deny" },
              { match: "git *", approval: "allow" },
            ],
          },
          { match: "ls *", approval: "allow" },
        ],
      },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('scoped to "./mixed" mixes allow and deny rules'),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('scoped to "./prompting" was kept after the bash catch-all "*" deny'),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('scoped to "./mixed" was kept after the bash catch-all "*" deny'),
    );
  });

  it("should carry a per-rule env list over to a regenerated rule with the same match and approval", async () => {
    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      [
        "bash:",
        "  patterns:",
        "    - match: 'go   test*'",
        "      approval: allow",
        "      env: [GOOS, CGO_ENABLED]",
        "    - match: rm *",
        "      approval: allow",
        "      env: [FORCE]",
        "",
      ].join("\n"),
    );

    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { bash: { "go test*": "allow", "rm *": "deny" } },
      }),
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      bash: {
        patterns: [
          // The approval changed, so the env list is not carried over.
          { match: "rm *", approval: "deny" },
          { match: "go test*", approval: "allow", env: ["GOOS", "CGO_ENABLED"] },
        ],
      },
    });
  });

  it("should remove emptied tools and bash blocks", async () => {
    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      ["tools:", "  approval:", "    bash: allow", "theme:", "  dark: titanium", ""].join("\n"),
    );

    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: {} }),
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({ theme: { dark: "titanium" } });
  });

  it("should collapse pattern-specific non-bash rules to one policy with a warning", async () => {
    const logger = createLogger();
    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {
          read: { "*": "allow", ".env": "deny" },
          write: { "src/**": "allow" },
        },
      }),
      logger: logger as never,
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: { approval: { read: "deny", write: "prompt" } },
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"read" rules'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"write" rules'));
  });

  it("should map folder-shaped file ask rules to tools.restrictedFolders with a warning", async () => {
    const logger = createLogger();
    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {
          read: { "*": "allow", "secrets/**": "ask", "./vault/": "ask", "src/**": "allow" },
          edit: { "*": "allow", "secrets/**": "ask" },
        },
      }),
      logger: logger as never,
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: {
        restrictedFolders: ["secrets", "vault"],
        approval: { read: "allow", edit: "allow" },
      },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'folder-scoped "read" ask rules were written as tools.restrictedFolders',
      ),
    );
  });

  it("should keep collapsing file rules that are not folder-shaped asks under a catch-all allow", async () => {
    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {
          // A glob in the folder part, a file pattern and a deny path rule have
          // no restricted-folder form; neither has a folder ask without a
          // catch-all allow, nor a category oh-my-pi does not match by path.
          read: { "*": "allow", "**/secrets/**": "ask" },
          edit: { "*": "allow", ".env": "ask" },
          write: { "*": "allow", "secrets/**": "ask", "dist/**": "deny" },
          grep: { "*": "allow", "secrets/**": "ask" },
          glob: { "secrets/**": "ask" },
        },
      }),
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: {
        approval: {
          read: "prompt",
          edit: "prompt",
          write: "deny",
          grep: "prompt",
          glob: "prompt",
        },
      },
    });
  });

  it("should add derived restricted folders to the override or the existing list", async () => {
    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      ["tools:", "  restrictedFolders:", "    - ~/private", "    - secrets", ""].join("\n"),
    );
    const read = { "*": "allow", "secrets/**": "ask", "vault/**": "ask" } as const;

    const kept = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: { read } }),
    });
    expect(loadYaml(kept.getFileContent())).toEqual({
      tools: { restrictedFolders: ["~/private", "secrets", "vault"], approval: { read: "allow" } },
    });

    const authored = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { read },
        omp: { restrictedFolders: ["~/work"] },
      }).forTarget({ toolTarget: "omp" }),
    });
    expect(loadYaml(authored.getFileContent())).toEqual({
      tools: { restrictedFolders: ["~/work", "secrets", "vault"], approval: { read: "allow" } },
    });
  });

  it("should skip categories oh-my-pi has no tool for and honor all-tools restrictions on bash", async () => {
    const logger = createLogger();
    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {
          "*": { "npm publish *": "deny" },
          bash: { "npm *": "allow" },
          webfetch: { "*": "allow" },
          notebookedit: { "*": "deny" },
          mcp: { "*": "deny" },
          mcp__github__create_issue: { "*": "deny" },
        },
      }),
      logger: logger as never,
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: {
        // A pattern-specific all-tools deny makes every other tool prompt.
        approval: {
          mcp__github__create_issue: "deny",
          read: "prompt",
          edit: "prompt",
          write: "prompt",
          grep: "prompt",
          glob: "prompt",
          web_search: "prompt",
          task: "prompt",
        },
      },
      bash: {
        // A bash allow that an all-tools restriction overlaps is withheld.
        patterns: [{ match: "npm publish *", approval: "deny" }],
      },
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"webfetch"'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"notebookedit"'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"mcp"'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"*" category'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("mcp__<server>_<tool>"));
  });

  it("should apply an all-tools catch-all deny to every tool even without a bash category", async () => {
    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { "*": { "*": "deny" }, read: { "*": "allow" }, eval: { "*": "allow" } },
      }),
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: {
        approval: {
          read: "deny",
          eval: "deny",
          edit: "deny",
          write: "deny",
          grep: "deny",
          glob: "deny",
          web_search: "deny",
          task: "deny",
        },
      },
      bash: { patterns: [{ match: "*", approval: "deny" }] },
    });
  });

  it("should raise kept unmanaged approval keys to an all-tools restriction", async () => {
    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      ["tools:", "  approval:", "    eval: allow", "    mcp__x_y: deny", ""].join("\n"),
    );

    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: { "*": { "*": "ask" } } }),
    });

    expect(loadYaml(permissions.getFileContent())).toMatchObject({
      tools: { approval: { eval: "prompt", mcp__x_y: "deny", read: "prompt" } },
      bash: { patterns: [{ match: "*", approval: "prompt" }] },
    });
  });

  it("should write the stricter policy when agent and task share the task key", async () => {
    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { task: { "*": "deny" }, agent: { "*": "allow" } },
      }),
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: { approval: { task: "deny" } },
    });
  });

  it("should widen ? and [...] in bash deny and ask patterns and keep them literal in allow", async () => {
    const logger = createLogger();
    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {
          bash: {
            "ls ?": "allow",
            "rm -r? *": "deny",
            "git [pP]ush *": "ask",
            "mv []a] *": "deny",
            "cp [": "deny",
          },
        },
      }),
      logger: logger as never,
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: { approval: { bash: "prompt" } },
      bash: {
        patterns: [
          { match: "rm -r* *", approval: "deny" },
          { match: "mv * *", approval: "deny" },
          { match: "cp *", approval: "deny" },
          { match: "git *ush *", approval: "prompt" },
          { match: "ls ?", approval: "allow" },
        ],
      },
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"ls ?"'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"rm -r? *"'));
  });

  it("should write the tool-scoped omp block over the shared one", async () => {
    const rulesyncPermissions = rulesyncPermissionsFrom({
      permission: { read: { "*": "allow" } },
      omp: { permission: { read: { "*": "deny" }, eval: { "*": "prompt" } } },
    }).forTarget({ toolTarget: "omp" });

    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    expect(loadYaml(permissions.getFileContent())).toMatchObject({
      tools: { approval: { read: "deny" } },
    });
  });

  it("should write the omp.approvalMode override to tools.approvalMode", async () => {
    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      ["tools:", "  approvalMode: yolo", "  maxTimeout: 30", ""].join("\n"),
    );
    const rulesyncPermissions = rulesyncPermissionsFrom({
      permission: { read: { "*": "allow" } },
      omp: { permission: { edit: { "*": "ask" } }, approvalMode: "always-ask" },
    }).forTarget({ toolTarget: "omp" });

    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions,
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: {
        approvalMode: "always-ask",
        maxTimeout: 30,
        approval: { read: "allow", edit: "prompt" },
      },
    });
  });

  it("should keep an existing tools.approvalMode when the override is not authored", async () => {
    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      ["tools:", "  approvalMode: write", ""].join("\n"),
    );

    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: { read: { "*": "allow" } } }),
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: { approvalMode: "write", approval: { read: "allow" } },
    });
  });

  it("should write the always-ask-cached approval mode", async () => {
    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { read: { "*": "allow" } },
        omp: { approvalMode: "always-ask-cached" },
      }).forTarget({ toolTarget: "omp" }),
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: { approvalMode: "always-ask-cached", approval: { read: "allow" } },
    });
  });

  it("should write the approval mode even when no permission rules are authored", async () => {
    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {},
        omp: { approvalMode: "write" },
      }).forTarget({ toolTarget: "omp" }),
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({ tools: { approvalMode: "write" } });
  });

  it("should import only an approval mode oh-my-pi honors into the omp override", async () => {
    const importMode = (mode: string) =>
      new OmpPermissions({
        outputRoot: testDir,
        relativeDirPath: ".omp",
        relativeFilePath: "config.yml",
        fileContent: ["tools:", `  approvalMode: ${mode}`, ""].join("\n"),
      })
        .toRulesyncPermissions()
        .getJson();

    expect(importMode("always-ask").omp).toEqual({ approvalMode: "always-ask" });
    expect(importMode("always-ask-cached").omp).toEqual({ approvalMode: "always-ask-cached" });
    // oh-my-pi matches the mode exactly, so these fall back to its default.
    expect(importMode("Write").omp).toBeUndefined();
    expect(importMode("exec").omp).toBeUndefined();
  });

  it.each([false, true])(
    "should write the omp.restrictedFolders override to tools.restrictedFolders (global: %s)",
    async (global) => {
      const dir = global ? join(".omp", "agent") : ".omp";
      await writeFileContent(
        join(testDir, dir, "config.yml"),
        [
          "tools:",
          "  approvalMode: write",
          "  maxTimeout: 30",
          "  restrictedFolders:",
          "    - ~/old",
          "",
        ].join("\n"),
      );

      const permissions = await OmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        global,
        rulesyncPermissions: rulesyncPermissionsFrom({
          permission: { read: { "*": "allow" } },
          omp: { restrictedFolders: ["~/secrets", "C:/work/payments"] },
        }).forTarget({ toolTarget: "omp" }),
      });

      expect(permissions.getRelativeDirPath()).toBe(dir);
      expect(loadYaml(permissions.getFileContent())).toEqual({
        tools: {
          approvalMode: "write",
          maxTimeout: 30,
          restrictedFolders: ["~/secrets", "C:/work/payments"],
          approval: { read: "allow" },
        },
      });
    },
  );

  it("should write an authored empty omp.restrictedFolders list", async () => {
    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      ["tools:", "  restrictedFolders:", "    - ~/secrets", ""].join("\n"),
    );

    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {},
        omp: { restrictedFolders: [] },
      }).forTarget({ toolTarget: "omp" }),
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({ tools: { restrictedFolders: [] } });
  });

  it("should keep an existing tools.restrictedFolders when the override is not authored", async () => {
    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      ["tools:", "  restrictedFolders:", "    - ~/secrets", ""].join("\n"),
    );

    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: { read: { "*": "allow" } } }),
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: { restrictedFolders: ["~/secrets"], approval: { read: "allow" } },
    });
  });

  it("should import tools.restrictedFolders into the omp override", () => {
    const importFolders = (lines: string[]) =>
      new OmpPermissions({
        outputRoot: testDir,
        relativeDirPath: ".omp",
        relativeFilePath: "config.yml",
        fileContent: ["tools:", "  approvalMode: always-ask", ...lines, ""].join("\n"),
      })
        .toRulesyncPermissions()
        .getJson();

    expect(
      importFolders(["  restrictedFolders:", "    - ~/secrets", "    - 42", "    - ./vault"]).omp,
    ).toEqual({ approvalMode: "always-ask", restrictedFolders: ["~/secrets", "./vault"] });
    expect(importFolders(["  restrictedFolders: []"]).omp).toEqual({
      approvalMode: "always-ask",
      restrictedFolders: [],
    });
    // Not a list: oh-my-pi ignores it, so nothing is imported.
    expect(importFolders(["  restrictedFolders: ~/secrets"]).omp).toEqual({
      approvalMode: "always-ask",
    });
    // No string entry survives: nothing is imported rather than an empty list.
    expect(importFolders(["  restrictedFolders:", "    - 42"]).omp).toEqual({
      approvalMode: "always-ask",
    });
  });

  it.each([false, true])(
    "should write the omp.toolInterceptor override verbatim (global: %s)",
    async (global) => {
      const dir = global ? join(".omp", "agent") : ".omp";
      await writeFileContent(
        join(testDir, dir, "config.yml"),
        ["theme: dark", "toolInterceptor:", "  enabled: false", ""].join("\n"),
      );
      const toolInterceptor = {
        enabled: true,
        rules: [
          { tools: ["bash"], pattern: "^npm ", message: "Use pnpm." },
          { path: "~/work", rules: [{ question: "Does it edit a lockfile?", message: "No." }] },
        ],
      };

      const permissions = await OmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        global,
        rulesyncPermissions: rulesyncPermissionsFrom({
          permission: { read: { "*": "allow" } },
          omp: { toolInterceptor },
        }).forTarget({ toolTarget: "omp" }),
      });

      expect(permissions.getRelativeDirPath()).toBe(dir);
      expect(loadYaml(permissions.getFileContent())).toEqual({
        theme: "dark",
        toolInterceptor,
        tools: { approval: { read: "allow" } },
      });
    },
  );

  it("should keep a hand-written toolInterceptor stable across generate, import and generate", async () => {
    const handWritten = [
      "toolInterceptor:",
      "  enabled: true",
      "  rules:",
      "    - tools: [eval]",
      "      pattern: read",
      "      message: Use the read tool.",
      "",
    ].join("\n");
    await writeFileContent(join(testDir, ".omp", "config.yml"), handWritten);

    // Not authored: the block is left as it is, twice over.
    for (let i = 0; i < 2; i++) {
      const permissions = await OmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissionsFrom({ permission: { read: { "*": "allow" } } }),
      });
      await writeFileContent(join(testDir, ".omp", "config.yml"), permissions.getFileContent());
    }
    const afterGenerate = loadYaml(await readFileContent(join(testDir, ".omp", "config.yml")));
    expect(afterGenerate).toEqual({
      toolInterceptor: {
        enabled: true,
        rules: [{ tools: ["eval"], pattern: "read", message: "Use the read tool." }],
      },
      tools: { approval: { read: "allow" } },
    });

    // Imported into the override, then generated again from it: unchanged.
    const imported = (await OmpPermissions.fromFile({ outputRoot: testDir }))
      .toRulesyncPermissions()
      .getJson();
    expect(imported.omp).toEqual({
      toolInterceptor: (afterGenerate as Record<string, unknown>).toolInterceptor,
    });
    for (let i = 0; i < 2; i++) {
      const permissions = await OmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissionsFrom(imported).forTarget({ toolTarget: "omp" }),
      });
      await writeFileContent(join(testDir, ".omp", "config.yml"), permissions.getFileContent());
    }
    expect(loadYaml(await readFileContent(join(testDir, ".omp", "config.yml")))).toEqual(
      afterGenerate,
    );
  });

  it("should warn about toolInterceptor rules oh-my-pi would reject", async () => {
    const logger = createLogger();
    await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger: logger as never,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {},
        omp: {
          toolInterceptor: {
            rules: [
              { tools: ["bash"], pattern: "^npm ", message: "Use pnpm." },
              { question: "Is it slow?" },
              { path: "~/w", rules: [{ question: "Q?", message: "M." }] },
              { path: "~/w", rules: [{ message: "no matcher" }] },
              { path: "~/w", pattern: "x", message: "own rule", items: [] },
              "npm",
            ],
          },
        },
      }).forTarget({ toolTarget: "omp" }),
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain("entries [1, 3, 5]");
  });

  it("should not warn about well-formed toolInterceptor rules", async () => {
    const logger = createLogger();
    await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      logger: logger as never,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: {},
        omp: { toolInterceptor: { enabled: true, rules: [{ pattern: "x", message: "m" }] } },
      }).forTarget({ toolTarget: "omp" }),
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("should not import a malformed toolInterceptor block", () => {
    const importInterceptor = (lines: string[]) =>
      new OmpPermissions({
        outputRoot: testDir,
        relativeDirPath: ".omp",
        relativeFilePath: "config.yml",
        fileContent: lines.join("\n"),
      })
        .toRulesyncPermissions()
        .getJson().omp;

    expect(importInterceptor(["toolInterceptor: true"])).toBeUndefined();
    expect(importInterceptor(["toolInterceptor:", "  enabled: yes-please"])).toBeUndefined();
    expect(importInterceptor(["toolInterceptor:", "  rules: npm"])).toBeUndefined();
  });

  it("should refuse to rewrite a config.yml whose root is not a mapping", async () => {
    await writeFileContent(join(testDir, ".omp", "config.yml"), "- not a mapping\n");

    await expect(
      OmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissionsFrom({ permission: { read: { "*": "allow" } } }),
      }),
    ).rejects.toThrow();
  });

  it("should import tools.approval and bash.patterns into canonical rules", async () => {
    await writeFileContent(
      join(testDir, ".omp", "agent", "config.yml"),
      [
        "tools:",
        "  approvalMode: write",
        "  approval:",
        "    bash: Prompt",
        "    web_search: deny",
        "    task: allow",
        "    agent: deny",
        "    eval: prompt",
        "    read: bogus",
        "bash:",
        "  patterns:",
        "    - match: '  git   status '",
        "      approval: allow",
        "    - match: git status",
        "      approval: deny",
        "    - match: rm -rf *",
        "      approval: deny",
        "    - match: '*'",
        "      approval: allow",
        "",
      ].join("\n"),
    );

    const permissions = await OmpPermissions.fromFile({ outputRoot: testDir, global: true });
    const json = permissions.toRulesyncPermissions().getJson();

    expect(json.permission).toEqual({
      // A `prompt` policy behind a lone `*` allow pattern stays `ask`.
      // Whitespace runs collapse, and the later duplicate is never consulted.
      bash: { "git status": "allow", "rm -rf *": "deny", "*": "ask" },
      websearch: { "*": "deny" },
      // A verbatim `agent` key and `task` import to one category; the stricter wins.
      agent: { "*": "deny" },
      eval: { "*": "ask" },
    });
  });

  it("should import path-scoped restrictions as global rules and skip path-scoped allows", () => {
    const logger = createLogger();
    const json = new OmpPermissions({
      outputRoot: testDir,
      relativeDirPath: ".omp",
      relativeFilePath: "config.yml",
      fileContent: [
        "bash:",
        "  patterns:",
        "    - path: ./service",
        "      match: make deploy*",
        "      approval: allow",
        "      items:",
        "        - match: rm -rf *",
        "          approval: deny",
        "        - pathPrefix: ./service/sub",
        "          values:",
        "            - match: curl *",
        "              approval: prompt",
        "    - match: git *",
        "      approval: allow",
        "    - path: ./other",
        "      match: git *",
        "      approval: deny",
        "    - path: ~",
        "      match: ls *",
        "      approval: allow",
        "",
      ].join("\n"),
    })
      .toRulesyncPermissions({ logger: logger as never })
      .getJson();

    expect(json.permission).toEqual({
      // `make deploy*` (scoped allow) is skipped. The scoped `git *` deny comes
      // after the unscoped allow, which oh-my-pi matches first everywhere.
      // `path: ~` holds no string, so that entry is unscoped.
      bash: { "rm -rf *": "deny", "curl *": "ask", "git *": "allow", "ls *": "allow" },
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('scoped to "./service"'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"make deploy*"'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"rm -rf *", "curl *"'));
  });

  it("should never let a scope-derived rule beat a later unscoped rule for the same pattern", () => {
    const logger = createLogger();
    const json = new OmpPermissions({
      outputRoot: testDir,
      relativeDirPath: ".omp",
      relativeFilePath: "config.yml",
      fileContent: [
        "bash:",
        "  patterns:",
        "    - path: ~/a",
        "      match: rm *",
        "      approval: prompt",
        "    - match: rm *",
        "      approval: deny",
        "    - path: ~/b",
        "      match: curl *",
        "      approval: deny",
        "    - match: curl *",
        "      approval: prompt",
        "    - path: ~/c",
        "      match: rm *",
        "      approval: deny",
        "    - path: ~/d",
        "      match: rm *",
        "      approval: prompt",
        "",
      ].join("\n"),
    })
      .toRulesyncPermissions({ logger: logger as never })
      .getJson();

    // The stricter of a scope-derived rule and a later unscoped one wins.
    expect(json.permission).toEqual({ bash: { "rm *": "deny", "curl *": "deny" } });
    // The `~/c` and `~/d` rules changed nothing, so no warning lists them.
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('"~/c"'));
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('"~/d"'));
  });

  it("should warn when it skips a reserved bash pattern on import", () => {
    const logger = createLogger();
    const json = new OmpPermissions({
      outputRoot: testDir,
      relativeDirPath: ".omp",
      relativeFilePath: "config.yml",
      fileContent: [
        "bash:",
        "  patterns:",
        "    - match: __proto__",
        "      approval: deny",
        "    - match: git *",
        "      approval: allow",
        "",
      ].join("\n"),
    })
      .toRulesyncPermissions({ logger: logger as never })
      .getJson();

    expect(json.permission).toEqual({ bash: { "git *": "allow" } });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Skipping imported oh-my-pi permission rule for "bash" pattern "__proto__"',
      ),
    );
  });

  it("should keep a prompt bash policy so a critical command cannot skip an ask rule", async () => {
    const logger = createLogger();
    const source = { bash: { "*": "allow", "rm *": "ask" } };
    const permissions = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: source }),
      logger: logger as never,
    });

    expect(loadYaml(permissions.getFileContent())).toEqual({
      tools: { approval: { bash: "prompt" } },
      bash: {
        patterns: [
          { match: "rm *", approval: "prompt" },
          { match: "*", approval: "allow" },
        ],
      },
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("critical command"));
    expect(permissions.toRulesyncPermissions().getJson().permission).toEqual(source);
  });

  it("should keep a hand-written prompt bash policy behind a lone * allow pattern as ask", async () => {
    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      [
        "tools:",
        "  approval:",
        "    bash: prompt",
        "bash:",
        "  patterns:",
        "    - match: git status",
        "      approval: allow",
        "    - match: '*'",
        "      approval: allow",
        "",
      ].join("\n"),
    );

    const permissions = await OmpPermissions.fromFile({ outputRoot: testDir });

    expect(permissions.toRulesyncPermissions().getJson().permission).toEqual({
      bash: { "git status": "allow", "*": "ask" },
    });
  });

  it("should import a lone * allow pattern without an allow policy as ask", async () => {
    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      [
        "bash:",
        "  patterns:",
        "    - match: rm *",
        "      approval: deny",
        "    - match: '*'",
        "      approval: allow",
        "",
      ].join("\n"),
    );

    const permissions = await OmpPermissions.fromFile({ outputRoot: testDir });

    expect(permissions.toRulesyncPermissions().getJson().permission).toEqual({
      bash: { "rm *": "deny", "*": "ask" },
    });
  });

  it("should round-trip ask-only bash rules without adding a catch-all", async () => {
    const source = { bash: { "git push *": "ask", "git *": "allow" } };
    const generated = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: source }),
    });

    expect(generated.toRulesyncPermissions().getJson().permission).toEqual(source);
  });

  it("should import a tools.approval.bash deny over a * allow pattern", async () => {
    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      [
        "tools:",
        "  approval:",
        "    bash: deny",
        "bash:",
        "  patterns:",
        "    - match: '*'",
        "      approval: allow",
        "",
      ].join("\n"),
    );

    const permissions = await OmpPermissions.fromFile({ outputRoot: testDir });

    expect(permissions.toRulesyncPermissions().getJson().permission).toEqual({
      bash: { "*": "deny" },
    });
  });

  it("should round-trip generated output back to the same canonical rules", async () => {
    const source = {
      bash: { "rm -rf *": "deny", "git *": "allow", "*": "allow" },
      read: { "*": "allow" },
      agent: { "*": "ask" },
    };
    const generated = await OmpPermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: source }),
    });

    const imported = new OmpPermissions({
      outputRoot: testDir,
      relativeDirPath: ".omp",
      relativeFilePath: "config.yml",
      fileContent: generated.getFileContent(),
    })
      .toRulesyncPermissions()
      .getJson();

    expect(imported.permission).toEqual(source);
  });
});

describe("OmpPermissions with a relocated agent directory", () => {
  const originalProfile = process.env.OMP_PROFILE;
  const originalHomeDir = process.env.HOME_DIR;

  beforeEach(() => {
    process.env.HOME_DIR = "/rulesync-home";
  });

  afterEach(() => {
    if (originalProfile === undefined) delete process.env.OMP_PROFILE;
    else process.env.OMP_PROFILE = originalProfile;
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
  });

  it("writes config.yml at the agent directory root and imports into the rulesync home", () => {
    process.env.OMP_PROFILE = "work";
    expect(OmpPermissions.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ".",
      relativeFilePath: "config.yml",
    });

    const permissions = new OmpPermissions({
      outputRoot: "/rulesync-home/.omp/profiles/work/agent",
      relativeDirPath: ".",
      relativeFilePath: "config.yml",
      fileContent: "tools:\n  approval:\n    read: allow\n",
      global: true,
    });
    expect(permissions.toRulesyncPermissions().getOutputRoot()).toBe("/rulesync-home");
    expect(permissions.shouldSkipCreationWhenPayloadEmpty()).toBe(true);
  });
});
