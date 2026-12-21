import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { baseUrlImportRefusal, isImportableBaseUrl } from "./import-url-guard.js";

// Assembled so the secret scanner does not take the fixtures for real URLs.
const withUserInfo = (userInfo: string, at = "@") => `https://${userInfo}${at}h.example.com/v1`;

describe("baseUrlImportRefusal", () => {
  it.each([
    "https://h.example.com/v1",
    "http://127.0.0.1:5678/v1/",
    "https://h.example.com/openai/deployments/d?api-version=2024-10-21",
    "https://h.example.com/v1?api-version=2025-04-01-preview&api-key=${AZ_KEY}",
    "https://h.example.com/v1?key=${GATEWAY_KEY}",
  ])("imports %s", (url) => {
    expect(baseUrlImportRefusal({ baseUrl: url })).toBeUndefined();
  });

  it.each([
    withUserInfo(["svc", "LITERAL"].join(":")),
    withUserInfo("LITERAL"),
    withUserInfo("LITERAL", "\uFF20"),
    `https:\\\\${["svc", "LITERAL"].join(":")}@h.example.com/v1`,
  ])("refuses user information in %s", (url) => {
    expect(baseUrlImportRefusal({ baseUrl: url })).toEqual({
      reason: "with user information, which may hold a key",
      queryString: false,
    });
  });

  it.each(["https://h.example.com/v1%3Fkey=LITERAL", "https://h.example.com/v1%23LITERAL"])(
    "refuses a percent-encoded ? or # in the path of %s",
    (url) => {
      expect(baseUrlImportRefusal({ baseUrl: url })?.reason).toContain("percent-encoded");
    },
  );

  it.each([
    "https://h.example.com/v1?api_key=LITERAL",
    "https://h.example.com/v1?api-version=LITERAL",
    "https://h.example.com/v1?api-version=2024-10-21;key=LITERAL",
    "https://h.example.com/v1?LITERAL",
    "https://h.example.com/v1#key=LITERAL",
    "https://h.example.com/me@x/v1?key=${KEY}",
  ])("refuses what follows the path of %s", (url) => {
    const refusal = baseUrlImportRefusal({ baseUrl: url });
    expect(refusal?.queryString).toBe(true);
    expect(refusal?.reason).toContain("that Rulesync does not import, since it may hold a key");
  });

  it("checks user information in baseUrl and the rest of the URL in api", () => {
    expect(
      baseUrlImportRefusal({
        baseUrl: "https://h.example.com/v1beta/models/a?b:generateContent",
        api: "https://h.example.com/v1beta",
      }),
    ).toBeUndefined();
  });
});

describe("isImportableBaseUrl", () => {
  it("warns without the URL when it refuses one", () => {
    const logger = createMockLogger();

    expect(
      isImportableBaseUrl({
        label: "Pi models",
        providerId: "corp",
        field: "baseUrl",
        baseUrl: "https://h.example.com/v1?api_key=LITERAL",
        logger,
      }),
    ).toBe(false);

    const [message] = logger.warn.mock.calls.map(([warning]) => String(warning));
    expect(message).toContain(
      'Pi models: provider "corp" has a base URL (`baseUrl`) with a query string',
    );
    expect(message).toContain("so it is not imported");
    expect(message).toContain("(generate accepts any query string there)");
    expect(message).not.toMatch(/LITERAL|h\.example\.com/);
  });

  it("accepts a plain base URL without a warning", () => {
    const logger = createMockLogger();

    expect(
      isImportableBaseUrl({
        label: "Pi models",
        providerId: "local",
        field: "baseUrl",
        baseUrl: "http://localhost:11434/v1",
        logger,
      }),
    ).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
