import { describe, expect, it, vi } from "vite-plus/test";

import type { PermissionAction } from "../../types/permissions.js";
import {
  orderIntegerLikeRestrictionsLast,
  orderLastMatchPermission,
} from "./last-match-restate.js";
import { toOpencodeWildcardRegExp } from "./opencode-family-action-only.js";

// The random run below matches the same few patterns millions of times.
const matchers = new Map<string, RegExp>();
function matches(pattern: string, value: string, ignoreCase: boolean): boolean {
  const key = `${ignoreCase ? "i" : "s"}:${pattern}`;
  let matcher = matchers.get(key);
  if (matcher === undefined) {
    matcher = toOpencodeWildcardRegExp(pattern, { ignoreCase });
    matchers.set(key, matcher);
  }
  return matcher.test(value);
}

/**
 * The decision OpenCode reaches: the last matching rule across keys, in key
 * order, matched case-sensitively as on Linux or not as on macOS and Windows.
 */
function decideAsOpencode({
  permission,
  tool,
  input,
  ignoreCase,
}: {
  permission: Record<string, PermissionAction | Record<string, PermissionAction>>;
  tool: string;
  input: string;
  ignoreCase: boolean;
}): PermissionAction | undefined {
  let decision: PermissionAction | undefined;
  for (const [key, value] of Object.entries(permission)) {
    if (!matches(key, tool, ignoreCase)) continue;
    const rules = typeof value === "string" ? { "*": value } : value;
    for (const [pattern, action] of Object.entries(rules)) {
      if (matches(pattern, input, ignoreCase)) decision = action;
    }
  }
  return decision;
}

/** How strict a decision is; no matching rule falls between allow and ask. */
function strictness(decision: PermissionAction | undefined): number {
  return decision === undefined ? 1 : { allow: 0, ask: 2, deny: 3 }[decision];
}

/** A small deterministic generator (mulberry32), so a failing case can be replayed. */
function createRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("orderLastMatchPermission against OpenCode's own evaluation", () => {
  const KEYS = ["*", "a*", "*b", "ab*", "ab", "a", "b", "ax", "*c", "abc", "A*", "Ab"];
  const PATTERNS = ["*", "s*", "s1", "x*", "x"];
  const ACTIONS: PermissionAction[] = ["allow", "ask", "deny"];
  const TOOLS = ["a", "b", "ab", "ax", "xb", "axb", "abc", "abd", "c", "xc", "Ab", "AB"];
  const INPUTS = ["s1", "s2", "x", "xy", "z"];

  // Restating only adds deny and ask rules, so whatever the order of the
  // keys written, no input of any tool may be decided more loosely than the
  // authored order decides it.
  it("never decides a tool's input more loosely than the authored order did", () => {
    const random = createRandom(4399);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const randomRules = (): Record<string, PermissionAction> => {
      const rules: Record<string, PermissionAction> = {};
      const count = 1 + Math.floor(random() * 3);
      for (let index = 0; index < count; index++) rules[pick(PATTERNS)] = pick(ACTIONS);
      return rules;
    };
    const looser: string[] = [];
    for (let run = 0; run < 3000 && looser.length === 0; run++) {
      const sharedPermission: Record<string, Record<string, PermissionAction>> = {};
      const keyCount = 1 + Math.floor(random() * 5);
      for (let index = 0; index < keyCount; index++) sharedPermission[pick(KEYS)] = randomRules();
      const overridePermission: Record<
        string,
        PermissionAction | Record<string, PermissionAction>
      > = {};
      const overrideCount = Math.floor(random() * 3);
      for (let index = 0; index < overrideCount; index++) {
        overridePermission[pick(KEYS)] = random() < 0.3 ? pick(ACTIONS) : randomRules();
      }
      const authored = { ...sharedPermission, ...overridePermission };
      const written = orderLastMatchPermission({
        sharedPermission,
        overridePermission,
        toolTarget: "opencodev1",
      });
      for (const tool of TOOLS) {
        for (const input of INPUTS) {
          for (const ignoreCase of [false, true]) {
            const before = decideAsOpencode({ permission: authored, tool, input, ignoreCase });
            const after = decideAsOpencode({ permission: written, tool, input, ignoreCase });
            if (strictness(after) < strictness(before)) {
              looser.push(
                `${JSON.stringify(authored)} -> ${JSON.stringify(written)}: ${tool} ${input} (ignoreCase: ${ignoreCase}) ${before} -> ${after}`,
              );
            }
          }
        }
      }
    }
    expect(looser).toEqual([]);
  });
});

