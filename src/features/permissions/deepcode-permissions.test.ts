import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import type { PermissionAction } from "../../types/permissions.js";
import { readFileContent, writeFileContent } from "../../utils/file.js";
import {
  convertFromDeepcodePermissions,
  convertToDeepcodePermissions,
  DeepcodePermissions,
  deepcodePatternSpecificity,
} from "./deepcode-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

function rulesyncPermissionsFrom(config: Record<string, unknown>): RulesyncPermissions {
  return new RulesyncPermissions({
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
    fileContent: JSON.stringify(config),
  });
}

/** fnmatch as DeepCode uses it: `*` spans everything, `?` is one character. */
function fnmatch(pattern: string, value: string): boolean {
  const source = [...pattern]
    .map((character) =>
      character === "*"
        ? ".*"
        : character === "?"
          ? "."
          : character.replace(/[.+^${}()|[\]\\]/g, "\\$&"),
    )
    .join("");
  return new RegExp(`^${source}$`, "s").test(value);
}

/**
 * DeepCode's evaluator: the map is flattened in key order, each key's
 * patterns sorted by specificity (stable), and the last rule whose tool-name
 * wildcard and pattern both match decides.
 */
function evaluateDeepcode({
  permissions,
  tool,
  argument,
}: {
  permissions: Record<string, string | Record<string, PermissionAction>>;
  tool: string;
  argument: string;
}): PermissionAction | undefined {
  let decision: PermissionAction | undefined;
  for (const [toolKey, spec] of Object.entries(permissions)) {
    const entries: Array<[string, PermissionAction]> =
      typeof spec === "string"
        ? [["*", spec as PermissionAction]]
        : Object.entries(spec).toSorted(
            ([a], [b]) => deepcodePatternSpecificity(a) - deepcodePatternSpecificity(b),
          );
    for (const [pattern, action] of entries) {
      if (fnmatch(toolKey, tool) && fnmatch(pattern, argument)) {
        decision = action;
      }
    }
  }
  return decision;
}

