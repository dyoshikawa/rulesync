import { describe, expect, it, vi } from "vite-plus/test";

import {
  canRestrictActionOnlyKey,
  collapseActionOnlyPermission,
} from "./opencode-family-action-only.js";

describe("canRestrictActionOnlyKey", () => {
  it.each([
    // todowrite and question are checked against `*` only.
    ["todowrite", "*", true],
    ["todowrite", "**", true],
    ["todowrite", "?", true],
    ["todowrite", ".env", false],
    ["question", "src/**", false],
    // doom_loop is checked against a tool name.
    ["doom_loop", "bash", true],
    ["doom_loop", "rm *", false],
    ["doom_loop", "sudo *", false],
    ["doom_loop", "* *", true],
    ["doom_loop", "github_* *", true],
    ["doom_loop", "*.env", true],
    ["doom_loop", "github_*", true],
    ["doom_loop", ".env", false],
    ["doom_loop", "src/**", false],
    ["doom_loop", "git push *", false],
    // webfetch is checked against an http(s) URL.
    ["webfetch", "https://*", true],
    ["webfetch", "HTTP://example.com/*", true],
    ["webfetch", "http*", true],
    ["webfetch", "*.example.com/*", true],
    // A host-shaped pattern names every URL on that host.
    ["webfetch", "evil.com", true],
    ["webfetch", "evil.com/*", true],
    ["webfetch", "169.254.169.254", true],
    ["webfetch", "localhost:8080", true],
    ["webfetch", "[::1]:8080/*", true],
    ["webfetch", "//evil.com/x", true],
    ["webfetch", ".env", false],
    ["webfetch", "src/**", false],
    ["webfetch", "rm *", false],
    ["webfetch", "localhost", true],
    ["webfetch", "file:///etc/*", false],
    // websearch takes any query, and other keys any input.
    ["websearch", ".env", true],
    ["bash", ".env", true],
  ])("answers %s / %s with %s", (key, pattern, expected) => {
    expect(canRestrictActionOnlyKey({ key, pattern })).toBe(expected);
  });
});

describe("collapseActionOnlyPermission", () => {
  it("collapses a single-action key's pattern map to its strictest action with a warning", () => {
    const logger = { warn: vi.fn() };

    expect(
      collapseActionOnlyPermission({
        toolName: "Kilo",
        category: "webfetch",
        value: { "*": "allow", "https://private.example/*": "deny" },
        logger: logger as any,
      }),
    ).toBe("deny");
    expect(logger.warn).toHaveBeenCalledWith(
      `Kilo's "webfetch" permission accepts only a single action. Collapsed its pattern rules to "deny" using deny > ask > allow precedence.`,
    );
  });

  it("writes a catch-all-only map as its action without a warning", () => {
    const logger = { warn: vi.fn() };

    expect(
      collapseActionOnlyPermission({
        toolName: "OpenCode",
        category: "todowrite",
        value: { "*": "allow" },
        logger: logger as any,
      }),
    ).toBe("allow");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("collapses an empty map to deny", () => {
    expect(
      collapseActionOnlyPermission({ toolName: "OpenCode", category: "question", value: {} }),
    ).toBe("deny");
  });

  it("leaves other keys and bare actions alone", () => {
    const rules = { "*": "allow" as const, "rm *": "deny" as const };

    expect(collapseActionOnlyPermission({ toolName: "Kilo", category: "bash", value: rules })).toBe(
      rules,
    );
    expect(
      collapseActionOnlyPermission({ toolName: "Kilo", category: "webfetch", value: "ask" }),
    ).toBe("ask");
  });
});