describe("orderLastMatchPermission with wildcard keys", () => {
  const keysOf = (result: Record<string, unknown>) => Object.keys(result);

  it("writes a wildcard key before the keys it matches, so its allow cannot override their deny", () => {
    const logger = { warn: vi.fn() };
    const result = orderLastMatchPermission({
      sharedPermission: { read: { "**/.ssh/**": "deny" }, "read*": { "*": "allow" } },
      toolTarget: "opencodev1",
      logger: logger as any,
    });

    expect(keysOf(result)).toEqual(["read*", "read"]);
    expect(result.read).toEqual({ "**/.ssh/**": "deny" });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'the permission key(s) "read*" (written after "read") were written before',
      ),
    );
  });

  it("restates a wildcard key's deny and ask rules, its catch-all included, at the end of the keys it matches", () => {
    const result = orderLastMatchPermission({
      sharedPermission: {
        "read*": { "*": "ask", "**/.ssh/**": "deny" },
        read: { "*": "allow" },
        bash: { "*": "allow" },
      },
      toolTarget: "opencodev1",
    });

    // Canonically the stricter rule wins whatever its key.
    expect(Object.entries(result.read ?? {})).toEqual([
      ["*", "ask"],
      ["**/.ssh/**", "deny"],
    ]);
    // A key the wildcard does not name is left alone.
    expect(result.bash).toEqual({ "*": "allow" });
  });

  it.each([
    { name: "a deny", action: "deny" },
    { name: "an ask", action: "ask" },
  ] as const)(
    "writes $name of a partly overlapping key after the looser one, without a warning",
    ({ action }) => {
      const logger = { warn: vi.fn() };
      const sharedPermission = {
        "*": { "*": "deny" },
        "github_*": { "*": action },
        "*_search": { "*": "allow" },
      } as const;
      const result = orderLastMatchPermission({
        sharedPermission,
        toolTarget: "opencodev1",
        logger: logger as any,
      });

      // `github_search` keeps the stricter rule, `slack_search` its allow.
      expect(keysOf(result)).toEqual(["*", "*_search", "github_*"]);
      expect(result).toEqual(sharedPermission);
      expect(logger.warn).not.toHaveBeenCalled();
    },
  );

  it("does not let what a key only takes from the all-tools key override another key's allow", () => {
    const sharedPermission = {
      "my_*": { "*": "allow" },
      "*": { "*": "deny" },
      "*_search": { "*": "allow" },
    } as const;
    const result = orderLastMatchPermission({ sharedPermission, toolTarget: "opencodev1" });

    expect(Object.entries(result)).toEqual([
      ["*", { "*": "deny" }],
      ["my_*", { "*": "deny" }],
      ["*_search", { "*": "allow" }],
    ]);
  });

  it("moves a partly overlapping key together with the keys it covers", () => {
    const result = orderLastMatchPermission({
      sharedPermission: {
        "github_delete*": { "*": "deny" },
        github_delete_repo: { "*": "ask" },
        "github_*repo": { "*": "allow" },
      },
      toolTarget: "opencodev1",
    });

    expect(result).toEqual({
      "github_*repo": { "*": "allow" },
      "github_delete*": { "*": "deny" },
      github_delete_repo: { "*": "deny" },
    });
    expect(keysOf(result)).toEqual(["github_*repo", "github_delete*", "github_delete_repo"]);
  });

  it("moves a shared key after an override key it restricts, with a warning", () => {
    const logger = { warn: vi.fn() };
    const result = orderLastMatchPermission({
      sharedPermission: { "github_*": { "*": "deny" } },
      overridePermission: { "*_search": "allow" },
      toolTarget: "opencodev1",
      logger: logger as any,
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'were written after the opencodev1.permission ones and decide: "github_*" after "*_search".',
      ),
    );

    expect(Object.entries(result)).toEqual([
      ["*_search", "allow"],
      ["github_*", { "*": "deny" }],
    ]);
  });

  it("restates the denies, and warns, where two keys each restrict the other", () => {
    const logger = { warn: vi.fn() };
    const result = orderLastMatchPermission({
      sharedPermission: {
        "github_*": { "*": "allow", "secret *": "deny", "8080": "deny" },
        "*_search": { "*": "ask", "secret *": "allow", "8080": "allow" },
      },
      toolTarget: "opencodev1",
      logger: logger as any,
    });

    // `github_*` last would let its allow override the ask of `*_search`.
    expect(keysOf(result)).toEqual(["github_*", "*_search"]);
    expect(Object.entries(result["*_search"]!)).toEqual([
      ["8080", "allow"],
      ["*", "ask"],
      ["secret *", "deny"],
      ["8080*", "deny"],
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('"secret *", "8080*" of "github_*" in "*_search".'),
    );
  });

  it("warns about an ask it leaves overridden", () => {
    const logger = { warn: vi.fn() };
    const sharedPermission = {
      "github_*": { "*": "allow", "secret *": "ask" },
      "*_search": { "*": "allow", "x *": "deny" },
    } as const;
    const result = orderLastMatchPermission({
      sharedPermission,
      toolTarget: "opencodev1",
      logger: logger as any,
    });

    expect(result).toEqual(sharedPermission);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'overrides these deny/ask patterns of an earlier one: "secret *" of "github_*" in "*_search".',
      ),
    );
  });

  it("does not restate a catch-all deny a key only took from the all-tools key", () => {
    const result = orderLastMatchPermission({
      sharedPermission: {
        "github_*": { "*": "allow" },
        "*": { "*": "deny" },
        "*_search": { "*": "allow" },
      },
      toolTarget: "opencodev1",
    });

    expect(result["github_*"]).toEqual({ "*": "deny" });
    expect(result["*_search"]).toEqual({ "*": "allow" });
  });

  it("does not pass a partly overlapping key's deny on to the keys the later one covers", () => {
    const result = orderLastMatchPermission({
      sharedPermission: {
        "github_*": { "*": "allow", "secret *": "deny" },
        "*_search": { "*": "allow", "x *": "ask" },
        slack_search: { "*": "allow" },
        github_search: { "*": "allow" },
      },
      toolTarget: "opencodev1",
    });

    expect(result["*_search"]).toEqual({ "*": "allow", "x *": "ask", "secret *": "deny" });
    expect(result.slack_search).toEqual({ "*": "allow", "x *": "ask" });
    expect(result.github_search).toEqual({ "*": "allow", "x *": "ask", "secret *": "deny" });
  });

  it("keeps the authored order of two keys of the override block, with a warning", () => {
    const logger = { warn: vi.fn() };
    const overridePermission = { "github_*": "deny", "*_search": "allow" } as const;
    const written = orderLastMatchPermission({
      sharedPermission: {},
      overridePermission,
      toolTarget: "opencodev1",
      logger: logger as any,
    });
    expect(written).toEqual(overridePermission);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('"*" of "github_*" in "*_search"'),
    );

    // The shared key gives `github_*` its place, which is no order the author
    // chose, so the deny goes last as between shared keys.
    const placedByShared = orderLastMatchPermission({
      sharedPermission: { "github_*": { "*": "allow" } },
      overridePermission: { "*_search": "allow", "github_*": "deny" },
      toolTarget: "opencodev1",
    });
    expect(Object.entries(placedByShared)).toEqual([
      ["*_search", "allow"],
      ["github_*", "deny"],
    ]);
  });

  it("restates the rules of a key that cannot follow one it only partly overlaps, an ask that could override the catch-all deny as a deny", () => {
    const logger = { warn: vi.fn() };
    const result = orderLastMatchPermission({
      sharedPermission: {
        "*": { "*": "deny" },
        "ab*": { s1: "allow" },
        "*c": { "*": "ask", z: "allow" },
        "a*": { x: "deny", z: "ask" },
      },
      toolTarget: "opencodev1",
      logger: logger as any,
    });

    // `*c` goes after `ab*`, which goes after `a*`, so `a*` cannot follow
    // `*c`. Its rules are restated there, the ask as a deny: for `xc` it
    // would override the catch-all deny.
    expect(keysOf(result)).toEqual(["*", "a*", "ab*", "*c"]);
    expect(result["ab*"]).toEqual({ s1: "allow" });
    expect(result["*c"]).toEqual({ "*": "ask", x: "deny", z: "deny" });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        '"*c" (from "a*"; "a*" not matching all of its tools; ask pattern(s) "z" restated as deny)',
      ),
    );
  });

  // A key written before `*` yielded to its catch-all deny, so its ask is a
  // deny there, and is restated as one into the keys it covers.
  it.each<{
    name: string;
    sharedPermission: Record<string, Record<string, PermissionAction>>;
    key: string;
    expected: Record<string, PermissionAction>;
  }>([
    {
      name: "a pattern ask",
      sharedPermission: {
        "read*": { "**/.ssh/**": "ask" },
        "*": { "*": "deny" },
        read: { "src/**": "allow" },
      },
      key: "read",
      expected: { "src/**": "allow", "**/.ssh/**": "deny" },
    },
    {
      name: "an MCP server's pattern ask",
      sharedPermission: {
        "mcp__srv__*": { "*token*": "ask" },
        "*": { "*": "deny" },
        mcp__srv__search: { "query *": "allow" },
      },
      key: "mcp__srv__search",
      expected: { "query *": "allow", "*token*": "deny" },
    },
    {
      name: "an MCP server's catch-all ask",
      sharedPermission: {
        "mcp__srv__*": { "*": "ask" },
        "*": { "*": "deny" },
        mcp__srv__search: { "query *": "allow" },
      },
      key: "mcp__srv__search",
      expected: { "query *": "allow", "*": "deny" },
    },
  ])(
    "never restates $name of a key written before the all-tools key more loosely than its catch-all deny",
    ({ sharedPermission, key, expected }) => {
      const result = orderLastMatchPermission({ sharedPermission, toolTarget: "opencodev1" });

      expect(result[key]).toEqual(expected);
    },
  );

  it("restates an ask as a deny where a deny of a key nothing is restated from would apply", () => {
    const result = orderLastMatchPermission({
      sharedPermission: {
        "a*": { "s*": "ask" },
        "*c": { "s*": "deny", x: "allow" },
        "ab*": { s1: "allow", x: "ask" },
      },
      toolTarget: "opencodev1",
    });

    // For `abc`, the ask restated from `a*` would override the deny of `*c`,
    // which only partly overlaps `ab*` and is not restated into it.
    expect(keysOf(result)).toEqual(["a*", "*c", "ab*"]);
    expect(result["ab*"]).toEqual({ s1: "allow", x: "ask", "s*": "deny" });
  });

  it("warns when a wildcard key's rules change a key written after it, an override key included", () => {
    const logger = { warn: vi.fn() };
    const result = orderLastMatchPermission({
      sharedPermission: {
        "mcp_*": { "*": "deny" },
        mcp_x: { "*": "allow" },
        mcp_y: { "*": "ask" },
      },
      overridePermission: { mcp_y: "allow" },
      toolTarget: "opencodev1",
      logger: logger as any,
    });

    expect(result.mcp_x).toEqual({ "*": "deny" });
    expect(result.mcp_y).toEqual({ "*": "deny" });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'restated at the end of the keys they match, where the stricter rule wins as it does in the rulesync permissions: "mcp_x" (from "mcp_*"), "mcp_y" (from "mcp_*").',
      ),
    );
  });

  it("names only the keys a moved key covers in the warning", () => {
    const logger = { warn: vi.fn() };
    orderLastMatchPermission({
      sharedPermission: {
        mcp_a_b: { "*": "ask" },
        bash: { "*": "allow" },
        "mcp_*": { "*": "deny" },
        edit: { "*": "ask" },
      },
      toolTarget: "opencodev1",
      logger: logger as any,
    });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'the permission key(s) "mcp_*" (written after "mcp_a_b") were written before',
      ),
    );
  });

  it("keeps the all-tools catch-all a default the later keys override", () => {
    const result = orderLastMatchPermission({
      sharedPermission: {
        "*": { "*": "ask" },
        "mcp_*": { "*": "allow" },
        mcp_read: { "*": "allow" },
      },
      toolTarget: "opencodev1",
    });

    expect(result).toEqual({
      "*": { "*": "ask" },
      "mcp_*": { "*": "allow" },
      mcp_read: { "*": "allow" },
    });
  });

  it("folds a wildcard key's restriction into a single-action key it matches", () => {
    const result = orderLastMatchPermission({
      sharedPermission: { "web*": { "*": "deny" }, webfetch: { "*": "allow" } },
      toolTarget: "opencodev1",
      actionOnlyKeys: new Set(["webfetch"]),
    });

    expect(result.webfetch).toEqual({ "*": "deny" });
  });
});

