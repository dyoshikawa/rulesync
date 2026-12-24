import { describe, expect, it, vi } from "vite-plus/test";

import { keepLastMatchOrder } from "./last-match-import-order.js";
import { OpencodePermissions } from "./opencode-permissions.js";

describe("keepLastMatchOrder", () => {
  const keep = ({
    document,
    existing = document,
    imported,
    nativeKeys = Object.keys(imported),
    full,
    v2 = false,
  }: {
    document: Record<string, unknown>;
    existing?: Record<string, unknown>;
    imported: Record<string, unknown>;
    nativeKeys?: readonly string[];
    full?: unknown;
    v2?: boolean;
  }) => {
    const logger = { warn: vi.fn() };
    const result = keepLastMatchOrder({
      document,
      existing,
      importedPermission: imported,
      baseline: full === undefined ? undefined : { full },
      blockKey: "opencodev1",
      nativeKeys,
      categoryScope: (category) =>
        v2
          ? OpencodePermissions.importedCategoryScope(category)
          : { overrideKey: category, foldedKeys: [] },
      toolTarget: "opencodev1",
      logger: logger as any,
    });
    return { result, text: JSON.stringify(result), logger };
  };

  it("moves the categories and patterns a later catch-all overrides before it", () => {
    const { text, logger } = keep({
      document: {
        permission: {
          "*": { "*": "deny" },
          read: { "*": "allow" },
          bash: { "*": "ask", "npm *": "allow", "git *": "allow" },
        },
      },
      imported: {
        read: { "*": "allow" },
        "*": { "*": "deny" },
        bash: { "git *": "allow", "*": "ask", "npm *": "allow" },
      },
    });

    expect(text).toBe(
      JSON.stringify({
        permission: {
          read: { "*": "allow" },
          "*": { "*": "deny" },
          bash: { "git *": "allow", "*": "ask", "npm *": "allow" },
        },
      }),
    );
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'the import moved the patterns of "bash" and "read" before the catch-all',
      ),
    );
  });

  it("does not take over an order that loosens the document", () => {
    const document = {
      permission: {
        read: { "*": "allow" },
        "*": { "*": "deny" },
        bash: { "git *": "allow", "*": "ask" },
      },
      opencodev1: { permission: { skill: { "x*": "allow", "*": "deny" } } },
    };
    const { text, logger } = keep({
      document: {
        ...document,
        opencodev1: { permission: { skill: { "*": "deny", "x*": "allow" } } },
      },
      existing: document,
      imported: {
        "*": { "*": "deny" },
        read: { "*": "allow" },
        bash: { "*": "ask", "git *": "allow" },
      },
      nativeKeys: ["*", "read", "bash", "skill"],
    });

    expect(text).toBe(JSON.stringify(document));
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("ignores an order generate wrote itself", () => {
    const imported = { bash: { "git *": "allow", "*": "ask" } };
    const document = { permission: { bash: { "*": "ask", "git *": "allow" } } };

    expect(keep({ document, imported, full: imported }).text).toBe(JSON.stringify(document));
  });

  it("returns the document as it is for a tool that does not read its rules in order", () => {
    const document = { permission: { "*": { "*": "deny" }, read: { "*": "allow" } } };
    expect(
      keepLastMatchOrder({
        document,
        existing: document,
        importedPermission: { read: { "*": "allow" }, "*": { "*": "deny" } },
        baseline: undefined,
        blockKey: "opencodev1",
        nativeKeys: undefined,
        categoryScope: (category) => ({ overrideKey: category, foldedKeys: [] }),
        toolTarget: "opencodev1",
      }),
    ).toBe(document);
  });

  it("moves a write category the file has as edit", () => {
    const { text } = keep({
      document: {
        permission: {
          "*": { "*": "deny" },
          write: { "*": "ask", "docs/*": "allow" },
        },
      },
      imported: { edit: { "docs/*": "allow", "*": "ask" }, "*": { "*": "deny" } },
    });

    expect(text).toBe(
      JSON.stringify({
        permission: {
          write: { "docs/*": "allow", "*": "ask" },
          "*": { "*": "deny" },
        },
      }),
    );
  });

  it("raises a key only the tool's block has to the shared catch-all that overrides it", () => {
    const { result } = keep({
      document: {
        permission: { "*": { "*": "ask" } },
        opencodev1: { permission: { read: { "src/*": "allow", ".env": "deny" }, edit: "allow" } },
      },
      imported: {
        read: { "src/*": "allow", ".env": "deny" },
        "*": { "*": "ask" },
        edit: { "*": "allow" },
      },
    });

    expect(result.opencodev1).toEqual({
      permission: { read: { "*": "ask", "src/*": "ask", ".env": "deny" }, edit: "allow" },
    });
  });

  it("moves a category the tool reads under another spelling of the overridden key", () => {
    const { text } = keep({
      document: {
        permission: { "*": { "*": "deny" }, bash: { "*": "allow" }, shell: { "*": "allow" } },
      },
      imported: { bash: { "*": "allow" }, "*": { "*": "deny" } },
      v2: true,
    });

    expect(text).toBe(
      JSON.stringify({
        permission: { bash: { "*": "allow" }, shell: { "*": "allow" }, "*": { "*": "deny" } },
      }),
    );
  });

  it("follows the file where two partly overlapping keys of the block restrict each other", () => {
    const existing = {
      permission: {},
      opencodev1: { permission: { "github_*": "deny", skill: "ask", "*_search": "allow" } },
    };
    const swapped = keep({
      document: existing,
      imported: {},
      nativeKeys: ["skill", "*_search", "github_*"],
    });
    expect(Object.keys((swapped.result.opencodev1 as any).permission)).toEqual([
      "*_search",
      "github_*",
      "skill",
    ]);

    const loosened = keep({
      document: {
        permission: {},
        opencodev1: { permission: { "*_search": "allow", "github_*": "deny" } },
      },
      imported: {},
      nativeKeys: ["github_*", "*_search"],
    });
    expect(Object.keys((loosened.result.opencodev1 as any).permission)).toEqual([
      "*_search",
      "github_*",
    ]);

    // Each restricts the other, so either order loosens something.
    const mutual = keep({
      document: {
        permission: {},
        opencodev1: { permission: { "*_search": "ask", "github_*": { "*": "allow", x: "deny" } } },
      },
      imported: {},
      nativeKeys: ["github_*", "*_search"],
    });
    expect(Object.keys((mutual.result.opencodev1 as any).permission)).toEqual([
      "*_search",
      "github_*",
    ]);
  });
});
