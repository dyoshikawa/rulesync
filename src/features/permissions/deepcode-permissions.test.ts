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
      code: { "*": "ask" },
    });
  });

  it("should keep a narrower allow carved out of the author's catch-all", () => {
    const permissions = convertToDeepcodePermissions({
      permission: { bash: { "git *": "allow", "*": "ask" } },
    });

    expect(permissions).toEqual({ bash: { "*": "ask", "git *": "allow" }, code: { "*": "ask" } });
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

  it("should carry every write/edit restriction over to apply_patch, which DeepCode 2.5.0 matches by the files a patch names", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: {
        write: { "*": "ask" },
        edit: { "*": "deny", "src/**": "allow", ".env": "deny" },
      },
      logger: { warn } as never,
    });

    expect(permissions.apply_patch).toEqual({ "*": "deny", ".env": "deny" });
    // The allow exception is not carried, which is warned about.
    expect(evaluateDeepcode({ permissions, tool: "apply_patch", argument: "src/a.ts" })).toBe(
      "deny",
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /not the allow rule\(s\) "edit" "src\/\*\*" \(for notebook_edit, apply_patch\)/,
      ),
    );
  });

  it("should carry a path-specific write/edit restriction to apply_patch without the 2.4.0 warning", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: { edit: { "secrets/**": "deny" }, apply_patch: { "*": "allow" } },
      logger: { warn } as never,
    });

    expect(permissions.apply_patch).toEqual({ "*": "allow", "secrets/**": "deny" });
    expect(
      evaluateDeepcode({ permissions, tool: "apply_patch", argument: "secrets/token.txt" }),
    ).toBe("deny");
    expect(evaluateDeepcode({ permissions, tool: "apply_patch", argument: "src/a.ts" })).toBe(
      "allow",
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it("should never let an apply_patch rule of its own loosen a carried restriction", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: {
        write: { "secrets/**": "deny", "docs/**": "ask" },
        apply_patch: { "secrets/**": "allow", "secrets/public/**": "allow", "docs/**": "allow" },
      },
      logger: { warn } as never,
    });

    // The same-pattern allows take the carried action, and the more specific
    // allow that would beat the carried deny is withheld.
    expect(permissions.apply_patch).toEqual({ "docs/**": "ask", "secrets/**": "deny" });
    for (const argument of ["secrets/a", "secrets/public/a"]) {
      expect(evaluateDeepcode({ permissions, tool: "apply_patch", argument })).toBe("deny");
    }
    expect(evaluateDeepcode({ permissions, tool: "apply_patch", argument: "docs/a.md" })).toBe(
      "ask",
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /"apply_patch" "secrets\/\*\*" \(allow\), "apply_patch" "docs\/\*\*" \(allow\)/,
      ),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('allow rule(s) for "apply_patch" "secrets/public/**" were withheld'),
    );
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
    // apply_patch states no exception of its own, so only it is named.
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'not the allow rule(s) "edit" "src/**" (for apply_patch) carved out of it',
      ),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'add an allow rule with the same pattern for each tool named: "deepcode.permission.apply_patch" for apply_patch.',
      ),
    );
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('"notebookedit" for'));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("were written with"));
  });

  it("should not warn about an allow exclusion every carried file tool states", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: {
        edit: { "*": "ask", "src/**": "allow" },
        notebookedit: { "src/**": "allow" },
        apply_patch: { "src/**": "allow" },
      },
      logger: { warn } as never,
    });

    expect(permissions.apply_patch).toEqual({ "*": "ask", "src/**": "allow" });
    expect(warn).not.toHaveBeenCalled();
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

  it("should raise a narrower rule of one file tool to the other's stricter catch-all", () => {
    const permissions = convertToDeepcodePermissions({
      permission: { write: { "*": "deny" }, edit: { "src/*": "ask" } },
    });

    // DeepCode would apply the more specific src/* ask to every patch under
    // src/, although write denies them.
    expect(permissions.apply_patch).toEqual({ "*": "deny", "src/*": "deny" });
    expect(permissions.notebook_edit).toEqual({ "*": "deny", "src/*": "deny" });
    expect(evaluateDeepcode({ permissions, tool: "apply_patch", argument: "src/a.ts" })).toBe(
      "deny",
    );
  });

  it("should keep a carve-out of a file tool's own catch-all", () => {
    for (const edit of [undefined, { "src/*": "ask" as const }]) {
      const permissions = convertToDeepcodePermissions({
        permission: {
          write: { "*": "deny", "src/*": "ask" },
          ...(edit === undefined ? {} : { edit }),
        },
      });

      expect(permissions.apply_patch).toEqual({ "*": "deny", "src/*": "ask" });
      expect(evaluateDeepcode({ permissions, tool: "apply_patch", argument: "src/a.ts" })).toBe(
        "ask",
      );
    }
  });

  it("should carry the stricter action of a pattern both write and edit restrict", () => {
    const permissions = convertToDeepcodePermissions({
      permission: { write: { "secrets/**": "deny" }, edit: { "secrets/**": "ask" } },
    });

    expect(permissions.apply_patch).toEqual({ "secrets/**": "deny" });
    expect(permissions.notebook_edit).toEqual({ "secrets/**": "deny" });
  });

  it("should not add notebook_edit when write/edit only allow", () => {
    const permissions = convertToDeepcodePermissions({
      permission: { write: { "*": "allow" }, edit: { "src/**": "allow" } },
    });

    expect(permissions).not.toHaveProperty("notebook_edit");
    expect(permissions).not.toHaveProperty("apply_patch");
  });
});