describe("convertToDeepcodePermissions", () => {
  it("should map categories to DeepCode tool names and always write pattern maps", () => {
    const result = convertToDeepcodePermissions({
      permission: {
        bash: { "*": "ask", "git *": "allow", "rm -rf *": "deny" },
        webfetch: { "*": "ask" },
        read: { "src/**": "allow" },
        agent: { "*": "deny" },
      },
    });

    // A plain string would replace the user file's whole map for that tool
    // when DeepCode deep-merges the project file over it.
    expect(result).toEqual({
      bash: { "*": "ask", "git *": "allow", "rm -rf *": "deny" },
      web_fetch: { "*": "ask" },
      read: { "src/**": "allow" },
      spawn_agent: { "*": "deny" },
    });
  });

  it("should keep a narrower allow carved out of the author's catch-all", () => {
    const permissions = convertToDeepcodePermissions({
      permission: { bash: { "git *": "allow", "*": "ask" } },
    });

    expect(permissions).toEqual({ bash: { "*": "ask", "git *": "allow" } });
    expect(evaluateDeepcode({ permissions, tool: "bash", argument: "git status" })).toBe("allow");
    expect(evaluateDeepcode({ permissions, tool: "bash", argument: "ls" })).toBe("ask");
  });

  it("should withhold an allow that is more specific than an overlapping deny", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: { bash: { "git status*": "allow", "git *": "deny" } },
      logger: { warn } as never,
    });

    expect(permissions).toEqual({ bash: { "git *": "deny" } });
    expect(evaluateDeepcode({ permissions, tool: "bash", argument: "git status" })).toBe("deny");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("were withheld"));
  });

  it("should raise an ask that is more specific than an overlapping deny", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: { bash: { "* status": "ask", "git *": "deny", "*": "allow" } },
      logger: { warn } as never,
    });

    expect(permissions).toEqual({ bash: { "*": "allow", "git *": "deny", "* status": "deny" } });
    expect(evaluateDeepcode({ permissions, tool: "bash", argument: "git status" })).toBe("deny");
    // Inputs only the ask covered stay restricted rather than falling to the allow.
    expect(evaluateDeepcode({ permissions, tool: "bash", argument: "svn status" })).toBe("deny");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("were written as deny"));
  });

  it("should order equally specific rules so the stricter one is the last match", () => {
    const permissions = convertToDeepcodePermissions({
      permission: { bash: { "*b": "deny", "a*": "allow" } },
    });

    expect(Object.keys(permissions.bash as object)).toEqual(["a*", "*b"]);
    expect(evaluateDeepcode({ permissions, tool: "bash", argument: "ab" })).toBe("deny");
  });

  it("should write the all-tools key first and restate its restrictions in later keys", () => {
    const permissions = convertToDeepcodePermissions({
      permission: {
        read: { "*": "allow", "src/**": "allow" },
        "*": { ".env": "deny", "*": "ask" },
        bash: { "git *": "allow" },
      },
    });

    expect(Object.keys(permissions)).toEqual(["*", "read", "bash"]);
    // A same-pattern `*` rule wins (deny > ask > allow), so `read`'s own
    // catch-all becomes the stricter ask; its narrower allow is still carved out.
    expect(permissions.read).toEqual({ "*": "ask", ".env": "deny", "src/**": "allow" });
    expect(evaluateDeepcode({ permissions, tool: "read", argument: ".env" })).toBe("deny");
    expect(evaluateDeepcode({ permissions, tool: "read", argument: "src/a.ts" })).toBe("allow");
    // The `*` catch-all is the default a tool's own rules override.
    expect(evaluateDeepcode({ permissions, tool: "bash", argument: "git log" })).toBe("allow");
    expect(evaluateDeepcode({ permissions, tool: "edit", argument: "src/a.ts" })).toBe("ask");
  });

  it("should restate an all-tools catch-all over a looser catch-all of the same tool", () => {
    const permissions = convertToDeepcodePermissions({
      permission: { "*": { "*": "deny" }, bash: { "*": "allow" } },
    });

    expect(evaluateDeepcode({ permissions, tool: "bash", argument: "ls" })).toBe("deny");
  });

  it("should map websearch and notebookedit to DeepCode tools and pass other names through", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: {
        websearch: { "*": "allow" },
        notebookedit: { "*": "deny" },
        apply_patch: { "*": "ask" },
      },
      logger: { warn } as never,
    });

    expect(permissions).toEqual({
      web_search: { "*": "allow" },
      notebook_edit: { "*": "deny" },
      apply_patch: { "*": "ask" },
    });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("convertToDeepcodePermissions (wildcard tool keys and apply_patch)", () => {
  it("should write wildcard tool keys before the tools they cover and restate their restrictions", () => {
    const permissions = convertToDeepcodePermissions({
      permission: {
        mcp__github__delete_repo: { "*": "deny" },
        "mcp__github__*": { "*": "allow" },
        write: { "*": "deny" },
        "w*": { "*": "allow", "secrets/**": "deny" },
      },
    });

    expect(Object.keys(permissions)).toEqual([
      "w*",
      "mcp__github__*",
      "mcp__github__delete_repo",
      "write",
      "notebook_edit",
      "apply_patch",
    ]);
    expect(evaluateDeepcode({ permissions, tool: "mcp__github__delete_repo", argument: "x" })).toBe(
      "deny",
    );
    expect(evaluateDeepcode({ permissions, tool: "mcp__github__search", argument: "x" })).toBe(
      "allow",
    );
    expect(evaluateDeepcode({ permissions, tool: "write", argument: "src/a.ts" })).toBe("deny");
  });

  it("should carry a write/edit catch-all restriction over to apply_patch", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: {
        write: { "*": "ask" },
        edit: { "*": "deny", "src/**": "allow", ".env": "deny" },
      },
      logger: { warn } as never,
    });

    expect(permissions.apply_patch).toEqual({ "*": "deny" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("apply_patch"));
  });

  it("should carry every write/edit restriction over to notebook_edit, which is matched by path", () => {
    const permissions = convertToDeepcodePermissions({
      permission: {
        write: { "*": "ask" },
        edit: { "*": "allow", "secrets/**": "deny" },
        notebookedit: { "notebooks/**": "allow", "*": "allow" },
      },
    });

    expect(permissions.notebook_edit).toEqual({
      "*": "ask",
      "notebooks/**": "allow",
      "secrets/**": "deny",
    });
    expect(
      evaluateDeepcode({ permissions, tool: "notebook_edit", argument: "secrets/a.ipynb" }),
    ).toBe("deny");
    expect(
      evaluateDeepcode({ permissions, tool: "notebook_edit", argument: "notebooks/a.ipynb" }),
    ).toBe("allow");
    expect(evaluateDeepcode({ permissions, tool: "notebook_edit", argument: "a.ipynb" })).toBe(
      "ask",
    );
  });

  it("should scope the apply_patch warning to DeepCode 2.4.0's whole-call matching", () => {
    const warn = vi.fn();
    convertToDeepcodePermissions({
      permission: { edit: { "secrets/**": "deny" } },
      logger: { warn } as never,
    });

    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /DeepCode 2\.4\.0 matches apply_patch rules against the whole call[\s\S]*"secrets\/\*\*"/,
      ),
    );
  });

  it("should keep a carried restriction over an explicit notebookedit allow, with a warning", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: {
        edit: { "*": "deny" },
        notebookedit: { "*": "allow", "notebooks/**": "allow" },
        apply_patch: { "*": "ask" },
      },
      logger: { warn } as never,
    });

    // Never looser than the write/edit restriction: the explicit catch-all
    // allow loses, while the narrower allow still carves its exception out.
    expect(permissions.notebook_edit).toEqual({ "*": "deny", "notebooks/**": "allow" });
    expect(permissions.apply_patch).toEqual({ "*": "deny" });
    expect(evaluateDeepcode({ permissions, tool: "notebook_edit", argument: "a.ipynb" })).toBe(
      "deny",
    );
    expect(
      evaluateDeepcode({ permissions, tool: "notebook_edit", argument: "notebooks/a.ipynb" }),
    ).toBe("allow");
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/"notebook_edit" "\*" \(allow\), "apply_patch" "\*" \(ask\)/),
    );
  });

  it("should not carry allow exclusions to notebook_edit, and warn about them", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: { edit: { "*": "ask", "src/**": "allow" } },
      logger: { warn } as never,
    });

    expect(permissions.edit).toEqual({ "*": "ask", "src/**": "allow" });
    expect(permissions.notebook_edit).toEqual({ "*": "ask" });
    // The exception is not carried: notebook edits under src/ still ask.
    expect(evaluateDeepcode({ permissions, tool: "notebook_edit", argument: "src/a.ipynb" })).toBe(
      "ask",
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/not the allow rule\(s\) "edit" "src\/\*\*"/),
    );
  });

  it("should not warn about an allow exclusion the notebookedit category states", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: {
        edit: { "*": "ask", "src/**": "allow" },
        notebookedit: { "src/**": "allow" },
      },
      logger: { warn } as never,
    });

    expect(permissions.notebook_edit).toEqual({ "*": "ask", "src/**": "allow" });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("not the allow rule(s)"));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("were written with"));
  });

  it("should not suggest a notebookedit allow for an exclusion another carried rule restricts", () => {
    for (const notebookedit of [{ "src/**": "allow" as const }, undefined]) {
      const warn = vi.fn();
      const permissions = convertToDeepcodePermissions({
        permission: {
          write: { "*": "ask", "src/**": "allow" },
          edit: { "src/**": "deny" },
          ...(notebookedit === undefined ? {} : { notebookedit }),
        },
        logger: { warn } as never,
      });

      // edit's deny is carried on the same pattern, so a notebookedit allow
      // could not exempt it: no advice to add one.
      expect(permissions.notebook_edit).toEqual({ "*": "ask", "src/**": "deny" });
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("not the allow rule(s)"));
      if (notebookedit === undefined) {
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("were written with"));
      } else {
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(/the looser rule\(s\) "notebook_edit" "src\/\*\*" \(allow\)/),
        );
      }
    }
  });

  it("should list a pattern restricted by both write and edit once in the apply_patch warning", () => {
    const warn = vi.fn();
    convertToDeepcodePermissions({
      permission: { write: { "secrets/**": "deny" }, edit: { "secrets/**": "ask" } },
      logger: { warn } as never,
    });

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'the write/edit rule(s) for "secrets/**" do not restrict patches; add a',
      ),
    );
  });

  it("should not add notebook_edit when write/edit only allow", () => {
    const permissions = convertToDeepcodePermissions({
      permission: { write: { "*": "allow" }, edit: { "src/**": "allow" } },
    });

    expect(permissions).not.toHaveProperty("notebook_edit");
    expect(permissions).not.toHaveProperty("apply_patch");
  });
});

