import { describe, expect, it } from "vite-plus/test";

import { quoteUrlForLog, redactUrlForLog } from "./url-for-log.js";

describe("redactUrlForLog", () => {
  it("should leave a URL without credentials, query or fragment as it is", () => {
    expect(redactUrlForLog("https://example.com/mcp")).toBe("https://example.com/mcp");
  });

  it("should show the parsed host with its port", () => {
    expect(redactUrlForLog("https://Example.com:8443/mcp")).toBe("https://example.com:8443/mcp");
  });

  it.each([
    ["a user name and password", "https://user:PASSWORD-SECRET@example.com/mcp"],
    ["a user name only", "https://SECRET@example.com/mcp"],
    ["a '/' in the password", "https://user:SECRET/PART@example.com/mcp"],
    // Parsed as host "user" and port 1234, with the rest of the password as the path.
    ["digits and a '/' in the password", "https://user:1234/SECRET@example.com/mcp"],
    ["an '@' in the password", "https://user:PASSWORD-SECRET@PART@example.com/mcp"],
    [
      "a percent-encoded ':' in the user information",
      "https://user%3APASSWORD-SECRET@example.com/mcp",
    ],
    ["a percent-encoded '@' in the password", "https://user:PASSWORD%40SECRET@example.com/mcp"],
    ["a fullwidth '@'", "https://user:PASSWORD-SECRET\uFF20example.com/mcp"],
    ["a small '@'", "https://user:PASSWORD-SECRET\uFE6Bexample.com/mcp"],
    // The URL does not parse: the parser reads `SECRET%40example.com` as a port.
    ["a percent-encoded '@' as the separator", "https://user:SECRET%40example.com/mcp"],
    [
      "a percent-encoded '@' in the password and as the separator",
      "https://user:PART%40SECRET%40example.com/mcp",
    ],
    [
      "a literal '@' in the user name and a percent-encoded '@' as the separator",
      "https://user@corp.example:SECRET%40example.com/mcp",
    ],
    [
      "a fullwidth '@' in the user name and a percent-encoded '@' as the separator",
      "https://user\uFF20corp.example:SECRET%40example.com/mcp",
    ],
  ])("should hide user information with %s", (_label, url) => {
    const redacted = redactUrlForLog(url);

    expect(redacted).toBe("https://***@example.com/mcp");
    expect(redacted).not.toContain("user");
    expect(redacted).not.toContain("SECRET");
    expect(redacted).not.toContain("PART");
  });

  it.each([
    // Parsed as host "user" and port 12, with the rest as the query string.
    ["a '?' in the password", "https://user:12?SECRET@example.com/mcp"],
    ["a '#' in the password", "https://user:SECRET#PART@example.com/mcp"],
    ["an '@' in the query string", "https://example.com/mcp?email=a@b.com&key=SECRET"],
    ["an '@' in a ';'-separated query string", "https://example.com/mcp?u=a@b;key=SECRET"],
    ["an '@' in the fragment", "https://example.com/hook#a@b&token=SECRET"],
  ])(
    "should show nothing after the scheme when a '?' or '#' comes before the last '@': %s",
    (_label, url) => {
      const redacted = redactUrlForLog(url);

      expect(redacted).toBe("https://***…");
      expect(redacted).not.toContain("SECRET");
      expect(redacted).not.toContain("PART");
    },
  );

  it.each([
    ["a query string", "https://user:SECRET%40example.com?key=SECRET", "https://***@example.com?…"],
    ["a fragment", "https://user:SECRET%40example.com#SECRET", "https://***@example.com"],
    // As with `@`, nothing follows the scheme when the last `%40` comes after a `?`.
    [
      "a '%40' in the query string",
      "https://user:SECRET%40example.com/mcp?email=me%40example.com",
      "https://***…",
    ],
    // As with `@`, a `%40` in the path hides the host and the path before it.
    [
      "a '%40' in the path",
      "https://user:SECRET%40example.com/users/%40me/mcp",
      "https://***@me/mcp",
    ],
    ["no scheme", "user:SECRET%40example.com/mcp", "***@example.com/mcp"],
    [
      "a literal '@' in the user name and a query string",
      "https://me@corp.example:SECRET%40example.com/mcp?key=SECRET",
      "https://***@example.com/mcp?…",
    ],
  ])(
    "should hide user information before a percent-encoded '@' followed by %s",
    (_label, url, expected) => {
      const redacted = redactUrlForLog(url);

      expect(redacted).toBe(expected);
      expect(redacted).not.toContain("SECRET");
    },
  );

  it("should keep a percent-encoded '@' in the path of a URL that parses", () => {
    expect(redactUrlForLog("https://example.com/users/%40me/mcp")).toBe(
      "https://example.com/users/%40me/mcp",
    );
    expect(redactUrlForLog("https://me@example.com/users/%40me/mcp")).toBe(
      "https://***@example.com/users/%40me/mcp",
    );
  });

  it.each([
    ["file:///home/me%40work/repo", "file:///home/me%40work/repo"],
    ["file:///home/me@work/repo", "file:///home/me@work/repo"],
    ["file:///home/me@work/repo?token=SECRET#SECRET", "file:///home/me@work/repo?…"],
  ])("should keep an '@' in the path of a file URL without an authority: %s", (url, expected) => {
    expect(redactUrlForLog(url)).toBe(expected);
  });

  it("should take a percent-encoded '@' in a URL without an authority for a separator", () => {
    // `mailto:me%40example.com` has the shape of `user:SECRET%40example.com`.
    expect(redactUrlForLog("mailto:me%40example.com")).toBe("***@example.com");
  });

  it("should keep the host of an IPv6 address after user information", () => {
    expect(redactUrlForLog("http://user:PASSWORD-SECRET@[::1]:3000/mcp?k=SECRET")).toBe(
      "http://***@[::1]:3000/mcp?…",
    );
  });

  it("should keep the '//' of a scheme-relative URL with user information", () => {
    expect(redactUrlForLog("//user:PASSWORD-SECRET@example.com/mcp?key=SECRET")).toBe(
      "//***@example.com/mcp?…",
    );
  });

  it("should keep an uppercase scheme with user information as written", () => {
    expect(redactUrlForLog("HTTPS://USER:PASSWORD-SECRET@EXAMPLE.COM/mcp")).toBe(
      "HTTPS://***@EXAMPLE.COM/mcp",
    );
  });

  it("should hide what follows an '@' in the path up to that '@'", () => {
    expect(redactUrlForLog("https://example.com/users/@me/mcp?key=SECRET")).toBe(
      "https://***@me/mcp?…",
    );
  });

  it("should cut the query and fragment after user information", () => {
    expect(redactUrlForLog("https://user:PASSWORD-SECRET@example.com/mcp?key=SECRET#SECRET")).toBe(
      "https://***@example.com/mcp?…",
    );
  });

  it("should replace a query string such as ?key= with ?…", () => {
    expect(redactUrlForLog("https://example.com/mcp?key=SECRET")).toBe("https://example.com/mcp?…");
  });

  it("should drop an empty query string", () => {
    expect(redactUrlForLog("https://example.com/mcp?")).toBe("https://example.com/mcp");
    expect(redactUrlForLog("https://example.com/mcp?#SECRET")).toBe("https://example.com/mcp");
  });

  it("should drop the fragment", () => {
    expect(redactUrlForLog("https://example.com/mcp#token=SECRET")).toBe("https://example.com/mcp");
    expect(redactUrlForLog("https://example.com/mcp?token=SECRET#SECRET")).toBe(
      "https://example.com/mcp?…",
    );
  });

  it("should cut a URL that does not parse at its first '?' or '#'", () => {
    expect(redactUrlForLog("example.com/mcp?token=SECRET")).toBe("example.com/mcp?…");
    expect(redactUrlForLog("example.com/mcp#SECRET")).toBe("example.com/mcp");
    expect(redactUrlForLog("https://not a host/mcp?token=SECRET")).toBe("https://not a host/mcp?…");
  });

  it("should hide user information in a URL that does not parse", () => {
    expect(redactUrlForLog("user:PASSWORD-SECRET@example.com/mcp?token=SECRET")).toBe(
      "***@example.com/mcp?…",
    );
    expect(redactUrlForLog("https://user:PASSWORD-SECRET@not a url/mcp?key=SECRET#SECRET")).toBe(
      "https://***@not a url/mcp?…",
    );
  });

  it("should cut a URL without a host at its first '?' or '#'", () => {
    expect(redactUrlForLog("file:///srv/mcp?token=SECRET")).toBe("file:///srv/mcp?…");
  });

  it("should strip control characters", () => {
    expect(redactUrlForLog("https://example.com/m\u009bcp\u202e")).toBe("https://example.com/mcp");
    expect(redactUrlForLog("https://user:SECRET\u001b@example.com/\n[warn] forged")).toBe(
      "https://***@example.com/[warn] forged",
    );
    expect(redactUrlForLog("bad\u001b[31m url?token=SECRET")).toBe("bad[31m url?…");
  });
});

describe("quoteUrlForLog", () => {
  it("should JSON-quote the redacted URL", () => {
    expect(quoteUrlForLog("https://user:PASSWORD-SECRET@example.com/mcp?key=SECRET")).toBe(
      `"https://***@example.com/mcp?…"`,
    );
  });

  it("should cut a long URL", () => {
    const quoted = quoteUrlForLog(`https://example.com/${"a".repeat(1_000_000)}?key=SECRET`);

    expect(quoted).toBe(`"https://example.com/${"a".repeat(180)}…(truncated)"`);
  });

  it("should hide user information before a percent-encoded '@'", () => {
    expect(quoteUrlForLog("https://user:SECRET%40example.com/mcp?key=SECRET")).toBe(
      `"https://***@example.com/mcp?…"`,
    );
  });

  it("should leave no control character to escape inside the quotes", () => {
    expect(quoteUrlForLog("https://example.com/\u001b[2Jmcp")).toBe(`"https://example.com/[2Jmcp"`);
  });
});
