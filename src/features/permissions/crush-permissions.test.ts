import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { CrushPermissions } from "./crush-permissions.js";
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

describe("CrushPermissions", () => {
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

  const projectConfigPath = () => join(testDir, "crush.json");

  describe("getSettablePaths", () => {
    it("should point to crush.json in project mode", () => {
      expect(CrushPermissions.getSettablePaths({ global: false })).toEqual({
        relativeDirPath: ".",
        relativeFilePath: "crush.json",
      });
    });

    it("should point to .config/crush/crush.json in global mode", () => {
      expect(CrushPermissions.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: join(".config", "crush"),
        relativeFilePath: "crush.json",
      });
    });
  });

  describe("flags", () => {
    it("should never be deletable and skip creation for an empty payload", () => {
      const permissions = new CrushPermissions({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "crush.json",
        fileContent: "",
      });
      expect(permissions.isDeletable()).toBe(false);
      expect(permissions.shouldSkipCreationWhenPayloadEmpty()).toBe(true);
    });
  });

  describe("fromRulesyncPermissions", () => {
    it("should write catch-all allows to allowed_tools and denies to disabled_tools", async () => {
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          bash: { "*": "allow" },
          read: { "**": "allow" },
          webfetch: { "*": "deny" },
          sourcegraph: { "*": "deny" },
          edit: { "*": "ask" },
          mcp__github__create_issue: { "*": "allow" },
        }),
      });

      expect(permissions.getJson()).toEqual({
        permissions: { allowed_tools: ["bash", "view", "mcp__github__create_issue"] },
        options: { disabled_tools: ["fetch", "sourcegraph"] },
      });
    });

    it("should replace the legacy MCP spelling of a managed category and keep unmanaged ones", async () => {
      await writeFileContent(
        projectConfigPath(),
        JSON.stringify({
          permissions: {
            allowed_tools: [
              "mcp_github_create_issue",
              "mcp_github_delete_repo",
              "mcp_slack_post_message",
              "mcp_github_create_issue:execute",
            ],
          },
        }),
      );

      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          mcp__github__create_issue: { "*": "allow" },
          mcp__github__delete_repo: { "*": "ask" },
        }),
      });

      // The managed categories' legacy entries are rebuilt (the `ask` one is
      // retracted rather than left for Crush's upgrade shim to approve);
      // the unmanaged legacy entry and the `tool:action` pair stay.
      expect(permissions.getJson()).toEqual({
        permissions: {
          allowed_tools: [
            "mcp_slack_post_message",
            "mcp_github_create_issue:execute",
            "mcp__github__create_issue",
          ],
        },
      });
    });

    it("should also write the legacy spelling of an allowed MCP tool Crush hashes, and warn", async () => {
      const logger = createMockLogger();
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          "mcp__docker.io__list": { "*": "allow" },
          mcp__github__create_issue: { "*": "allow" },
        }),
        logger,
      });

      // Crush v0.105.0+ registers `docker.io`'s tool under a hashed name; the
      // legacy spelling is the one its upgrade shim turns into that name.
      expect(permissions.getJson()).toEqual({
        permissions: {
          allowed_tools: [
            "mcp__docker.io__list",
            "mcp_docker.io_list",
            "mcp__github__create_issue",
          ],
        },
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('legacy spelling "mcp_docker.io_list" is written next to it'),
      );

      // Regenerating over that output is stable, and an `ask` retracts both.
      await writeFileContent(projectConfigPath(), permissions.getFileContent());
      const regenerated = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          "mcp__docker.io__list": { "*": "allow" },
          mcp__github__create_issue: { "*": "allow" },
        }),
      });
      expect(regenerated.getJson()).toEqual(permissions.getJson());

      const retracted = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          "mcp__docker.io__list": { "*": "ask" },
          mcp__github__create_issue: { "*": "allow" },
        }),
      });
      expect(retracted.getJson()).toEqual({
        permissions: { allowed_tools: ["mcp__github__create_issue"] },
      });
    });

    it("should skip pattern-specific rules and keep a restricted tool on prompt", async () => {
      const logger = createMockLogger();
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          bash: { "*": "allow", "git push *": "deny" },
          read: { "*": "allow", "*.env": "ask" },
          write: { "*": "allow", "src/**": "allow" },
        }),
        logger,
      });

      // `write` only carries a pattern-specific allow, so its catch-all allow
      // is still written; `bash` and `read` carry restrictions and stay off.
      expect(permissions.getJson()).toEqual({
        permissions: { allowed_tools: ["write"] },
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"git push *"'));
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Crush keeps prompting for "bash"'),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Crush keeps prompting for "view"'),
      );
    });

    it("should honor an all-tools restriction on bash and skip the * category itself", async () => {
      const logger = createMockLogger();
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          "*": { "*": "allow", "rm -rf *": "deny" },
          bash: { "*": "allow" },
          read: { "*": "allow" },
        }),
        logger,
      });

      // The `*` deny is mirrored onto bash, which then carries a restriction,
      // and it withholds the `read` catch-all allow too: the stricter rule wins
      // whatever its width, so Crush keeps prompting for `view`.
      expect(permissions.getJson()).toEqual({});
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Crush has no allow-all or disable-all tool list"),
      );
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("read: *"));
    });

    it("should keep a tool a '*' path deny covers out of allowed_tools and keep safe_commands", async () => {
      const logger = createMockLogger();
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          "*": { ".env": "deny" },
          read: { "*": "allow" },
          edit: { "*": "allow" },
          bash: { "go build": "allow" },
        }),
        logger,
      });

      expect(permissions.getJson()).toEqual({
        permissions: { safe_commands: ["go build"] },
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("read: *, edit: *"));
    });

    it("should map exact allows to safe_commands and whole-command denies to blocked_commands", async () => {
      const logger = createMockLogger();
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          bash: {
            "go build": "allow",
            "cargo check --workspace": "allow",
            "git *": "allow",
            "nohup make": "allow",
            "/usr/bin/make": "allow",
            'echo "hi"': "allow",
            "kubectl *": "deny",
            terraform: "deny",
            "npm publish *": "deny",
            "helm *": "ask",
          },
          read: { "*": "allow" },
        }),
        logger,
      });

      expect(permissions.getJson()).toEqual({
        permissions: {
          allowed_tools: ["view"],
          safe_commands: ["go build", "cargo check --workspace"],
          blocked_commands: ["kubectl", "terraform"],
        },
      });
      for (const skipped of ["git *", "nohup make", "/usr/bin/make", "npm publish *", "helm *"]) {
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`"${skipped}"`));
      }
      // A blocked command is not a full deny, which is reported.
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("which is not a full deny"));
      // An ask is never written to blocked_commands, which would refuse the
      // command's read-only forms outright.
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Crush has no per-command prompt list"),
      );
    });

    // The `rm*` an import adds beside a prefix deny `rm` reaches only commands
    // such as `rmdir`, which Crush cannot name; `rm` is reported on its own.
    it("does not report the prefix glob an import adds beside a whole-command deny", async () => {
      const logger = createMockLogger();
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          bash: { rm: "deny", "rm *": "deny", "rm*": "deny" },
        }),
        logger,
      });

      expect(permissions.getJson()).toEqual({ permissions: { blocked_commands: ["rm"] } });
      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      expect(warnings.some((warning) => warning.includes('"rm*"'))).toBe(false);
      expect(warnings.some((warning) => warning.includes("which is not a full deny"))).toBe(true);
    });

    it("should withhold a safe command line that any deny or ask overlaps", async () => {
      const logger = createMockLogger();
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          "*": { "git push": "deny" },
          bash: {
            // Crush also approves `go build --`, which the deny names.
            "go build": "allow",
            "go build *": "deny",
            // Crush approves `nice npm test` as `npm test`.
            "npm test": "allow",
            "nice *": "ask",
            // An all-tools deny on the same line wins over the allow.
            "git push": "allow",
          },
        }),
        logger,
      });

      expect(permissions.getJson()).toEqual({});
      for (const withheld of ["go build", "npm test"]) {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `pattern "${withheld}") is not added to permissions.safe_commands`,
          ),
        );
      }
    });

    it("should compare wrapper spellings with a path or another case", async () => {
      const logger = createMockLogger();
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          bash: {
            // Crush approves `/usr/bin/env go build` and `NICE make` as well.
            "go build": "allow",
            "/usr/bin/env *": "deny",
            make: "allow",
            "NICE *": "ask",
          },
        }),
        logger,
      });

      expect(permissions.getJson()).toEqual({});
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/pattern "go build"\).*"\/usr\/bin\/env \*"/),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/pattern "make"\).*"NICE \*"/),
      );
      for (const withheld of ["go build", "make"]) {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `pattern "${withheld}") is not added to permissions.safe_commands`,
          ),
        );
      }
    });

    it("should withhold safe commands shadowed by denied executable paths", async () => {
      const logger = createMockLogger();
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          bash: {
            "go build": "allow",
            "/usr/bin/go build": "deny",
            "cargo test": "allow",
          },
        }),
        logger,
      });

      expect(permissions.getJson()).toEqual({ permissions: { safe_commands: ["cargo test"] } });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/pattern "go build"\).*"\/usr\/bin\/go build"/),
      );
    });

    it("should remove an existing safe command when a path-qualified deny covers it", async () => {
      const logger = createMockLogger();
      await writeFileContent(
        projectConfigPath(),
        JSON.stringify({ permissions: { safe_commands: ["go build", "cargo test"] } }),
      );

      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ bash: { "/usr/bin/go build": "deny" } }),
        logger,
      });

      expect(permissions.getJson()).toEqual({ permissions: { safe_commands: ["cargo test"] } });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"go build" was removed'));
    });

    it.each([
      ["a path-qualified ask", "/usr/bin/go build", "ask"],
      ["a Windows executable with mixed case", "bin\\GO.EXE build", "deny"],
      ["a path-qualified -- form", "/usr/bin/go build --*", "deny"],
      ["a restriction differing only in argument case", "go BUILD", "deny"],
    ] as const)(
      "should withhold a safe command shadowed by %s",
      async (_case, restricted, action) => {
        const logger = createMockLogger();
        const permissions = await CrushPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: rulesyncPermissions({
            bash: { "go build": "allow", [restricted]: action },
          }),
          logger,
        });

        expect(permissions.getJson()).toEqual({});
        // Rule names are JSON-quoted in the warning, so a backslash appears doubled.
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `(pattern "go build") is not added to permissions.safe_commands because the deny/ask rule(s) ${JSON.stringify(restricted)} `,
          ),
        );
      },
    );

    it.each([
      ["a relative path", { "go build": "allow", "./nice *": "deny" }],
      ["a Windows path with a suffix", { "go build": "allow", "bin\\Env.EXE *": "ask" }],
      ["a wildcard directory", { "go build": "allow", "b*nohup *": "ask" }],
      ["a wildcard across a directory", { "go build": "allow", "/u*v *": "deny" }],
      ["a wildcard inside a wrapper name", { "go build": "allow", "u*v *": "deny" }],
    ] as const)("should compare wrapper spellings with %s", async (_label, bash) => {
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ bash: { ...bash } }),
      });

      expect(permissions.getJson()).toEqual({});
    });

    it("should not let an unrelated restriction withhold a safe line", async () => {
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          bash: { "cargo check": "allow", "rm *": "deny", "rm*": "deny", "./scripts/x *": "ask" },
        }),
      });

      expect(permissions.getJson()).toEqual({
        permissions: { safe_commands: ["cargo check"], blocked_commands: ["rm"] },
      });
    });

    it("should not block a command wrapper or keyword, which Crush resolves first", async () => {
      const logger = createMockLogger();
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          bash: { "nice *": "deny", time: "deny", "kubectl *": "deny" },
        }),
        logger,
      });

      expect(permissions.getJson()).toEqual({ permissions: { blocked_commands: ["kubectl"] } });
      for (const name of ["nice", "time"]) {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`command wrapper or keyword "${name}"`),
        );
      }
    });

    it("should warn when a kept blocked command refuses a safe line", async () => {
      const logger = createMockLogger();
      await writeFileContent(
        projectConfigPath(),
        JSON.stringify({ permissions: { blocked_commands: ["/usr/bin/NPM"] } }),
      );

      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ bash: { "npm test": "allow" } }),
        logger,
      });

      expect(permissions.getJson()).toEqual({
        permissions: { safe_commands: ["npm test"], blocked_commands: ["/usr/bin/NPM"] },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('blocked_commands entry "/usr/bin/NPM" is kept'),
      );
    });

    it("should not block the command of an allowed safe line", async () => {
      const logger = createMockLogger();
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          bash: { npm: "deny", "npm test": "allow" },
        }),
        logger,
      });

      // Blocking `npm` would make Crush refuse the allowed `npm test`.
      expect(permissions.getJson()).toEqual({ permissions: { safe_commands: ["npm test"] } });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('on "npm" is not added to permissions.blocked_commands'),
      );
    });

    it("should keep hand-written blocked commands whatever the canonical rules say", async () => {
      await writeFileContent(
        projectConfigPath(),
        JSON.stringify({ permissions: { blocked_commands: ["kubectl", "helm"] } }),
      );

      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          bash: { "kubectl get *": "deny", "helm *": "allow", "docker *": "deny" },
        }),
      });

      expect(permissions.getJson()).toEqual({
        permissions: { blocked_commands: ["kubectl", "helm", "docker"] },
      });
    });

    it("should withhold every safe command line under a catch-all ask", async () => {
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          bash: { "*": "ask", "go build": "allow" },
        }),
      });

      expect(permissions.getJson()).toEqual({});
    });

    it("should keep the user's command entries and drop safe ones a restriction covers", async () => {
      const logger = createMockLogger();
      await writeFileContent(
        projectConfigPath(),
        JSON.stringify({
          permissions: {
            allowed_commands: ["curl"],
            safe_commands: ["make lint", "rm -rf build", "ls *.txt", "go build"],
            blocked_commands: ["terraform", "/usr/bin/Kubectl"],
          },
        }),
      );

      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          bash: { "rm *": "deny", "kubectl *": "allow", "go build": "ask" },
        }),
        logger,
      });

      // `rm -rf build` would auto-approve a denied command, `ls *.txt` cannot be
      // analyzed while the config restricts anything, and `go build` is now an
      // ask. Blocked entries are all kept, and the `rm *` deny adds `rm`.
      expect(permissions.getJson()).toEqual({
        permissions: {
          allowed_commands: ["curl"],
          safe_commands: ["make lint"],
          blocked_commands: ["terraform", "/usr/bin/Kubectl", "rm"],
        },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"rm -rf build" was removed'),
      );
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"ls *.txt" was removed'));
    });

    it("should not disable an MCP tool through options.disabled_tools", async () => {
      const logger = createMockLogger();
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          mcp__github__delete_repo: { "*": "deny" },
          mcp_slack_post_message: { "*": "deny" },
        }),
        logger,
      });

      expect(permissions.getJson()).toEqual({});
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"mcp__github__delete_repo" was skipped'),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"mcp_slack_post_message" was skipped'),
      );
    });

    it("should preserve unmanaged entries and sibling keys, and retract stale managed ones", async () => {
      await writeFileContent(
        projectConfigPath(),
        JSON.stringify({
          providers: { anthropic: {} },
          permissions: { allowed_tools: ["ls", "bash", "edit:write", "view:read"] },
          options: { debug: true, disabled_tools: ["sourcegraph", "view"] },
        }),
      );

      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          bash: { "*": "ask" },
          read: { "*": "allow" },
          edit: { "*": "deny" },
        }),
      });

      // `tool:action` entries are narrower than anything rulesync derives, so
      // they survive even for a managed tool; the bare `bash` is retracted.
      expect(permissions.getJson()).toEqual({
        providers: { anthropic: {} },
        permissions: { allowed_tools: ["ls", "edit:write", "view:read", "view"] },
        options: { debug: true, disabled_tools: ["sourcegraph", "edit"] },
      });
    });

    it("should retract an emptied list and leave absent groups absent", async () => {
      await writeFileContent(
        projectConfigPath(),
        JSON.stringify({ permissions: { allowed_tools: ["bash"] } }),
      );

      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ bash: { "*": "ask" } }),
      });

      expect(permissions.getJson()).toEqual({ permissions: {} });
    });

    it("should produce an empty payload when nothing is expressible", async () => {
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ bash: { "git *": "allow" } }),
      });

      expect(permissions.getJson()).toEqual({});
    });

    it("should write into an existing .crush.json instead of crush.json", async () => {
      await writeFileContent(join(testDir, ".crush.json"), JSON.stringify({ options: {} }));

      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ bash: { "*": "allow" } }),
      });

      expect(permissions.getRelativeFilePath()).toBe(".crush.json");
      expect(permissions.getJson()).toEqual({
        options: {},
        permissions: { allowed_tools: ["bash"] },
      });
    });

    it("should target ~/.config/crush/crush.json in global mode", async () => {
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ bash: { "*": "allow" } }),
        global: true,
      });

      expect(permissions.getRelativeDirPath()).toBe(join(".config", "crush"));
      expect(permissions.getRelativeFilePath()).toBe("crush.json");
    });

    it("should fail closed on an unparseable existing config", async () => {
      await writeFileContent(projectConfigPath(), "{ not json");

      await expect(
        CrushPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: rulesyncPermissions({ bash: { "*": "allow" } }),
        }),
      ).rejects.toThrow();
    });
  });

  describe("fromFile", () => {
    it("should read an existing config and default to empty when missing", async () => {
      const missing = await CrushPermissions.fromFile({ outputRoot: testDir });
      expect(missing.getJson()).toEqual({});

      await writeFileContent(
        projectConfigPath(),
        JSON.stringify({ permissions: { allowed_tools: ["bash"] } }),
      );
      const present = await CrushPermissions.fromFile({ outputRoot: testDir });
      expect(present.getJson()).toEqual({ permissions: { allowed_tools: ["bash"] } });
    });
  });

  describe("toRulesyncPermissions", () => {
    it("should fold a legacy twin of a plain MCP name into the current name's rule", async () => {
      await writeFileContent(
        projectConfigPath(),
        JSON.stringify({
          permissions: { allowed_tools: ["mcp__github__create_issue", "mcp_github_create_issue"] },
        }),
      );

      const imported = (await CrushPermissions.fromFile({ outputRoot: testDir }))
        .toRulesyncPermissions()
        .getJson().permission;
      expect(imported).toEqual({ mcp__github__create_issue: { "*": "allow" } });

      // Import followed by generate keeps only the current name.
      const regenerated = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions(imported),
      });
      expect(regenerated.getJson()).toEqual({
        permissions: { allowed_tools: ["mcp__github__create_issue"] },
      });

      // Switching it to `ask` over the original file retracts both entries
      // (the existing `permissions` group itself stays).
      const asked = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({ mcp__github__create_issue: { "*": "ask" } }),
      });
      expect(asked.getJson()).toEqual({ permissions: {} });
    });

    it("should fold the legacy twin of a hashed MCP name into the current name's rule", async () => {
      const allowedTools = [
        "mcp__docker.io__list",
        "mcp_docker.io_list",
        "mcp__github__create_issue",
        "mcp_slack_post_message",
      ];
      await writeFileContent(
        projectConfigPath(),
        JSON.stringify({ permissions: { allowed_tools: allowedTools } }),
      );

      const imported = (await CrushPermissions.fromFile({ outputRoot: testDir }))
        .toRulesyncPermissions()
        .getJson().permission;
      // The twin is not a category of its own; an unpaired legacy name is.
      expect(imported).toEqual({
        "mcp__docker.io__list": { "*": "allow" },
        mcp__github__create_issue: { "*": "allow" },
        mcp_slack_post_message: { "*": "allow" },
      });

      // Import followed by generate is stable.
      const regenerated = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions(imported),
      });
      expect(regenerated.getJson()).toEqual({
        permissions: {
          allowed_tools: [
            "mcp__docker.io__list",
            "mcp_docker.io_list",
            "mcp__github__create_issue",
            "mcp_slack_post_message",
          ],
        },
      });

      // Switching the hashed tool to `ask` retracts both of its entries.
      const asked = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions({
          ...imported,
          "mcp__docker.io__list": { "*": "ask" },
        }),
      });
      expect(asked.getJson()).toEqual({
        permissions: { allowed_tools: ["mcp__github__create_issue", "mcp_slack_post_message"] },
      });
    });

    it("should map both lists back to catch-all rules", () => {
      const permissions = new CrushPermissions({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "crush.json",
        fileContent: `{
          "permissions": { "allowed_tools": ["bash", "view", "edit:write", "mcp_github_create_issue", "mcp__slack__post_message", "sourcegraph", "__proto__", "toString"] },
          "options": { "disabled_tools": ["fetch", "sourcegraph", "valueOf"] }
        }`,
      });

      const json = permissions.toRulesyncPermissions().getJson();
      expect(json.permission).toEqual({
        bash: { "*": "allow" },
        read: { "*": "allow" },
        // A legacy MCP name stays as written; a current one is the canonical
        // MCP category already.
        mcp_github_create_issue: { "*": "allow" },
        mcp__slack__post_message: { "*": "allow" },
        webfetch: { "*": "deny" },
        // A disabled tool never runs, so the deny wins over the stale allow.
        sourcegraph: { "*": "deny" },
        // An inherited-property name gets its own bucket instead of writing
        // into Object.prototype's function.
        toString: { "*": "allow" },
        valueOf: { "*": "deny" },
      });
      expect(Object.hasOwn(Object.prototype.toString, "*")).toBe(false);
      expect(Object.hasOwn(Object.prototype.valueOf, "*")).toBe(false);
    });

    it("should warn when it drops a reserved tool name", () => {
      const logger = createMockLogger();
      const permissions = new CrushPermissions({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "crush.json",
        fileContent: `{ "permissions": { "allowed_tools": ["bash", "__proto__"] } }`,
      });

      const json = permissions.toRulesyncPermissions({ logger }).getJson();

      expect(json.permission).toEqual({ bash: { "*": "allow" } });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Skipping imported Crush permission rule for "__proto__"'),
      );
    });

    it("should map the command lists back to bash pattern rules", () => {
      const logger = createMockLogger();
      const permissions = new CrushPermissions({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "crush.json",
        fileContent: `{
          "permissions": {
            "allowed_tools": ["bash"],
            "safe_commands": ["go  build", "/usr/bin/Cargo check", "kubectl get", "ls *.txt", "nohup make", "__proto__"],
            "blocked_commands": ["/usr/bin/KUBECTL", "terraform.exe", "rm -rf", "constructor"],
            "allowed_commands": ["curl"]
          }
        }`,
      });

      const json = permissions.toRulesyncPermissions({ logger }).getJson();
      expect(json.permission).toEqual({
        bash: {
          kubectl: "deny",
          "kubectl *": "deny",
          terraform: "deny",
          "terraform *": "deny",
          "go build": "allow",
          "cargo check": "allow",
          "kubectl get": "allow",
          "*": "allow",
        },
      });
      for (const skipped of ["ls *.txt", "nohup make", "__proto__", "rm -rf", "constructor"]) {
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`"${skipped}"`));
      }
      expect(Object.hasOwn(Object.prototype, "kubectl")).toBe(false);
    });

    it("should yield no rules when the config has neither list", () => {
      const permissions = new CrushPermissions({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "crush.json",
        fileContent: "{}",
      });
      expect(permissions.toRulesyncPermissions().getJson().permission).toEqual({});
    });
  });

  describe("tools Crush v1.2.0 retired or made opt-in", () => {
    const generate = async (
      permission: Record<string, Record<string, string>>,
      existing?: Record<string, unknown>,
    ) => {
      if (existing !== undefined) {
        await writeFileContent(projectConfigPath(), JSON.stringify(existing));
      }
      const logger = createMockLogger();
      const permissions = await CrushPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: rulesyncPermissions(permission),
        logger,
      });
      return { json: permissions.getJson(), logger };
    };

    it.each([
      ["multiedit", "edit"],
      ["edit", "multiedit"],
      ["job_list", "job_output"],
    ])("should not write an allow for %s while %s asks", async (allowed, asked) => {
      const { json, logger } = await generate({
        [allowed]: { "*": "allow" },
        [asked]: { "*": "ask" },
      });
      expect(json).toEqual({});
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`"allow" rule for "${allowed}" is not added`),
      );
    });

    it("should not write a multiedit allow while edit has only narrower rules", async () => {
      const { json } = await generate({
        multiedit: { "*": "allow" },
        edit: { "*": "allow", "secrets/**": "deny" },
      });
      expect(json).toEqual({});
    });

    it("should not withhold an allow because the other name has an empty category", async () => {
      const { json } = await generate({ edit: { "*": "allow" }, multiedit: {} });
      expect(json).toEqual({ permissions: { allowed_tools: ["edit"] } });
    });

    it("should warn that a kept disabled old name overrides an allow", async () => {
      const existing = { options: { disabled_tools: ["multiedit"] } };
      const { json, logger } = await generate({ edit: { "*": "allow" } }, existing);
      expect(json).toEqual({ permissions: { allowed_tools: ["edit"] }, ...existing });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('entry "multiedit" is kept'),
      );
    });

    it("should write both names when both are allowed", async () => {
      const { json } = await generate({ multiedit: { "*": "allow" }, edit: { "*": "allow" } });
      expect(json).toEqual({ permissions: { allowed_tools: ["multiedit", "edit"] } });
    });

    it("should warn that a multiedit allow alone approves every edit", async () => {
      const { json, logger } = await generate({ multiedit: { "*": "allow" } });
      expect(json).toEqual({ permissions: { allowed_tools: ["multiedit"] } });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('approves every "edit" call there'),
      );
    });

    it("should keep the old name for a deny and warn that it removes the new tool", async () => {
      const { json, logger } = await generate({
        multiedit: { "*": "deny" },
        edit: { "*": "allow" },
      });
      expect(json).toEqual({
        permissions: { allowed_tools: ["edit"] },
        options: { disabled_tools: ["multiedit"] },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('removes the whole "edit" tool there'),
      );
    });

    it("should remove an existing entry for the other name while the rule asks", async () => {
      const existing = { permissions: { allowed_tools: ["multiedit", "multiedit:write", "ls"] } };
      const { json, logger } = await generate({ edit: { "*": "ask" } }, existing);
      expect(json).toEqual({ permissions: { allowed_tools: ["multiedit:write", "ls"] } });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('entry "multiedit" was removed'),
      );
    });

    it("should keep an existing entry for the other name while the rule allows", async () => {
      const existing = { permissions: { allowed_tools: ["multiedit"] } };
      const { json } = await generate({ edit: { "*": "allow" } }, existing);
      expect(json).toEqual({ permissions: { allowed_tools: ["multiedit", "edit"] } });
    });

    it.each([
      ["download", 'Deny "webfetch" as well', "webfetch"],
      ["crush_logs", 'Deny "crush_info" as well', "crush_info"],
    ])("should warn that a %s deny has no effect", async (retired, hint, successor) => {
      const { json, logger } = await generate({ [retired]: { "*": "deny" } });
      expect(json).toEqual({ options: { disabled_tools: [retired] } });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(hint));

      const both = await generate({ [retired]: { "*": "deny" }, [successor]: { "*": "deny" } });
      expect(both.logger.warn).not.toHaveBeenCalled();
    });

    it("should warn about an allow for an opt-in LSP tool that is not enabled", async () => {
      const permission = { lsp_rename: { "*": "allow" }, lsp_diagnostics: { "*": "allow" } };
      const { logger } = await generate(permission);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('leaves out "lsp_rename" unless options.enabled_tools'),
      );

      const enabled = await generate(permission, { options: { enabled_tools: ["lsp_rename"] } });
      expect(enabled.logger.warn).not.toHaveBeenCalled();
      expect(enabled.json).toEqual({
        permissions: { allowed_tools: ["lsp_rename", "lsp_diagnostics"] },
        options: { enabled_tools: ["lsp_rename"] },
      });
    });

    it("should import a disabled old name as a deny for both names", async () => {
      await writeFileContent(
        projectConfigPath(),
        JSON.stringify({
          permissions: { allowed_tools: ["edit", "job_list"] },
          options: { disabled_tools: ["multiedit", "job_output"] },
        }),
      );
      const logger = createMockLogger();
      const imported = (await CrushPermissions.fromFile({ outputRoot: testDir }))
        .toRulesyncPermissions({ logger })
        .getJson().permission;
      expect(imported).toEqual({
        multiedit: { "*": "deny" },
        edit: { "*": "deny" },
        job_output: { "*": "deny" },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('imported as a deny for "edit" too'),
      );
    });
  });
});