describe("convertFromDeepcodePermissions", () => {
  it("should read plain strings as catch-alls and order patterns as DeepCode evaluates them", () => {
    const { shared, toolScoped } = convertFromDeepcodePermissions({
      permissions: {
        bash: { "git push*": "deny", "git *": "allow", "*": "ask" },
        web_fetch: "ASK",
        web_search: "allow",
        notebook_edit: { "*": "ask" },
        apply_patch: "deny",
        "mcp__*": { "*": "ask" },
      },
    });

    expect(shared).toEqual({
      bash: { "*": "ask", "git *": "allow", "git push*": "deny" },
      webfetch: { "*": "ask" },
      websearch: { "*": "allow" },
      notebookedit: { "*": "ask" },
    });
    expect(Object.keys(shared.bash ?? {})).toEqual(["*", "git *", "git push*"]);
    expect(toolScoped).toEqual({ apply_patch: { "*": "deny" }, "mcp__*": { "*": "ask" } });
  });

  it("should fold a later key's restrictions into the earlier keys it covers", () => {
    const { shared } = convertFromDeepcodePermissions({
      permissions: { bash: { "npm test": "allow", "git push*": "deny" }, "*": "deny" },
    });

    // In DeepCode the later `*` key wins, so `npm test` is denied too.
    expect(shared.bash).toEqual({ "*": "deny", "git push*": "deny" });
    const regenerated = convertToDeepcodePermissions({ permission: shared });
    expect(evaluateDeepcode({ permissions: regenerated, tool: "bash", argument: "npm test" })).toBe(
      "deny",
    );
  });

  it("should not fold a later, more specific wildcard into an earlier, broader one", () => {
    const { shared, toolScoped } = convertFromDeepcodePermissions({
      permissions: { "w*": "allow", "web*": "deny" },
    });

    // `web*` never matches `write`, so the `w*` allow stays as it is.
    expect(toolScoped).toEqual({ "w*": { "*": "allow" }, "web*": { "*": "deny" } });
    const regenerated = convertToDeepcodePermissions({
      permission: { ...shared, ...toolScoped },
    });
    expect(evaluateDeepcode({ permissions: regenerated, tool: "write", argument: "a" })).toBe(
      "allow",
    );
    expect(evaluateDeepcode({ permissions: regenerated, tool: "web_fetch", argument: "a" })).toBe(
      "deny",
    );
  });

  it("should still fold a later wildcard into the shared all-tools key", () => {
    for (const [permissions, tool] of [
      [{ "*": "allow", "ba*": "deny" }, "bash"],
      [{ "*": "ask", "web*": "deny" }, "web_fetch"],
      [{ "*": { "*": "allow" }, "mcp__*": { "*": "deny" } }, "mcp__github__search"],
    ] as const) {
      const { shared, toolScoped } = convertFromDeepcodePermissions({ permissions });

      // The shared `*` is what every other target reads, so it must not be
      // looser than DeepCode for the tools the later key covers.
      expect(shared["*"]).toEqual({ "*": "deny" });
      const regenerated = convertToDeepcodePermissions({
        permission: { ...shared, ...toolScoped },
      });
      expect(evaluateDeepcode({ permissions: regenerated, tool, argument: "a" })).toBe("deny");
    }
  });

  it("should warn when a later wildcard's restriction is folded into the shared all-tools key", () => {
    const warn = vi.fn();
    const { shared } = convertFromDeepcodePermissions({
      permissions: { "*": "allow", "ba*": "deny" },
      logger: { warn } as never,
    });

    expect(shared["*"]).toEqual({ "*": "deny" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('"ba*" into "*"');
    expect(warn.mock.calls[0]?.[0]).toContain("apply to every tool");
  });

  it("should not warn when folding leaves the shared all-tools key unchanged or targets a concrete tool", () => {
    for (const permissions of [
      { "*": "deny", "ba*": "deny" },
      { bash: "allow", "ba*": "deny" },
      { "w*": "allow", "*b": "deny" },
    ]) {
      const warn = vi.fn();
      convertFromDeepcodePermissions({ permissions, logger: { warn } as never });

      expect(warn).not.toHaveBeenCalled();
    }
  });

  it("should still fold a later wildcard of equal specificity", () => {
    const { toolScoped } = convertFromDeepcodePermissions({
      permissions: { "w*": "allow", "*b": "deny" },
    });

    expect(toolScoped["w*"]).toEqual({ "*": "deny" });
  });

  it("should still fold a later, broader wildcard into an earlier, more specific one", () => {
    const { toolScoped } = convertFromDeepcodePermissions({
      permissions: { "web*": "allow", "w*": "deny" },
    });

    expect(toolScoped["web*"]).toEqual({ "*": "deny" });
  });

  it("should not let a later wildcard allow defeat an earlier specific deny after regeneration", () => {
    const { shared, toolScoped } = convertFromDeepcodePermissions({
      permissions: {
        mcp__github__delete_repo: "deny",
        "mcp__github__*": "allow",
        "w*": "allow",
        write: "deny",
      },
    });
    const regenerated = convertToDeepcodePermissions({
      permission: { ...shared, ...toolScoped },
    });

    expect(
      evaluateDeepcode({
        permissions: regenerated,
        tool: "mcp__github__delete_repo",
        argument: "x",
      }),
    ).toBe("deny");
    expect(evaluateDeepcode({ permissions: regenerated, tool: "write", argument: "a" })).toBe(
      "deny",
    );
  });

  it("should raise an earlier ask that a later deny covers", () => {
    const { shared } = convertFromDeepcodePermissions({
      permissions: { bash: { "git *": "ask", ls: "allow" }, "*": { "git push*": "deny" } },
    });

    expect(shared.bash).toEqual({ ls: "allow", "git *": "deny", "git push*": "deny" });
  });

  it("should keep notebook_edit rules generate carries in the shared category, with a warning", () => {
    const warn = vi.fn();
    const generated = convertToDeepcodePermissions({
      permission: { edit: { "*": "deny", "secrets/**": "deny" }, notebookedit: { "nb/**": "ask" } },
    });
    expect(generated.notebook_edit).toEqual({ "*": "deny", "nb/**": "ask", "secrets/**": "deny" });

    const { shared } = convertFromDeepcodePermissions({
      permissions: generated,
      logger: { warn } as never,
    });

    // Import cannot tell a carried rule from one written for notebooks on
    // purpose, so it keeps every restriction for the other targets.
    expect(shared.notebookedit).toEqual({ "*": "deny", "nb/**": "ask", "secrets/**": "deny" });
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /notebook_edit rule\(s\) for "\*", "secrets\/\*\*" match the write\/edit ask\/deny rules/,
      ),
    );
    expect(convertToDeepcodePermissions({ permission: shared })).toEqual(generated);
  });

  it("should recognize on import exactly the rules generate carries when write and edit disagree (issue #4289)", () => {
    const warn = vi.fn();
    const permission = {
      write: { "*": "ask", "secrets/**": "ask", "docs/**": "allow", "tmp/**": "deny" },
      edit: { "*": "deny", "secrets/**": "deny", "docs/**": "allow" },
    } as const;
    const generated = convertToDeepcodePermissions({ permission });
    // The stricter of the two actions is carried, and an allow never is.
    expect(generated.notebook_edit).toEqual({
      "*": "deny",
      "secrets/**": "deny",
      "tmp/**": "deny",
    });
    expect(generated.apply_patch).toEqual({ "*": "deny" });

    const { shared } = convertFromDeepcodePermissions({
      permissions: generated,
      logger: { warn } as never,
    });

    // Import names every carried pattern and nothing else, whichever of
    // write / edit the carried action came from.
    expect(shared.notebookedit).toEqual(generated.notebook_edit);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /notebook_edit rule\(s\) for "\*", "tmp\/\*\*", "secrets\/\*\*" match the write\/edit ask\/deny rules/,
      ),
    );
    expect(convertToDeepcodePermissions({ permission: shared })).toEqual(generated);
  });

  it("should not warn about notebook_edit rules that differ from the write/edit restrictions", () => {
    const warn = vi.fn();
    const { shared } = convertFromDeepcodePermissions({
      permissions: { edit: { "*": "ask" }, notebook_edit: { "*": "deny" } },
      logger: { warn } as never,
    });

    expect(shared.notebookedit).toEqual({ "*": "deny" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("should skip unknown actions with a warning", () => {
    const warn = vi.fn();
    const { shared } = convertFromDeepcodePermissions({
      permissions: { bash: { "git *": "always", ls: "allow" }, read: 3 },
      logger: { warn } as never,
    });

    expect(shared).toEqual({ bash: { ls: "allow" } });
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("DeepcodePermissions", () => {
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

  it("should write deepcode_config.json at the project root and under .deepcode globally", () => {
    expect(DeepcodePermissions.getSettablePaths()).toEqual({
      relativeDirPath: ".",
      relativeFilePath: "deepcode_config.json",
    });
    expect(DeepcodePermissions.getSettablePaths({ global: true })).toEqual({
      relativeDirPath: ".deepcode",
      relativeFilePath: "deepcode_config.json",
    });
  });

  it("should replace only security.permissions and keep every other key", async () => {
    await writeFileContent(
      join(testDir, "deepcode_config.json"),
      JSON.stringify({
        security: { accessPreset: "read_only", permissions: { bash: "allow" } },
        mcpServers: { local: { type: "stdio", command: "srv" } },
        goal: { completionVerifier: "rule" },
      }),
    );

    const permissions = await DeepcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({
        permission: { bash: { "git push*": "deny" } },
      }),
    });

    expect(JSON.parse(permissions.getFileContent())).toEqual({
      security: { accessPreset: "read_only", permissions: { bash: { "git push*": "deny" } } },
      mcpServers: { local: { type: "stdio", command: "srv" } },
      goal: { completionVerifier: "rule" },
    });
  });

  it("should drop security.permissions when no rule is written", async () => {
    await writeFileContent(
      join(testDir, "deepcode_config.json"),
      JSON.stringify({ security: { accessPreset: "ask", permissions: { bash: "allow" } } }),
    );

    const permissions = await DeepcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: {} }),
    });

    expect(JSON.parse(permissions.getFileContent())).toEqual({
      security: { accessPreset: "ask" },
    });
  });

  it("should round-trip hand-written rules through import without duplicating them", async () => {
    const native = {
      security: {
        accessPreset: "ask",
        permissions: {
          bash: { "*": "ask", "npm test*": "allow", "git push*": "deny" },
          web_fetch: { "*": "ask" },
          apply_patch: { "*": "ask" },
        },
      },
    };
    await writeFileContent(join(testDir, "deepcode_config.json"), JSON.stringify(native));

    const imported = (
      await DeepcodePermissions.fromFile({ outputRoot: testDir })
    ).toRulesyncPermissions();
    expect(imported.getJson()).toMatchObject({
      permission: {
        bash: { "*": "ask", "npm test*": "allow", "git push*": "deny" },
        webfetch: { "*": "ask" },
      },
      deepcode: { permission: { apply_patch: { "*": "ask" } } },
    });

    const regenerated = await DeepcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: imported.forTarget({ toolTarget: "deepcode" }),
    });
    await writeFileContent(join(testDir, "deepcode_config.json"), regenerated.getFileContent());

    expect(JSON.parse(await readFileContent(join(testDir, "deepcode_config.json")))).toEqual(
      native,
    );
  });
});
