import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import {
  baseUrlImportRefusal,
  defaultUnlessSkipped,
  isImportableBaseUrl,
  urlRestImportRefusal,
} from "./import-url-guard.js";

// Assembled so the secret scanner does not take the fixtures for real URLs.
const credentials = ["svc", "LITERAL"].join(":");
const withUserInfo = (userInfo: string, at = "@") => `https://${userInfo}${at}h.example.com/v1`;
const opencodeReference = { pattern: /^\{env:[A-Za-z_][A-Za-z0-9_]*\}$/, form: "{env:VAR}" };

describe("baseUrlImportRefusal", () => {
  it.each([
    "https://h.example.com/v1",
    "http://127.0.0.1:5678/v1/",
    "localhost:11434",
    "http://[::1]:11434/v1",
    "[::1]:11434",
    "https://${GATEWAY_HOST}/v1",
    "https://{env:GATEWAY_HOST}/v1",
    "${GATEWAY_URL}",
    "$GATEWAY_URL",
    "https://h.example.com/openai/deployments/d?api-version=2024-10-21",
    "https://h.example.com/v1?api-version=2025-04-01-preview&api-key=${AZ_KEY}",
    "https://h.example.com/v1?key=${GATEWAY_KEY}",
    "https://h.example.com/gateway/v1/accounts/a1/providers/openai",
    "https://h.example.com/v1/deployments/my%20model",
    "https://h.example.com/v1/%2540scope",
    "${GATEWAY_URL}/v1",
    "{env:GATEWAY_URL}/v1",
    "https://h.example.com/v1//models",
    "https://h.example.com/a//me@x/v1",
    "https://h.example.com/a:/me@x/v1",
    "https://h.example.com/v1/a&b/c=d",
    "https://h.example.com/v1?",
    "https://h.example.com/v1?API-Version=2024-10-21",
  ])("imports %j", (url) => {
    expect(baseUrlImportRefusal({ baseUrl: url })).toBeUndefined();
  });

  it.each([
    withUserInfo(credentials),
    withUserInfo("LITERAL"),
    withUserInfo("LITERAL", "\uFF20"),
    `https:\\\\${credentials}@h.example.com/v1`,
    // Scheme-relative, without a scheme, and percent-encoded (once and twice).
    `//${credentials}@h.example.com/v1`,
    `${credentials}@h.example.com/v1`,
    "https://svc%3ALITERAL%40h.example.com/v1",
    "https://svc%253ALITERAL%2540h.example.com/v1",
    "https://svc%25%34%30h.example.com/v1",
    // A backslash ends a WHATWG host, but not the authority Python's URL
    // parser reads, where `CORP\svc:LITERAL` is the user information.
    `https://CORP\\${credentials}@h.example.com/v1`,
    `https:\\\\CORP\\${credentials}@h.example.com\\v1`,
    `https:/\\CORP\\${credentials}@h.example.com/v1`,
    `CORP\\${credentials}@h.example.com/v1`,
  ])("refuses user information in %s", (url) => {
    expect(baseUrlImportRefusal({ baseUrl: url })).toEqual({
      reason: "with user information, which may hold a key",
      queryString: false,
    });
  });

  it.each([
    // Stripped by URL parsers before they read the URL, as they are here.
    `https:/\t/CORP\\${credentials}@h.example.com/v1`,
    `https:/\r\n/CORP\\${credentials}@h.example.com/v1`,
    `${["ht", "tps"].join("\t")}://CORP\\${credentials}@h.example.com/v1`,
    ` https://CORP\\${credentials}@h.example.com/v1`,
    `\u0001https://CORP\\${credentials}@h.example.com/v1`,
    // A variable that stands for the scheme, or for part of it.
    `{env:SCHEME}://${credentials}@h.example.com/v1`,
    `\${SCHEME}://${credentials}@h.example.com/v1`,
    `http\${S}://${credentials}@h.example.com/v1`,
    `$SCHEME://${credentials}@h.example.com/v1`,
    // One slash, or three, after a scheme that is a variable or not at the start.
    `{env:SCHEME}:/${credentials}@h.example.com/v1`,
    `\${SCHEME}:\\${credentials}@h.example.com/v1`,
    `{env:SCHEME}:///${credentials}@h.example.com/v1`,
    `\u00A0https:/${credentials}@h.example.com/v1`,
    `\uFEFF\u2003https:/${credentials}@h.example.com/v1`,
    // A `:/` in the variable, before the one that starts the authority.
    `{file:/run/scheme}://${credentials}@h.example.com/v1`,
    `\${SCHEME:-/x:/y}://${credentials}@h.example.com/v1`,
    `{file:C:\\x\\s}://${credentials}@h.example.com/v1`,
    `x:/y//${credentials}@h.example.com/v1`,
  ])("refuses user information behind what a URL parser strips or a variable in %j", (url) => {
    expect(baseUrlImportRefusal({ baseUrl: url })).toEqual({
      reason: "with user information, which may hold a key",
      queryString: false,
    });
  });

  it.each([
    "https://h.example.com/v1%3Fkey=LITERAL",
    "https://h.example.com/v1%23LITERAL",
    "https://h.example.com/v1%253Fkey=LITERAL",
    "https://h.example.com/v1%2523LITERAL",
    "https://h.example.com/v1%3Bkey=LITERAL",
    "https://h.example.com/v1;api_key=LITERAL",
    "https://h.example.com/v1%25%33Fkey=LITERAL",
    "https://h.example.com/v1%25%32%33LITERAL",
    // A URL parser strips the tab or line break and reads `%3F`.
    "https://h.example.com/v1%3\tFkey=LITERAL",
    "https://h.example.com/v1%\r\n3Bkey=LITERAL",
    // A parameter without a `?` before it, as written and encoded.
    "https://h.example.com/v1&api_key=LITERAL",
    "https://h.example.com/v1&=LITERAL",
    "https://h.example.com/v1%26api_key%3DLITERAL",
    // Still encoded after every round the screen decodes.
    `https://h.example.com/v1%${"25".repeat(8)}3Fk=LITERAL`,
  ])("refuses a ; or a percent-encoded ?, # or ; in the path of %s", (url) => {
    expect(baseUrlImportRefusal({ baseUrl: url })).toEqual({
      reason: expect.stringContaining(
        'with a ";", an "&name=value", or a "?", "#" or ";" percent-encoded',
      ),
      queryString: false,
    });
  });

  it.each([
    "https://h.example.com/v1?api_key=LITERAL",
    "https://h.example.com/v1?api-version=LITERAL",
    "https://h.example.com/v1?API-VERSION=LITERAL",
    "https://h.example.com/v1?API-KEY=2024-10-21",
    "https://h.example.com/v1?api-version=latest",
    "https://h.example.com/v1?&",
    "https://h.example.com/v1?api-version=2024-10-21;key=LITERAL",
    "https://h.example.com/v1?LITERAL",
    "https://h.example.com/v1#key=LITERAL",
    "https://h.example.com/me@x/v1?key=${KEY}",
  ])("refuses what follows the path of %s", (url) => {
    const refusal = baseUrlImportRefusal({ baseUrl: url });
    expect(refusal?.queryString).toBe(true);
    expect(refusal?.reason).toContain("that Rulesync does not import, since it may hold a key");
  });

  it("takes a query value in the tool's own reference form only when told to", () => {
    const url = "https://h.example.com/v1?key={env:GATEWAY_KEY}";

    expect(baseUrlImportRefusal({ baseUrl: url })?.reason).toContain(
      "whose value is a `${VAR}` reference",
    );
    expect(
      baseUrlImportRefusal({ baseUrl: url, toolEnvReference: opencodeReference }),
    ).toBeUndefined();
    expect(
      baseUrlImportRefusal({
        baseUrl: "https://h.example.com/v1?key={env:GATEWAY_KEY}x",
        toolEnvReference: opencodeReference,
      })?.reason,
    ).toContain("whose value is a `${VAR}` or `{env:VAR}` reference");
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

describe("urlRestImportRefusal", () => {
  it.each(["/models", "/v1/models", "/models?key=${KEY}", "/me@x/models"])(
    "imports the path %s",
    (path) => {
      expect(urlRestImportRefusal({ url: path })).toBeUndefined();
    },
  );

  it.each([
    "/models?api_key=LITERAL",
    "/models#LITERAL",
    "/models%3Fk=LITERAL",
    "/models;api_key=LITERAL",
    "/me@x/models?key=${KEY}",
    "/me%40x/models?key=${KEY}",
    "/models%25%33Fk=LITERAL",
  ])("refuses the path %s", (path) => {
    expect(urlRestImportRefusal({ url: path })?.reason).toContain("may hold a key");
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
    expect(message).toContain("so the provider is skipped: it is not imported or converted");
    expect(message).toContain("then removes it");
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

describe("defaultUnlessSkipped", () => {
  it("drops, with a warning, a default that names a skipped provider", () => {
    const logger = createMockLogger();
    const skippedProviderIds = new Set<string>();
    isImportableBaseUrl({
      label: "Pi models",
      providerId: "corp",
      field: "baseUrl",
      baseUrl: "https://h.example.com/v1?api_key=LITERAL",
      skippedProviderIds,
    });

    expect(
      defaultUnlessSkipped({
        label: "Pi models",
        defaultValue: { provider: "corp", model: "m1" },
        skippedProviderIds,
        logger,
      }),
    ).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      'Pi models: the default model names provider "corp", which is skipped for its base URL, so the default is not imported or converted either.',
    );
  });

  it("keeps a default that names another provider", () => {
    const logger = createMockLogger();

    expect(
      defaultUnlessSkipped({
        label: "Pi models",
        defaultValue: { provider: "local", model: "m1" },
        skippedProviderIds: new Set(["corp"]),
        logger,
      }),
    ).toEqual({ provider: "local", model: "m1" });
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