describe("convertToDeepcodePermissions (bash restrictions and code mode)", () => {
  it("should carry a bash catch-all deny over to code", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: { bash: { "*": "deny" }, agent: { "*": "deny" } },
      logger: { warn } as never,
    });

    expect(permissions.code).toEqual({ "*": "deny" });
    expect(
      evaluateDeepcode({ permissions, tool: "code", argument: "code=import subprocess" }),
    ).toBe("deny");
    expect(warn).not.toHaveBeenCalled();
  });

  it("should carry a bash catch-all ask but not the allow exceptions carved out of it", () => {
    const permissions = convertToDeepcodePermissions({
      permission: { bash: { "*": "ask", "git *": "allow" } },
    });

    expect(permissions.code).toEqual({ "*": "ask" });
    expect(evaluateDeepcode({ permissions, tool: "code", argument: "code=git status" })).toBe(
      "ask",
    );
  });

  it("should make a looser code rule of its own stricter, with a warning", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: { bash: { "*": "deny" }, code: { "*": "allow" } },
      logger: { warn } as never,
    });

    expect(permissions.code).toEqual({ "*": "deny" });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('the looser rule(s) "code" "*" (allow) were written with the bash'),
    );
  });

  it("should warn about command-specific bash restrictions it cannot carry to code", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: { bash: { "*": "ask", "git push*": "deny", "npm test*": "allow" } },
      logger: { warn } as never,
    });

    expect(permissions.code).toEqual({ "*": "ask" });
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /the bash rule\(s\) for "git push\*" do not restrict commands a code program starts itself; add a "deepcode\.permission\.code" ask or deny rule/,
      ),
    );
  });

  it("should not add code for command-specific bash rules only, but warn", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: { bash: { "git push*": "deny" } },
      logger: { warn } as never,
    });

    expect(permissions).not.toHaveProperty("code");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('bash rule(s) for "git push*"'));
  });

  it("should not warn about bash restrictions a code rule of its own already covers", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: { bash: { "git push*": "deny" }, code: { "*": "deny" }, agent: { "*": "deny" } },
      logger: { warn } as never,
    });

    expect(permissions.code).toEqual({ "*": "deny" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("should not carry anything to code when bash only allows", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: { bash: { "*": "allow" } },
      logger: { warn } as never,
    });

    expect(permissions).not.toHaveProperty("code");
    expect(warn).not.toHaveBeenCalled();
  });

  it("should not carry bash restrictions to spawn_agent, but warn when it is looser", () => {
    for (const agent of [undefined, { "*": "ask" as const }, { "*": "allow" as const }]) {
      const warn = vi.fn();
      const permissions = convertToDeepcodePermissions({
        permission: { bash: { "*": "deny" }, ...(agent === undefined ? {} : { agent }) },
        logger: { warn } as never,
      });

      expect(permissions.spawn_agent).toEqual(agent);
      // The suggested rule is DeepCode-only: the canonical agent category
      // would disable subagents for every target.
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /bash catch-all deny is not carried over to spawn_agent, since it also starts DeepCode's own sub-agents; add a "deepcode\.permission\.spawn_agent" deny rule/,
        ),
      );
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('"agent"'));
    }
  });

  it("should not warn about spawn_agent when it, a wildcard or the all-tools key is at least as strict, or bash has no catch-all restriction", () => {
    const permissions: Array<Record<string, Record<string, PermissionAction>>> = [
      { bash: { "*": "ask" }, agent: { "*": "ask" } },
      { bash: { "rm -rf *": "deny" } },
      { bash: { "*": "allow", "rm -rf *": "deny" } },
      { "*": { "*": "deny" }, bash: { "*": "deny" } },
      { "spawn_*": { "*": "deny" }, bash: { "*": "deny" } },
    ];
    for (const permission of permissions) {
      const warn = vi.fn();
      convertToDeepcodePermissions({ permission, logger: { warn } as never });

      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("spawn_agent"));
    }
  });

  it("should treat a bash pattern made only of * as a catch-all", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: { bash: { "**": "deny" }, agent: { "*": "deny" } },
      logger: { warn } as never,
    });

    expect(permissions.code).toEqual({ "*": "deny" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("should not warn about command-specific bash rules a covering wildcard or the all-tools key already restricts in code", () => {
    const permissions: Array<Record<string, Record<string, PermissionAction>>> = [
      { "*": { "*": "deny" }, bash: { "git push*": "deny" } },
      { "co*": { "*": "deny" }, bash: { "git push*": "deny" } },
    ];
    for (const permission of permissions) {
      const warn = vi.fn();
      convertToDeepcodePermissions({ permission, logger: { warn } as never });

      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("do not restrict commands"));
    }
  });

  it("should suggest the strictest bash action not carried to code", () => {
    const warn = vi.fn();
    convertToDeepcodePermissions({
      permission: { bash: { "git push*": "ask", "rm -rf *": "deny" } },
      logger: { warn } as never,
    });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('(for example {"*": "deny"})'));
  });

  it("should warn about a narrower code rule that still overrides the carried catch-all", () => {
    const warn = vi.fn();
    const permissions = convertToDeepcodePermissions({
      permission: { bash: { "*": "deny" }, code: { "code=*": "allow" } },
      logger: { warn } as never,
    });

    // DeepCode matches the more specific code=* for every program.
    expect(permissions.code).toEqual({ "*": "deny", "code=*": "allow" });
    expect(evaluateDeepcode({ permissions, tool: "code", argument: "code=import os" })).toBe(
      "allow",
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'the code rule(s) "code" "code=*" (allow) still override the bash catch-all deny',
      ),
    );
  });
});

