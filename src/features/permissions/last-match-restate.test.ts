import { describe, expect, it, vi } from "vite-plus/test";

import {
  orderIntegerLikeRestrictionsLast,
  restateAllToolsRestrictionsLast,
} from "./last-match-restate.js";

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
