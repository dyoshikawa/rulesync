import { describe, expect, it, vi } from "vite-plus/test";

import {
  orderIntegerLikeRestrictionsLast,
  restateAllToolsRestrictionsLast,
} from "./last-match-restate.js";

describe("restateAllToolsRestrictionsLast with wildcard keys", () => {
  const keysOf = (result: Record<string, unknown>) => Object.keys(result);

  it("writes a wildcard key before the keys it matches, so its allow cannot override their deny", () => {
    const logger = { warn: vi.fn() };
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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

  it("keeps the given order of keys that only partly overlap, restating the earlier one's rules into the later one", () => {
    const result = restateAllToolsRestrictionsLast({
      sharedPermission: {
        "github_*": { "*": "deny" },
        "*_read": { "*": "allow" },
      },
      toolTarget: "opencodev1",
    });

    expect(keysOf(result)).toEqual(["github_*", "*_read"]);
    expect(result["*_read"]).toEqual({ "*": "deny" });
  });

  it("keeps the all-tools catch-all a default the later keys override", () => {
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
      sharedPermission: { "web*": { "*": "deny" }, webfetch: { "*": "allow" } },
      toolTarget: "opencodev1",
      actionOnlyKeys: new Set(["webfetch"]),
    });

    expect(result.webfetch).toEqual({ "*": "deny" });
  });
});

describe("restateAllToolsRestrictionsLast", () => {
  it("puts all-tools denies after catch-all allows on last-match-wins tools", () => {
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    restateAllToolsRestrictionsLast({
      sharedPermission: { "*": { "*": "allow", ".env": "ask", "secret/**": "deny" } },
      toolTarget: "opencode",
      logger: logger as any,
    });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("keeps an overriding all-tools key in its authored order without a warning", () => {
    const logger = { warn: vi.fn() };
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
      sharedPermission: { "*": { ".env": "deny" }, read: { "*": "allow" } },
      overridePermission: { "*": { ".env": "ask" } },
      toolTarget: "opencode",
    });

    expect(result.read).toEqual({ "*": "allow", ".env": "deny" });
  });

  it("restates a `*` ask as a deny where the `*` key's own catch-all denies it", () => {
    type Rules = Record<string, "allow" | "ask" | "deny">;
    const restate = ({ override, shared }: { override?: Rules | "deny"; shared?: Rules }) =>
      restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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

  it("writes an override `*` key first without restating a catch-all allow", () => {
    const logger = { warn: vi.fn() };
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
      sharedPermission: structuredClone(sharedPermission) as any,
      toolTarget: "opencode",
      logger: logger as any,
    });

    expect(result).toEqual(sharedPermission);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("leaves integer-like keys to the caller when the output is an ordered array", () => {
    const logger = { warn: vi.fn() };
    const result = restateAllToolsRestrictionsLast({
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
    const result = restateAllToolsRestrictionsLast({
      sharedPermission: { "*": allTools },
      toolTarget: "opencode",
    });

    expect(Object.entries(result["*"] ?? {})).toEqual([
      ["*", "allow"],
      ["__proto__", "deny"],
    ]);
  });
});
