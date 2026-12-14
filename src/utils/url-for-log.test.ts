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
    ["a '?' in the password", "https://user:12?SECRET@example.com/mcp"],
    ["a '#' in the password", "https://user:SECRET#PART@example.com/mcp"],
    ["an '@' in the password", "https://user:PASSWORD-SECRET@PART@example.com/mcp"],
  ])("should hide user information with %s", (_label, url) => {
    const redacted = redactUrlForLog(url);

    expect(redacted).toBe("https://***@example.com/mcp");
    expect(redacted).not.toContain("user");
    expect(redacted).not.toContain("SECRET");
    expect(redacted).not.toContain("PART");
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
    expect(redactUrlForLog("https://example.com/m\u009bcp‮")).toBe("https://example.com/mcp");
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

  it("should leave no control character to escape inside the quotes", () => {
    expect(quoteUrlForLog("https://example.com/\u001b[2Jmcp")).toBe(`"https://example.com/[2Jmcp"`);
  });
});