describe("DeepCode permissions never widen a canonical restriction", () => {
  type Probe = { tool: string; argument: string };

  const PROBES: Probe[] = ["bash", "code", "write", "edit", "apply_patch", "notebook_edit"].flatMap(
    (tool) =>
      ["git push origin", "rm -rf /", "secrets/a.txt", "src/a.ts", "code=import os", "x"].map(
        (argument) => ({ tool, argument }),
      ),
  );

  const RANK: Record<PermissionAction, number> = { allow: 0, ask: 1, deny: 2 };
  // No matching rule falls to DeepCode's default, which Full access allows.
  const rank = (action: PermissionAction | undefined): number =>
    action === undefined ? -1 : RANK[action];

  const cases: Array<{
    name: string;
    permission: Record<string, Record<string, PermissionAction>>;
    atLeast: Array<Probe & { action: PermissionAction }>;
  }> = [
    {
      name: "a bash catch-all deny reaches code over code's own allow",
      permission: { bash: { "*": "deny" }, code: { "*": "allow" } },
      atLeast: [
        { tool: "bash", argument: "x", action: "deny" },
        { tool: "code", argument: "code=import os", action: "deny" },
      ],
    },
    {
      name: "a bash catch-all ask reaches code, and its allow exception does not",
      permission: { bash: { "*": "ask", "git *": "allow", "rm -rf *": "deny" } },
      atLeast: [
        { tool: "bash", argument: "rm -rf /", action: "deny" },
        { tool: "code", argument: "code=import os", action: "ask" },
        { tool: "code", argument: "git push origin", action: "ask" },
      ],
    },
    {
      name: "path-specific write/edit restrictions reach apply_patch over its own allows",
      permission: {
        write: { "*": "ask", "src/**": "allow" },
        edit: { "secrets/**": "deny" },
        apply_patch: { "*": "allow", "secrets/**": "allow" },
        notebookedit: { "*": "allow" },
      },
      atLeast: [
        { tool: "apply_patch", argument: "secrets/a.txt", action: "deny" },
        { tool: "apply_patch", argument: "x", action: "ask" },
        { tool: "apply_patch", argument: "src/a.ts", action: "ask" },
        { tool: "notebook_edit", argument: "secrets/a.txt", action: "deny" },
        { tool: "notebook_edit", argument: "x", action: "ask" },
      ],
    },
    {
      name: "a narrower edit ask does not carve patches out of the write catch-all deny",
      permission: { write: { "*": "deny" }, edit: { "src/*": "ask" } },
      atLeast: [
        { tool: "apply_patch", argument: "src/a.ts", action: "deny" },
        { tool: "notebook_edit", argument: "src/a.ts", action: "deny" },
        { tool: "apply_patch", argument: "x", action: "deny" },
      ],
    },
    {
      name: "a narrower edit ask under an edit allow does not carve patches out of the write deny",
      permission: { write: { "*": "deny" }, edit: { "*": "allow", "src/*": "ask" } },
      atLeast: [
        { tool: "apply_patch", argument: "src/a.ts", action: "deny" },
        { tool: "notebook_edit", argument: "src/a.ts", action: "deny" },
      ],
    },
    {
      name: "an all-tools allow does not let a narrower edit ask carve patches out of the write deny",
      permission: { "*": { "*": "allow" }, write: { "*": "deny" }, edit: { "src/*": "ask" } },
      atLeast: [
        { tool: "apply_patch", argument: "src/a.ts", action: "deny" },
        { tool: "notebook_edit", argument: "src/a.ts", action: "deny" },
      ],
    },
    {
      name: "a path deny of one file tool is kept over the other's catch-all ask",
      permission: { edit: { "*": "ask" }, write: { "*": "allow", "secret/*": "deny" } },
      atLeast: [
        { tool: "apply_patch", argument: "secret/a", action: "deny" },
        { tool: "apply_patch", argument: "x", action: "ask" },
      ],
    },
    {
      name: "a carried narrower write ask does not carve patches out of apply_patch's own deny",
      permission: { apply_patch: { "*": "deny" }, write: { "src/**": "ask" } },
      atLeast: [
        { tool: "apply_patch", argument: "src/a.ts", action: "deny" },
        { tool: "apply_patch", argument: "x", action: "deny" },
      ],
    },
    {
      name: "a carried narrower edit ask does not carve notebooks out of notebookedit's own deny",
      permission: { notebookedit: { "*": "deny" }, edit: { "src/**": "ask" } },
      atLeast: [{ tool: "notebook_edit", argument: "src/a.ipynb", action: "deny" }],
    },
    {
      name: "a carried write ask under a write allow does not carve patches out of apply_patch's deny",
      permission: { apply_patch: { "*": "deny" }, write: { "*": "allow", "secrets/**": "ask" } },
      atLeast: [
        { tool: "apply_patch", argument: "secrets/a", action: "deny" },
        { tool: "apply_patch", argument: "src/a", action: "deny" },
      ],
    },
    {
      name: "a carried narrower edit ask does not carve patches out of an all-tools deny",
      permission: { "*": { "*": "deny" }, edit: { "secrets/**": "ask" } },
      atLeast: [
        { tool: "apply_patch", argument: "secrets/a", action: "deny" },
        { tool: "notebook_edit", argument: "secrets/a", action: "deny" },
      ],
    },
    {
      name: "a carried narrower write ask does not carve patches out of a covering wildcard's deny",
      permission: { "a*": { "*": "deny" }, write: { "src/**": "ask" } },
      atLeast: [{ tool: "apply_patch", argument: "src/a.ts", action: "deny" }],
    },
    {
      name: "a bash pattern made only of * reaches code",
      permission: { bash: { "**": "deny" } },
      atLeast: [{ tool: "code", argument: "code=import os", action: "deny" }],
    },
    {
      name: "an all-tools deny is kept over looser bash and code rules",
      permission: { "*": { "*": "deny" }, bash: { "*": "allow" }, code: { "*": "allow" } },
      atLeast: [
        { tool: "bash", argument: "x", action: "deny" },
        { tool: "code", argument: "code=import os", action: "deny" },
      ],
    },
  ];

  for (const { name, permission, atLeast } of cases) {
    it(`generate: ${name}`, () => {
      const permissions = convertToDeepcodePermissions({ permission });

      for (const { tool, argument, action } of atLeast) {
        expect(
          rank(evaluateDeepcode({ permissions, tool, argument })),
          `${tool} ${argument}`,
        ).toBeGreaterThanOrEqual(RANK[action]);
      }
    });

    it(`carry only tightens: ${name}`, () => {
      // Without write / edit / bash nothing is carried, and the carried tools
      // are left with their own rules and the wildcards covering them.
      const withoutCarry = Object.fromEntries(
        Object.entries(permission).filter(
          ([category]) => !["write", "edit", "bash"].includes(category),
        ),
      );
      const permissions = convertToDeepcodePermissions({ permission });
      const baseline = convertToDeepcodePermissions({ permission: withoutCarry });

      for (const { tool, argument } of PROBES) {
        if (!["apply_patch", "notebook_edit", "code"].includes(tool)) continue;
        expect(
          rank(evaluateDeepcode({ permissions, tool, argument })),
          `${tool} ${argument}`,
        ).toBeGreaterThanOrEqual(rank(evaluateDeepcode({ permissions: baseline, tool, argument })));
      }
    });

    it(`import and regenerate: ${name}`, () => {
      const generated = convertToDeepcodePermissions({ permission });
      const { shared, toolScoped } = convertFromDeepcodePermissions({ permissions: generated });

      // The imported canonical categories restrict at least what generate
      // was given (a carried rule may tighten them, never loosen them).
      for (const [category, rules] of Object.entries(permission)) {
        for (const [pattern, action] of Object.entries(rules)) {
          if (action === "allow") continue;
          const imported = shared[category]?.[pattern] ?? toolScoped[category]?.[pattern];
          expect(rank(imported), `${category} ${pattern}`).toBeGreaterThanOrEqual(RANK[action]);
        }
      }

      const regenerated = convertToDeepcodePermissions({
        permission: { ...shared, ...toolScoped },
      });
      for (const { tool, argument } of PROBES) {
        expect(
          rank(evaluateDeepcode({ permissions: regenerated, tool, argument })),
          `${tool} ${argument}`,
        ).toBeGreaterThanOrEqual(
          rank(evaluateDeepcode({ permissions: generated, tool, argument })),
        );
      }
    });
  }

  it("should import carried code and apply_patch rules into the DeepCode-only block and regenerate them unchanged", () => {
    const generated = convertToDeepcodePermissions({
      permission: { bash: { "*": "deny" }, edit: { "secrets/**": "deny" } },
    });
    expect(generated.code).toEqual({ "*": "deny" });
    expect(generated.apply_patch).toEqual({ "secrets/**": "deny" });

    const { shared, toolScoped } = convertFromDeepcodePermissions({ permissions: generated });

    expect(shared).not.toHaveProperty("code");
    expect(shared).not.toHaveProperty("apply_patch");
    expect(toolScoped).toEqual({ code: { "*": "deny" }, apply_patch: { "secrets/**": "deny" } });
    expect(convertToDeepcodePermissions({ permission: { ...shared, ...toolScoped } })).toEqual(
      generated,
    );
  });
});

