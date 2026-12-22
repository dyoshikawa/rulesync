import { describe, expect, it } from "vite-plus/test";

import {
  allToolsCatchAllRestriction,
  collectAllToolsRestrictions,
  describeAllToolsKeyMove,
  orderAllToolsKeyFirst,
  orderBroadKeysFirst,
} from "./all-tools-key-order.js";

describe("orderBroadKeysFirst", () => {
  it("writes each key before the keys it strictly covers, keeping the given order otherwise", () => {
    expect(orderBroadKeysFirst(["bash", "read", "read*", "*", "mcp_*"])).toEqual({
      orderedKeys: ["*", "bash", "read*", "read", "mcp_*"],
      movedBefore: new Map([
        ["read*", ["read"]],
        ["*", ["bash", "read", "read*"]],
      ]),
    });
  });

  it("orders a narrower wildcard key after a broader one and leaves partial overlaps as given", () => {
    expect(orderBroadKeysFirst(["github_read", "github_*", "g*"]).orderedKeys).toEqual([
      "g*",
      "github_*",
      "github_read",
    ]);
    expect(orderBroadKeysFirst(["*_read", "github_*"]).orderedKeys).toEqual(["*_read", "github_*"]);
  });

  it("does not claim a ? covers a run another key's * names", () => {
    expect(orderBroadKeysFirst(["ab*", "a?*"]).orderedKeys).toEqual(["ab*", "a?*"]);
    expect(orderBroadKeysFirst(["ab", "a?"]).orderedKeys).toEqual(["a?", "ab"]);
  });

  it("lists only the keys a moved key strictly covers among those it passed", () => {
    expect(orderBroadKeysFirst(["mcp_a_b", "bash", "mcp_*", "edit"])).toEqual({
      orderedKeys: ["bash", "mcp_*", "mcp_a_b", "edit"],
      movedBefore: new Map([["mcp_*", ["mcp_a_b"]]]),
    });
  });

  it("may move a key before one it only partly overlaps, when a key covering that one waits for it", () => {
    expect(orderBroadKeysFirst(["ab*", "*c", "a*"])).toEqual({
      orderedKeys: ["*c", "a*", "ab*"],
      movedBefore: new Map([["a*", ["ab*"]]]),
    });
  });
});

describe("orderAllToolsKeyFirst", () => {
  it("moves the `*` key first and names the keys it was written after", () => {
    expect(orderAllToolsKeyFirst(["bash", "*", "read"])).toEqual({
      orderedKeys: ["*", "bash", "read"],
      keysBeforeAllTools: ["bash"],
    });
  });

  it("leaves keys without a `*` key, or with it first, as they are", () => {
    expect(orderAllToolsKeyFirst(["*", "bash"])).toEqual({
      orderedKeys: ["*", "bash"],
      keysBeforeAllTools: [],
    });
    expect(orderAllToolsKeyFirst(["bash"])).toEqual({
      orderedKeys: ["bash"],
      keysBeforeAllTools: [],
    });
  });
});

describe("allToolsCatchAllRestriction", () => {
  it.each([
    ["deny", "deny"],
    [{ "*": "ask", ".env": "deny" }, "ask"],
    ["allow", undefined],
    [{ ".env": "deny" }, undefined],
    [undefined, undefined],
  ] as const)("reads %j as %s", (allTools, expected) => {
    expect(allToolsCatchAllRestriction(allTools)).toBe(expected);
  });
});

describe("collectAllToolsRestrictions", () => {
  it("keeps each pattern once with its strictest action", () => {
    expect(
      collectAllToolsRestrictions({
        shared: { ".env": "ask", "src/**": "allow" },
        override: { ".env": "deny", "*.key": "ask" },
      }),
    ).toEqual([
      [".env", "deny"],
      ["*.key", "ask"],
    ]);
  });

  it("raises an ask to a deny where the `*` key's catch-all deny overrides it", () => {
    expect(
      collectAllToolsRestrictions({ shared: { "*": "deny", ".env": "ask" }, override: undefined }),
    ).toEqual([[".env", "deny"]]);
    // In an override key, only a catch-all deny written after the ask overrides it.
    expect(
      collectAllToolsRestrictions({
        shared: undefined,
        override: { "*": "deny", ".env": "ask" },
      }),
    ).toEqual([[".env", "ask"]]);
  });
});

describe("describeAllToolsKeyMove", () => {
  const describeMove = (
    options: Partial<Parameters<typeof describeAllToolsKeyMove>[0]> & {
      allTools: Parameters<typeof describeAllToolsKeyMove>[0]["allTools"];
    },
  ) =>
    describeAllToolsKeyMove({
      toolTarget: "opencode",
      keysBeforeAllTools: ["bash"],
      sharedHasAllTools: true,
      catchAll: undefined,
      ...options,
    });

  it("says that a `*` key without an allow decides what it did", () => {
    const message = describeMove({ allTools: { ".env": "deny" } });

    expect(message).toContain('The all-tools "*" permission key was written after bash.');
    expect(message).toContain(
      "its deny and ask rules were restated at the end of those keys, where they decide what they did before.",
    );
    expect(message).not.toContain("never overrides");
    expect(describeMove({ allTools: { "*": "ask", ".env": "deny" }, catchAll: "ask" })).toContain(
      'its deny and ask rules (its catch-all "ask" included) were restated',
    );
  });

  it("says that a `*` key's allow no longer overrides the other keys", () => {
    expect(describeMove({ allTools: { "*": "allow", ".env": "deny" } })).toContain(
      "never overrides their deny or ask rules.",
    );
    expect(
      describeMove({ allTools: { "src/**": "allow", "*": "deny" }, catchAll: "deny" }),
    ).toContain('and its catch-all "deny" was restated at the end of those keys');
  });

  it("names a shared `*` key as the fix for an override-only `*` key", () => {
    const fix =
      'To place it yourself, add a "*" key at the start of the shared permission block: opencode.permission["*"] replaces it there.';

    expect(describeMove({ allTools: "allow", sharedHasAllTools: false })).toContain(fix);
    expect(describeMove({ allTools: "allow" })).not.toContain(fix);
  });
});