describe("orderLastMatchPermission", () => {
  it("puts all-tools denies after catch-all allows on last-match-wins tools", () => {
    const result = orderLastMatchPermission({
      sharedPermission: {
        "*": { ".env": "deny", "private/**": "deny", "*": "allow" },
      },
      toolTarget: "opencode",
    });

    expect(Object.entries(result["*"] ?? {})).toEqual([
      ["*", "allow"],
      [".env", "deny"],
      ["private/**", "deny"],
    ]);
  });

  it("places asks after allows and denies after asks", () => {
    const result = orderLastMatchPermission({
      sharedPermission: {
        "*": { "secret/**": "deny", ".env": "ask", "*": "allow" },
        read: { "src/**": "allow" },
      },
      toolTarget: "opencode",
    });

    expect(Object.entries(result["*"] ?? {})).toEqual([
      ["*", "allow"],
      [".env", "ask"],
      ["secret/**", "deny"],
    ]);
    expect(result.read).toEqual({ "src/**": "allow" });
  });

  it("leaves a catch-all deny at the end even when the input had a later allow", () => {
    const result = orderLastMatchPermission({
      sharedPermission: {
        "*": { "*": "deny", "src/**": "allow" },
      },
      toolTarget: "opencode",
    });

    expect(Object.entries(result["*"] ?? {})).toEqual([
      ["src/**", "allow"],
      ["*", "deny"],
    ]);
  });

  it("warns when the all-tools patterns are reordered", () => {
    const logger = { warn: vi.fn() };
    const result = orderLastMatchPermission({
      sharedPermission: { "*": { "*": "ask", "src/**": "allow" } },
      toolTarget: "kilo",
      logger: logger as any,
    });

    expect(Object.entries(result["*"] ?? {})).toEqual([
      ["src/**", "allow"],
      ["*", "ask"],
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain('kilo.permission["*"]');
  });

  it("does not warn when the all-tools patterns are already ordered", () => {
    const logger = { warn: vi.fn() };
    orderLastMatchPermission({
      sharedPermission: { "*": { "*": "allow", ".env": "ask", "secret/**": "deny" } },
      toolTarget: "opencode",
      logger: logger as any,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("keeps an overriding all-tools key in its authored order without a warning", () => {
    const logger = { warn: vi.fn() };
    const result = orderLastMatchPermission({
      sharedPermission: { "*": { "*": "ask", "src/**": "allow" } },
      overridePermission: { "*": { "*": "deny", "src/**": "allow" } },
      toolTarget: "opencode",
      logger: logger as any,
    });

    expect(Object.entries(result["*"] ?? {})).toEqual([
      ["*", "deny"],
      ["src/**", "allow"],
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("moves a key's own deny or ask after a later looser rule it overlaps, with a warning", () => {
    const logger = { warn: vi.fn() };
    const result = orderLastMatchPermission({
      sharedPermission: {
        bash: { "rm *": "deny", "*": "allow" },
        read: { ".env": "deny", "*": "allow" },
      },
      toolTarget: "opencodev1",
      logger: logger as any,
    });

    expect(Object.entries(result.bash ?? {})).toEqual([
      ["*", "allow"],
      ["rm *", "deny"],
    ]);
    expect(Object.entries(result.read ?? {})).toEqual([
      ["*", "allow"],
      [".env", "deny"],
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain("bash: rm *, read: .env");
    expect(logger.warn.mock.calls[0]?.[0]).toContain("opencodev1.permission.<key>");
  });

  it("moves a deny written before the key's catch-all ask after it", () => {
    const result = orderLastMatchPermission({
      sharedPermission: {
        bash: { "git *": "allow", "npm run *": "allow", "rm -rf *": "deny", "*": "ask" },
      },
      toolTarget: "opencode",
    });

    expect(Object.entries(result.bash ?? {})).toEqual([
      ["git *", "allow"],
      ["npm run *", "allow"],
      ["*", "ask"],
      ["rm -rf *", "deny"],
    ]);
  });

  it("writes moved asks before moved denies, and a later deny a moved ask overlaps after it", () => {
    const result = orderLastMatchPermission({
      sharedPermission: {
        bash: { "rm -rf *": "deny", "rm *": "ask", "*": "allow" },
        edit: { "src/**": "ask", "src/gen/**": "allow", "src/secret/**": "deny" },
      },
      toolTarget: "opencode",
    });

    expect(Object.entries(result.bash ?? {})).toEqual([
      ["*", "allow"],
      ["rm *", "ask"],
      ["rm -rf *", "deny"],
    ]);
    expect(Object.entries(result.edit ?? {})).toEqual([
      ["src/gen/**", "allow"],
      ["src/**", "ask"],
      ["src/secret/**", "deny"],
    ]);
  });

  it("keeps a key's own catch-all restriction and the allows around it in place", () => {
    const logger = { warn: vi.fn() };
    const sharedPermission = {
      bash: { "*": "ask", "git *": "allow" },
      edit: { "*": "deny", "src/**": "allow" },
      read: { "src/**": "allow", "*": "deny" },
      glob: { "*": "deny", "src/**": "ask", "src/gen/**": "allow" },
    } as const;
    const result = orderLastMatchPermission({
      sharedPermission: structuredClone(sharedPermission) as any,
      toolTarget: "opencode",
      logger: logger as any,
    });

    expect(Object.entries(result.bash ?? {})).toEqual(Object.entries(sharedPermission.bash));
    expect(Object.entries(result.edit ?? {})).toEqual(Object.entries(sharedPermission.edit));
    expect(Object.entries(result.read ?? {})).toEqual(Object.entries(sharedPermission.read));
    // Only the narrower ask moves: the catch-all deny before it stays the default.
    expect(Object.entries(result.glob ?? {})).toEqual([
      ["*", "deny"],
      ["src/gen/**", "allow"],
      ["src/**", "ask"],
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain("glob: src/**");
  });

  it("keeps an override key's own patterns in their authored order", () => {
    const logger = { warn: vi.fn() };
    const result = orderLastMatchPermission({
      sharedPermission: { bash: { "*": "ask" } },
      overridePermission: { bash: { "rm *": "deny", "*": "allow" }, external_directory: "deny" },
      toolTarget: "opencode",
      logger: logger as any,
    });

    expect(Object.entries(result.bash as Record<string, string>)).toEqual([
      ["rm *", "deny"],
      ["*", "allow"],
    ]);
    expect(result.external_directory).toBe("deny");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("restates the all-tools restrictions at the end of an override key", () => {
    const result = orderLastMatchPermission({
      sharedPermission: { "*": { ".env": "deny" }, read: { "*": "ask" } },
      overridePermission: { read: { "*": "allow" }, edit: "allow", task: "deny" },
      toolTarget: "opencode",
    });

    expect(Object.keys(result)).toEqual(["*", "read", "edit", "task"]);
    expect(Object.entries(result.read as Record<string, string>)).toEqual([
      ["*", "allow"],
      [".env", "deny"],
    ]);
    // A bare action string becomes a pattern map only when a rule is restated into it.
    expect(result.edit).toEqual({ "*": "allow", ".env": "deny" });
    expect(result.task).toBe("deny");
  });

  it("restates the restrictions of an overriding all-tools key as well", () => {
    const result = orderLastMatchPermission({
      sharedPermission: { "*": { "*": "ask", "secret/**": "ask" }, read: { "*": "allow" } },
      overridePermission: { "*": { "*": "ask", ".env": "deny" } },
      toolTarget: "opencode",
    });

    expect(Object.entries(result["*"] as Record<string, string>)).toEqual([
      ["*", "ask"],
      [".env", "deny"],
    ]);
    expect(Object.entries(result.read as Record<string, string>)).toEqual([
      ["*", "allow"],
      ["secret/**", "ask"],
      [".env", "deny"],
    ]);
  });

  it("restates a pattern both all-tools keys restrict with the stricter action", () => {
    const result = orderLastMatchPermission({
      sharedPermission: { "*": { ".env": "deny" }, read: { "*": "allow" } },
      overridePermission: { "*": { ".env": "ask" } },
      toolTarget: "opencode",
    });

    expect(result.read).toEqual({ "*": "allow", ".env": "deny" });
  });

  it("restates a `*` ask as a deny where the `*` key's own catch-all denies it", () => {
    type Rules = Record<string, "allow" | "ask" | "deny">;
    const restate = ({ override, shared }: { override?: Rules | "deny"; shared?: Rules }) =>
      orderLastMatchPermission({
        sharedPermission: { "*": shared ?? { "*.pem": "ask" }, read: { "**": "allow" } },
        overridePermission: override === undefined ? {} : { "*": override },
        toolTarget: "opencode",
      }).read;

    // The override `*` key's catch-all deny comes after its ask, so it decides.
    expect(restate({ override: { "secrets/**": "ask", "*": "deny" } })).toEqual({
      "**": "allow",
      "*.pem": "deny",
      "secrets/**": "deny",
    });
    // An ask written after the catch-all deny is the `*` key's own exception.
    expect(restate({ override: { "*": "deny", "secrets/**": "ask" } })).toEqual({
      "**": "allow",
      "*.pem": "deny",
      "secrets/**": "ask",
    });
    expect(restate({ override: "deny" })).toEqual({ "**": "allow", "*.pem": "deny" });
    expect(restate({ override: { "*": "ask", "secrets/**": "ask" } })).toEqual({
      "**": "allow",
      "*.pem": "ask",
      "secrets/**": "ask",
    });
    // The shared `*` key is sorted, so its catch-all deny always comes last.
    expect(restate({ shared: { "*": "deny", "secrets/**": "ask" } })).toEqual({
      "**": "allow",
      "secrets/**": "deny",
    });
  });

  it("writes the `*` key first and restates its catch-all in the keys written before it", () => {
    const logger = { warn: vi.fn() };
    const result = orderLastMatchPermission({
      sharedPermission: {
        bash: { "git *": "allow", "rm *": "deny" },
        "*": { "*": "ask", ".env": "deny" },
        read: { "*": "allow" },
      },
      toolTarget: "opencode",
      logger: logger as any,
    });

    expect(Object.keys(result)).toEqual(["*", "bash", "read"]);
    // bash yielded to the `*` catch-all where it was written, so it still does.
    expect(Object.entries(result.bash as Record<string, string>)).toEqual([
      ["git *", "allow"],
      ["*", "ask"],
      ["rm *", "deny"],
      [".env", "deny"],
    ]);
    // read came after the `*` key already, so its allow still overrides the catch-all.
    expect(result.read).toEqual({ "*": "allow", ".env": "deny" });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'The all-tools "*" permission key was written after bash. opencode applies the last matching rule across keys',
      ),
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('its catch-all "ask"'));
  });

  it("does not warn about a `*` key written last that decides the same first", () => {
    const logger = { warn: vi.fn() };
    // The order an import writes for a file that has it.
    const result = orderLastMatchPermission({
      sharedPermission: { read: { "*": "allow" }, "*": { "*": "ask" } },
      toolTarget: "opencode",
      logger: logger as any,
    });

    expect(result).toEqual({ "*": { "*": "ask" }, read: { "*": "ask" } });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("writes an override `*` key first without restating a catch-all allow", () => {
    const logger = { warn: vi.fn() };
    const result = orderLastMatchPermission({
      sharedPermission: { bash: { "rm *": "deny" } },
      overridePermission: { "*": "allow" },
      toolTarget: "opencode",
      logger: logger as any,
    });

    expect(Object.entries(result)).toEqual([
      ["*", "allow"],
      ["bash", { "rm *": "deny" }],
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("catch-all"));
  });

  it("restates into a single-action key only the restrictions that can match its input", () => {
    const result = orderLastMatchPermission({
      sharedPermission: {
        "*": { ".env": "deny", "src/**": "ask", "https://*.example/**": "deny", "?*": "ask" },
      },
      overridePermission: {
        todowrite: "allow",
        doom_loop: "allow",
        webfetch: "allow",
        websearch: "allow",
        bash: "allow",
      },
      toolTarget: "opencodev1",
      actionOnlyKeys: new Set(["todowrite", "doom_loop", "webfetch", "websearch"]),
    });

    expect(result.todowrite).toEqual({ "*": "allow", "?*": "ask" });
    expect(result.doom_loop).toEqual({ "*": "allow", "?*": "ask" });
    expect(result.webfetch).toEqual({ "*": "allow", "?*": "ask", "https://*.example/**": "deny" });
    // A free-text query can be anything, and other keys take every restriction.
    expect(result.websearch).toEqual({
      "*": "allow",
      ".env": "deny",
      "src/**": "ask",
      "https://*.example/**": "deny",
      "?*": "ask",
    });
    expect(Object.keys(result.bash as Record<string, string>)).toEqual([
      "*",
      "src/**",
      "?*",
      ".env",
      "https://*.example/**",
    ]);
  });

  it("folds every `*` restriction and the `*` catch-all into a single-action key", () => {
    const result = orderLastMatchPermission({
      sharedPermission: {
        "*": { "*": "deny", "http://internal/*": "ask" },
        webfetch: { "https://docs.example.com/*": "allow" },
        todowrite: { "*": "allow" },
      },
      toolTarget: "opencodev1",
      actionOnlyKeys: new Set(["webfetch", "todowrite"]),
    });

    // Neither restriction overlaps the docs allow, but both decide other URLs
    // (the ask as a deny, which the `*` key's catch-all makes it).
    expect(result.webfetch).toEqual({
      "https://docs.example.com/*": "allow",
      "http://internal/*": "deny",
      "*": "deny",
    });
    // A catch-all of the key's own, written after the `*` key, overrides it.
    expect(result.todowrite).toEqual({ "*": "allow" });
  });

  it("compares patterns as OpenCode matches them when moving a key's own deny", () => {
    const result = orderLastMatchPermission({
      sharedPermission: {
        // `\` is `/` to OpenCode, brackets are literal, and Windows ignores case.
        read: { "secrets\\key": "deny", "secrets/*": "allow" },
        edit: { "a[1]": "deny", "a[*": "allow" },
        grep: { SECRET: "deny", "secret*": "allow" },
      },
      toolTarget: "opencode",
    });

    expect(Object.keys(result.read as Record<string, string>)).toEqual([
      "secrets/*",
      "secrets\\key",
    ]);
    expect(Object.keys(result.edit as Record<string, string>)).toEqual(["a[*", "a[1]"]);
    expect(Object.keys(result.grep as Record<string, string>)).toEqual(["secret*", "SECRET"]);
  });

  it("respells an integer-like deny a later looser rule overlaps and moves it to the key's end", () => {
    const logger = { warn: vi.fn() };
    const result = orderLastMatchPermission({
      sharedPermission: { bash: { "*": "allow", "8080": "deny", "git *": "allow" } },
      toolTarget: "opencode",
      logger: logger as any,
    });

    expect(Object.entries(result.bash ?? {})).toEqual([
      ["*", "allow"],
      ["git *", "allow"],
      ["8080*", "deny"],
    ]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("bash: 8080"));
  });

  it("moves an overlapping deny, integer-like or not, after a respelled ask", () => {
    const result = orderLastMatchPermission({
      sharedPermission: {
        bash: { "*": "allow", "80": "ask", "8080": "deny", "80 --force": "deny" },
      },
      toolTarget: "opencode",
    });

    expect(Object.entries(result.bash ?? {})).toEqual([
      ["*", "allow"],
      ["80*", "ask"],
      ["8080*", "deny"],
      ["80 --force", "deny"],
    ]);
  });

  it("respells an integer-like '*' restriction restated into another key", () => {
    const result = orderLastMatchPermission({
      sharedPermission: { "*": { "42": "deny" }, webfetch: { "*": "allow" } },
      toolTarget: "opencode",
    });

    expect(Object.entries(result.webfetch ?? {})).toEqual([
      ["*", "allow"],
      ["42*", "deny"],
    ]);
  });

  it("leaves an integer-like key alone when nothing after it is looser and overlapping", () => {
    const logger = { warn: vi.fn() };
    const sharedPermission = {
      bash: { "8080": "allow", "*": "deny" },
      read: { "1": "deny", "src/**": "allow" },
    } as const;
    const result = orderLastMatchPermission({
      sharedPermission: structuredClone(sharedPermission) as any,
      toolTarget: "opencode",
      logger: logger as any,
    });

    expect(result).toEqual(sharedPermission);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("leaves integer-like keys to the caller when the output is an ordered array", () => {
    const logger = { warn: vi.fn() };
    const result = orderLastMatchPermission({
      sharedPermission: { bash: { "8080": "deny", "*": "allow" } },
      toolTarget: "opencode",
      respellIntegerLikeKeys: false,
      logger: logger as any,
    });

    expect(Object.entries(result.bash ?? {})).toEqual([
      ["8080", "deny"],
      ["*", "allow"],
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("moves an integer-like restriction as written when not respelling", () => {
    expect(
      orderIntegerLikeRestrictionsLast({
        entries: Object.entries({ "8080": "deny", "80": "ask", "*": "allow", other: "custom" }),
        respell: false,
      }),
    ).toEqual({
      entries: [
        ["*", "allow"],
        ["other", "custom"],
        ["80", "ask"],
        ["8080", "deny"],
      ],
      moved: ["80", "8080"],
    });
  });

  it("moves a deny written before a respelled ask after it when the respelling reaches it", () => {
    // `8080*` reaches `8080x`, which the `80*` deny decided before the move.
    expect(
      orderIntegerLikeRestrictionsLast({
        entries: [
          ["80*", "deny"],
          ["8080", "ask"],
          ["*", "allow"],
        ],
        respell: true,
      }),
    ).toEqual({
      entries: [
        ["*", "allow"],
        ["8080*", "ask"],
        ["80*", "deny"],
      ],
      moved: ["8080"],
    });
  });

  it("keeps a __proto__ pattern in the all-tools key", () => {
    const allTools = JSON.parse('{"__proto__": "deny", "*": "allow"}');
    const result = orderLastMatchPermission({
      sharedPermission: { "*": allTools },
      toolTarget: "opencode",
    });

    expect(Object.entries(result["*"] ?? {})).toEqual([
      ["*", "allow"],
      ["__proto__", "deny"],
    ]);
  });
});