describe("convertFromDeepcodePermissions", () => {
  it("should warn about apply_patch and code rules that generate carries there itself", () => {
    const warn = vi.fn();
    const generated = convertToDeepcodePermissions({
      permission: { edit: { "secrets/**": "deny" }, bash: { "*": "ask" } },
    });
    const { toolScoped } = convertFromDeepcodePermissions({
      permissions: generated,
      logger: { warn } as never,
    });

    expect(toolScoped).toEqual({ apply_patch: { "secrets/**": "deny" }, code: { "*": "ask" } });
    const messages = warn.mock.calls.map(([message]) => String(message));
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/apply_patch rule\(s\) for "secrets\/\*\*" match the write\/edit/),
        expect.stringMatching(/code rule\(s\) for "\*" match the bash ask\/deny rules/),
      ]),
    );
  });

  it("should not warn about tool-scoped rules generate would not write", () => {
    const warn = vi.fn();
    convertFromDeepcodePermissions({
      permissions: {
        edit: { "secrets/**": "deny" },
        bash: { "*": "allow" },
        apply_patch: { "vendor/**": "deny" },
        code: { "*": "deny" },
      },
      logger: { warn } as never,
    });

    expect(warn).not.toHaveBeenCalled();
  });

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
    expect(generated.apply_patch).toEqual(generated.notebook_edit);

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

  it("should recognize a carried notebook_edit rule generate raised to the notebook catch-all", () => {
    const warn = vi.fn();
    const generated = convertToDeepcodePermissions({
      permission: { notebookedit: { "*": "deny" }, edit: { "src/**": "ask" } },
    });
    expect(generated.notebook_edit).toEqual({ "*": "deny", "src/**": "deny" });

    const { shared } = convertFromDeepcodePermissions({
      permissions: generated,
      logger: { warn } as never,
    });

    expect(shared.notebookedit).toEqual({ "*": "deny", "src/**": "deny" });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('notebook_edit rule(s) for "src/**" match the write/edit'),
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

  it("should compare the key order of its ordered subtree when checking for changes", async () => {
    // DeepCode breaks specificity ties by key order.
    const permissions = await DeepcodePermissions.fromRulesyncPermissions({
      outputRoot: testDir,
      rulesyncPermissions: rulesyncPermissionsFrom({ permission: { bash: { "rm *": "deny" } } }),
    });

    expect(permissions.getOrderedKeyPaths()).toEqual([["security", "permissions"]]);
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
          code: { "*": "ask" },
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
      deepcode: { permission: { apply_patch: { "*": "ask" }, code: { "*": "ask" } } },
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
