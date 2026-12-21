import { createHash } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger, getErrorChainText, getLoggedText } from "../test-utils/mock-logger.js";
import {
  ALLOWED_NPM_TOKEN_ENV_NAMES_HINT,
  buildPackumentUrl,
  fetchPackument,
  fetchTarball,
  getPackumentVersionDist,
  isTrustedNpmRegistry,
  logNpmAuthHints,
  NpmClientError,
  resolveNpmToken,
  resolvePackumentVersion,
  shasumToSri,
  validateNpmPackageName,
  validateNpmRegistryUrl,
  verifyTarballIntegrity,
} from "./npm-client.js";
import { registryForLockfile } from "./npm-sources-lock.js";

// Obviously-fake placeholder token for tests (never a real credential).
const FAKE_TOKEN = "npm-test-token-placeholder";

const logger = createMockLogger();

function mockFetchResponse(params: {
  ok?: boolean;
  status?: number;
  json?: unknown;
  body?: Buffer;
  contentLength?: string;
}): Response {
  const { ok = true, status = 200, json, body, contentLength } = params;
  return {
    ok,
    status,
    headers: new Headers(contentLength !== undefined ? { "content-length": contentLength } : {}),
    json: async () => json,
    arrayBuffer: async () =>
      body
        ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
        : new ArrayBuffer(0),
  } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("validateNpmPackageName", () => {
  it("accepts unscoped and scoped names", () => {
    expect(() => validateNpmPackageName("my-skill-package")).not.toThrow();
    expect(() => validateNpmPackageName("@acme/skills")).not.toThrow();
    expect(() => validateNpmPackageName("pkg.name_with~chars")).not.toThrow();
  });

  it("rejects names that could inject URL paths", () => {
    expect(() => validateNpmPackageName("../evil")).toThrow(NpmClientError);
    expect(() => validateNpmPackageName("a/b/c")).toThrow(NpmClientError);
    expect(() => validateNpmPackageName("name?query")).toThrow(NpmClientError);
    expect(() => validateNpmPackageName("name#hash")).toThrow(NpmClientError);
    expect(() => validateNpmPackageName(".hidden")).toThrow(NpmClientError);
    expect(() => validateNpmPackageName("")).toThrow(NpmClientError);
    expect(() => validateNpmPackageName("a".repeat(215))).toThrow(NpmClientError);
  });
});

describe("validateNpmRegistryUrl", () => {
  it("accepts https URLs", () => {
    expect(() => validateNpmRegistryUrl("https://registry.npmjs.org")).not.toThrow();
    expect(() =>
      validateNpmRegistryUrl("https://acme.jfrog.io/artifactory/api/npm/npm-local/"),
    ).not.toThrow();
  });

  it("warns on http URLs", () => {
    validateNpmRegistryUrl("http://internal-registry.example.com", { logger });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("unencrypted"));
  });

  it("rejects non-http(s) URLs and control characters", () => {
    expect(() => validateNpmRegistryUrl("ftp://registry.example.com")).toThrow(NpmClientError);
    expect(() => validateNpmRegistryUrl("https://evil.example.com/\n")).toThrow(NpmClientError);
  });
});

describe("resolveNpmToken", () => {
  const defaultRegistry = "https://registry.npmjs.org";
  const customRegistry = "https://npm.acme.example/api/npm/";

  it.each(["ACME_NPM_TOKEN", "NODE_AUTH_TOKEN"])("reads tokenEnv %s", (tokenEnv) => {
    vi.stubEnv(tokenEnv, FAKE_TOKEN);
    expect(resolveNpmToken({ tokenEnv, registryUrl: defaultRegistry })).toBe(FAKE_TOKEN);
  });

  it.each(["ACME_NPM_TOKEN", "NODE_AUTH_TOKEN"])("throws when %s is unset", (tokenEnv) => {
    vi.stubEnv(tokenEnv, "");
    expect(() => resolveNpmToken({ tokenEnv, registryUrl: defaultRegistry })).toThrow(
      `Environment variable "${tokenEnv}" (from tokenEnv) is not set`,
    );
  });

  it.each([
    "GITHUB_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
    "MY_REGISTRY_TOKEN",
    "npm_token",
    "NPM_TOKENS",
    "ACME_NODE_AUTH_TOKEN",
    "NODE_AUTH_TOKENS",
    "node_auth_token",
  ])("refuses tokenEnv %j, which is not an NPM_TOKEN variable", (tokenEnv) => {
    vi.stubEnv(tokenEnv, FAKE_TOKEN);
    expect(() => resolveNpmToken({ tokenEnv, registryUrl: defaultRegistry })).toThrow(
      `tokenEnv "${tokenEnv}" is not allowed. ${ALLOWED_NPM_TOKEN_ENV_NAMES_HINT}`,
    );
  });

  it("falls back to NPM_TOKEN when tokenEnv is not set", () => {
    vi.stubEnv("NPM_TOKEN", FAKE_TOKEN);
    expect(resolveNpmToken({ registryUrl: defaultRegistry })).toBe(FAKE_TOKEN);
  });

  it("returns undefined when no token variable is set", () => {
    vi.stubEnv("NPM_TOKEN", "");
    expect(resolveNpmToken({ registryUrl: defaultRegistry })).toBeUndefined();
  });

  it("does not send the NPM_TOKEN fallback to an untrusted registry", () => {
    vi.stubEnv("NPM_TOKEN", FAKE_TOKEN);
    vi.stubEnv("RULESYNC_NPM_TRUSTED_REGISTRIES", "");
    const warnLogger = createMockLogger();
    expect(resolveNpmToken({ registryUrl: customRegistry, logger: warnLogger })).toBeUndefined();
    expect(warnLogger.warn).toHaveBeenCalledWith(expect.stringContaining("not trusted"));
    expect(warnLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining(FAKE_TOKEN));
  });

  it("warns about a trusted entry without a scheme instead of dropping it silently", () => {
    vi.stubEnv("NPM_TOKEN", FAKE_TOKEN);
    vi.stubEnv("RULESYNC_NPM_TRUSTED_REGISTRIES", "npm.acme.example");
    const warnLogger = createMockLogger();
    expect(resolveNpmToken({ registryUrl: customRegistry, logger: warnLogger })).toBeUndefined();
    expect(warnLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Ignoring RULESYNC_NPM_TRUSTED_REGISTRIES entry "npm.acme.example"'),
    );
  });

  it.each(["NPM_TOKEN", "NODE_AUTH_TOKEN"])("refuses %s for an untrusted registry", (tokenEnv) => {
    vi.stubEnv(tokenEnv, FAKE_TOKEN);
    vi.stubEnv("RULESYNC_NPM_TRUSTED_REGISTRIES", "");
    expect(() => resolveNpmToken({ tokenEnv, registryUrl: "https://attacker.example" })).toThrow(
      /not trusted/,
    );
  });

  it("treats a lookalike of the default registry as untrusted", () => {
    vi.stubEnv("NPM_TOKEN", FAKE_TOKEN);
    vi.stubEnv("RULESYNC_NPM_TRUSTED_REGISTRIES", "");
    expect(resolveNpmToken({ registryUrl: "http://registry.npmjs.org" })).toBeUndefined();
    expect(resolveNpmToken({ registryUrl: "https://registry.npmjs.org.evil.example" })).toBe(
      undefined,
    );
  });

  it("sends the token to a registry whose origin the environment trusts", () => {
    vi.stubEnv("ACME_NPM_TOKEN", FAKE_TOKEN);
    vi.stubEnv(
      "RULESYNC_NPM_TRUSTED_REGISTRIES",
      " https://other.example , https://npm.acme.example/ignored/path",
    );
    expect(resolveNpmToken({ tokenEnv: "ACME_NPM_TOKEN", registryUrl: customRegistry })).toBe(
      FAKE_TOKEN,
    );
  });
});

describe("isTrustedNpmRegistry", () => {
  it("ignores malformed trusted entries", () => {
    expect(
      isTrustedNpmRegistry("https://npm.acme.example", {
        RULESYNC_NPM_TRUSTED_REGISTRIES: "not a url,,",
      }),
    ).toBe(false);
  });

  it("warns about each trusted entry that has no origin", () => {
    const warnLogger = createMockLogger();
    expect(
      isTrustedNpmRegistry(
        "https://npm.acme.example",
        {
          RULESYNC_NPM_TRUSTED_REGISTRIES:
            "npm.acme.example, npm.acme.example:8080 ,, https://npm.acme.example",
        },
        warnLogger,
      ),
    ).toBe(true);
    expect(warnLogger.warn).toHaveBeenCalledTimes(2);
    expect(warnLogger.warn).toHaveBeenCalledWith(expect.stringContaining('"npm.acme.example"'));
    expect(warnLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('"npm.acme.example:8080"'),
    );
  });

  it("does not trust an entry whose origin is opaque", () => {
    expect(
      isTrustedNpmRegistry("custom:registry", {
        RULESYNC_NPM_TRUSTED_REGISTRIES: "other:entry",
      }),
    ).toBe(false);
  });
});

describe("buildPackumentUrl", () => {
  it("encodes the scoped package slash and preserves registry paths", () => {
    expect(
      buildPackumentUrl({
        registryUrl: "https://acme.jfrog.io/artifactory/api/npm/npm-local/",
        packageName: "@acme/skills",
      }),
    ).toBe("https://acme.jfrog.io/artifactory/api/npm/npm-local/@acme%2Fskills");
    expect(
      buildPackumentUrl({ registryUrl: "https://registry.npmjs.org", packageName: "my-pkg" }),
    ).toBe("https://registry.npmjs.org/my-pkg");
  });

  it.each([
    ["https://r.example/npm?x=1", "my-pkg", "https://r.example/npm/my-pkg"],
    ["https://r.example/npm/?x=1", "my-pkg", "https://r.example/npm/my-pkg"],
    ["https://r.example/npm#top", "my-pkg", "https://r.example/npm/my-pkg"],
    ["https://r.example/npm?x=1#top", "my-pkg", "https://r.example/npm/my-pkg"],
    ["https://r.example?x=1", "my-pkg", "https://r.example/my-pkg"],
    ["https://r.example:8443/npm?x=1", "my-pkg", "https://r.example:8443/npm/my-pkg"],
    ["https://u:p@r.example/npm?x=1", "my-pkg", "https://u:p@r.example/npm/my-pkg"],
    ["https://r.example/npm?x=1", "@acme/skills", "https://r.example/npm/@acme%2Fskills"],
  ])(
    "keeps the registry path of %s, which has a query string or a fragment",
    (registryUrl, packageName, url) => {
      expect(buildPackumentUrl({ registryUrl, packageName })).toBe(url);
    },
  );

  it.each([
    "https://registry.npmjs.org",
    "https://r.example/npm",
    "https://r.example/npm/",
    "https://r.example/npm?x=1",
    "https://r.example/npm/?x=1",
    "https://r.example/npm#top",
    "https://r.example/npm?x=1#top",
    "https://r.example:8443/a/b?x=1",
    "https://u:p@r.example/npm?x=1",
  ])("requests the path the lockfile records for %s", (registryUrl) => {
    const recorded = new URL(registryForLockfile(registryUrl)).pathname;
    const expected = `${recorded.endsWith("/") ? recorded : `${recorded}/`}pkg`;

    expect(new URL(buildPackumentUrl({ registryUrl, packageName: "pkg" })).pathname).toBe(expected);
  });

  it("rejects package names that would inject extra URL path segments", () => {
    for (const packageName of ["@acme/skills/extra", "../etc", "a/../b", "@acme/..", "a//b"]) {
      expect(() =>
        buildPackumentUrl({ registryUrl: "https://registry.npmjs.org", packageName }),
      ).toThrow(NpmClientError);
    }
  });
});

describe("fetchPackument", () => {
  it("requests the abbreviated packument with a bearer token", async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockFetchResponse({ json: { versions: {} } }));
    vi.stubGlobal("fetch", fetchMock);

    await fetchPackument({
      registryUrl: "https://registry.example.com",
      packageName: "@acme/skills",
      token: FAKE_TOKEN,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://registry.example.com/@acme%2Fskills",
      expect.objectContaining({
        headers: {
          Accept: "application/vnd.npm.install-v1+json",
          Authorization: `Bearer ${FAKE_TOKEN}`,
        },
      }),
    );
  });

  it("omits the Authorization header without a token", async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockFetchResponse({ json: {} }));
    vi.stubGlobal("fetch", fetchMock);

    await fetchPackument({ registryUrl: "https://registry.example.com", packageName: "pkg" });

    const headers = fetchMock.mock.calls[0]?.[1]?.headers;
    expect(headers).not.toHaveProperty("Authorization");
  });

  it("throws NpmClientError with the status code on HTTP errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(mockFetchResponse({ ok: false, status: 401 })),
    );

    await expect(
      fetchPackument({ registryUrl: "https://registry.example.com", packageName: "pkg" }),
    ).rejects.toMatchObject({ name: "NpmClientError", statusCode: 401 });
  });
});

describe("resolvePackumentVersion", () => {
  const packument = {
    "dist-tags": { latest: "2.0.0", beta: "3.0.0-beta.1" },
    versions: {
      "1.0.0": { dist: { tarball: "https://registry.example.com/pkg/-/pkg-1.0.0.tgz" } },
      "2.0.0": { dist: { tarball: "https://registry.example.com/pkg/-/pkg-2.0.0.tgz" } },
      "3.0.0-beta.1": { dist: { tarball: "https://registry.example.com/pkg/-/pkg-3.tgz" } },
    },
  };

  it("resolves exact versions and dist-tags", () => {
    expect(resolvePackumentVersion({ packument, packageName: "pkg", requested: "1.0.0" })).toBe(
      "1.0.0",
    );
    expect(resolvePackumentVersion({ packument, packageName: "pkg", requested: "latest" })).toBe(
      "2.0.0",
    );
    expect(resolvePackumentVersion({ packument, packageName: "pkg", requested: "beta" })).toBe(
      "3.0.0-beta.1",
    );
  });

  it("rejects semver ranges and unknown versions", () => {
    expect(() =>
      resolvePackumentVersion({ packument, packageName: "pkg", requested: "^1.0.0" }),
    ).toThrow(/semver ranges are not supported/);
    expect(() =>
      resolvePackumentVersion({ packument, packageName: "pkg", requested: "9.9.9" }),
    ).toThrow(NpmClientError);
  });
});

describe("getPackumentVersionDist", () => {
  it("throws when the dist.tarball URL is missing", () => {
    expect(() =>
      getPackumentVersionDist({
        packument: { versions: { "1.0.0": {} } },
        packageName: "pkg",
        version: "1.0.0",
      }),
    ).toThrow(/dist\.tarball/);
  });
});

describe("fetchTarball", () => {
  it("sends the token only to the registry host", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(mockFetchResponse({ body: Buffer.from("tgz-bytes") }));
    vi.stubGlobal("fetch", fetchMock);

    await fetchTarball({
      tarballUrl: "https://registry.example.com/pkg/-/pkg-1.0.0.tgz",
      registryUrl: "https://registry.example.com",
      token: FAKE_TOKEN,
    });
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toHaveProperty("Authorization");

    await fetchTarball({
      tarballUrl: "https://cdn.other-host.example.com/pkg-1.0.0.tgz",
      registryUrl: "https://registry.example.com",
      token: FAKE_TOKEN,
    });
    expect(fetchMock.mock.calls[1]?.[1]?.headers).not.toHaveProperty("Authorization");
  });

  it("does not downgrade the token to a plaintext http tarball URL", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(mockFetchResponse({ body: Buffer.from("tgz-bytes") }));
    vi.stubGlobal("fetch", fetchMock);

    await fetchTarball({
      tarballUrl: "http://registry.example.com/pkg/-/pkg-1.0.0.tgz",
      registryUrl: "https://registry.example.com",
      token: FAKE_TOKEN,
    });

    expect(fetchMock.mock.calls[0]?.[1]?.headers).not.toHaveProperty("Authorization");
  });

  it("aborts a streamed body that exceeds the size cap even without content-length", async () => {
    const chunk = new Uint8Array(1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(stream, { status: 200 })));

    await expect(
      fetchTarball({
        tarballUrl: "https://registry.example.com/pkg.tgz",
        registryUrl: "https://registry.example.com",
        maxSize: 4096,
      }),
    ).rejects.toThrow(/max size/);
  });

  it("rejects non-http(s) tarball URLs", async () => {
    await expect(
      fetchTarball({
        tarballUrl: "file:///etc/passwd",
        registryUrl: "https://registry.example.com",
      }),
    ).rejects.toThrow(NpmClientError);
  });

  it("rejects oversized tarballs via content-length", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          mockFetchResponse({ body: Buffer.alloc(0), contentLength: String(200 * 1024 * 1024) }),
        ),
    );

    await expect(
      fetchTarball({
        tarballUrl: "https://registry.example.com/pkg.tgz",
        registryUrl: "https://registry.example.com",
      }),
    ).rejects.toThrow(/max size/);
  });
});

describe("verifyTarballIntegrity", () => {
  const tarball = Buffer.from("tarball-content");
  const sha512 = createHash("sha512").update(tarball).digest("base64");
  const sha1Hex = createHash("sha1").update(tarball).digest("hex");

  it("verifies a matching sha512 SRI integrity", () => {
    expect(() =>
      verifyTarballIntegrity({ tarball, integrity: `sha512-${sha512}`, context: "pkg@1.0.0" }),
    ).not.toThrow();
  });

  it("prefers the strongest algorithm in a multi-entry SRI string", () => {
    expect(() =>
      verifyTarballIntegrity({
        tarball,
        integrity: `sha1-bogus sha512-${sha512}`,
        context: "pkg@1.0.0",
      }),
    ).not.toThrow();
  });

  it("throws on integrity mismatch", () => {
    expect(() =>
      verifyTarballIntegrity({
        tarball,
        integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        context: "pkg@1.0.0",
      }),
    ).toThrow(/tampered/);
  });

  it("falls back to the legacy sha1 shasum", () => {
    expect(() =>
      verifyTarballIntegrity({ tarball, shasum: sha1Hex, context: "pkg@1.0.0" }),
    ).not.toThrow();
    expect(() =>
      verifyTarballIntegrity({ tarball, shasum: "0".repeat(40), context: "pkg@1.0.0" }),
    ).toThrow(/tampered/);
  });

  it("accepts SRI entries carrying options", () => {
    expect(() =>
      verifyTarballIntegrity({
        tarball,
        integrity: `sha512-${sha512}?opt`,
        context: "pkg@1.0.0",
      }),
    ).not.toThrow();
  });

  it("fails closed when integrity is present but unparseable", () => {
    expect(() =>
      verifyTarballIntegrity({ tarball, integrity: "md5-bogus", context: "pkg@1.0.0" }),
    ).toThrow(/malformed integrity/);
    expect(() =>
      verifyTarballIntegrity({
        tarball,
        integrity: "corrupted",
        shasum: sha1Hex,
        context: "pkg@1.0.0",
      }),
    ).toThrow(/malformed integrity/);
  });

  it("warns when no integrity metadata is available", () => {
    verifyTarballIntegrity({ tarball, context: "pkg@1.0.0", logger });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("No integrity metadata"));
  });
});

describe("shasumToSri", () => {
  it("converts a hex sha1 shasum to SRI form", () => {
    const tarball = Buffer.from("abc");
    const hex = createHash("sha1").update(tarball).digest("hex");
    const sri = shasumToSri(hex);
    expect(() => verifyTarballIntegrity({ tarball, integrity: sri, context: "pkg" })).not.toThrow();
  });

  it("rejects malformed shasum values", () => {
    expect(() => shasumToSri("not-hex")).toThrow(NpmClientError);
    expect(() => shasumToSri("abcd")).toThrow(NpmClientError);
  });
});

describe("logNpmAuthHints", () => {
  it("logs an auth hint for 401/403 without ever including a token", () => {
    const hintLogger = createMockLogger();
    logNpmAuthHints({
      error: new NpmClientError("HTTP 401", { statusCode: 401 }),
      logger: hintLogger,
    });
    expect(hintLogger.info).toHaveBeenCalledWith(expect.stringContaining("NPM_TOKEN"));
  });

  it("logs a not-found hint for 404", () => {
    const hintLogger = createMockLogger();
    logNpmAuthHints({
      error: new NpmClientError("HTTP 404", { statusCode: 404 }),
      logger: hintLogger,
    });
    expect(hintLogger.info).toHaveBeenCalledWith(expect.stringContaining("not found"));
  });
});

describe("credentials in a registry or tarball URL", () => {
  const SECRET = "s3cr3t-t0ken";
  const REGISTRY_WITH_SECRET = `https://ci-user:${SECRET}@npm.acme.example/api/npm`;
  const REDACTED_REGISTRY = "https://***@npm.acme.example/api/npm";

  async function messageOf(promise: Promise<unknown>): Promise<string> {
    const error = await promise.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(NpmClientError);
    expect(getErrorChainText(error)).not.toContain(SECRET);
    return error instanceof Error ? error.message : "";
  }

  it("keeps them out of the registry URL validation messages", () => {
    const unsupported = `ftp://ci-user:${SECRET}@npm.acme.example`;
    expect(() => validateNpmRegistryUrl(unsupported)).toThrow(
      'Unsupported registry URL: "ftp://***@npm.acme.example". Use https:// (or http://).',
    );

    validateNpmRegistryUrl(`http://ci-user:${SECRET}@npm.acme.example`, { logger });
    expect(logger.warn).toHaveBeenCalledWith(
      'Registry URL "http://***@npm.acme.example" uses an unencrypted protocol. Consider using https:// instead.',
    );
  });

  it("keeps them out of the error for a registry URL with a leading space", () => {
    let thrown: unknown;
    try {
      validateNpmRegistryUrl(` https://ci-user:${SECRET}@npm.acme.example`);
    } catch (error) {
      thrown = error;
    }

    expect(getErrorChainText(thrown)).toContain(
      'Unsupported registry URL: "https://***@npm.acme.example"',
    );
    expect(getErrorChainText(thrown)).not.toContain(SECRET);
  });

  it("keeps the path of a registry that serves one scope", () => {
    vi.stubEnv("ACME_NPM_TOKEN", FAKE_TOKEN);

    expect(() =>
      resolveNpmToken({
        tokenEnv: "ACME_NPM_TOKEN",
        registryUrl: "https://npm.pkg.example.com/@acme/",
      }),
    ).toThrow("to registry https://npm.pkg.example.com/@acme/: the registry is not trusted");
  });

  it.each([
    // A registry without a path is the usual shape, so nothing follows the real host.
    [`https://to.invalid/${SECRET}@registry.invalid`, "https://***@registry.invalid"],
    // A dotted token that ends with an unencoded "/".
    [`https://${SECRET}.invalid/@registry.invalid/npm`, "https://***@registry.invalid/npm"],
  ])(
    "keeps a token that ends in the path of the registry URL %s out of the messages",
    (registryUrl, shown) => {
      vi.stubEnv("ACME_NPM_TOKEN", FAKE_TOKEN);
      let thrown: unknown;
      try {
        resolveNpmToken({ tokenEnv: "ACME_NPM_TOKEN", registryUrl });
      } catch (error) {
        thrown = error;
      }

      expect(getErrorChainText(thrown)).toContain(
        `to registry ${shown}: the registry is not trusted`,
      );
      expect(getErrorChainText(thrown)).not.toContain(SECRET);

      vi.stubEnv("NPM_TOKEN", FAKE_TOKEN);
      expect(resolveNpmToken({ registryUrl, logger })).toBeUndefined();
      expect(getLoggedText(logger)).not.toContain(SECRET);
    },
  );

  it("keeps them out of the untrusted-registry messages", () => {
    vi.stubEnv("ACME_NPM_TOKEN", FAKE_TOKEN);
    expect(() =>
      resolveNpmToken({ tokenEnv: "ACME_NPM_TOKEN", registryUrl: REGISTRY_WITH_SECRET }),
    ).toThrow(`to registry ${REDACTED_REGISTRY}: the registry is not trusted`);

    vi.stubEnv("NPM_TOKEN", FAKE_TOKEN);
    expect(resolveNpmToken({ registryUrl: REGISTRY_WITH_SECRET, logger })).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`to registry ${REDACTED_REGISTRY}: the registry is not trusted`),
    );
    for (const [message] of logger.warn.mock.calls) {
      expect(message).not.toContain(SECRET);
    }
  });

  it("keeps them out of the error for a request that fetch refuses", async () => {
    // What Node's fetch does with a URL that includes credentials.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        throw new TypeError(
          `Request cannot be constructed from a URL that includes credentials: ${url}`,
        );
      }),
    );

    const message = await messageOf(
      fetchPackument({ registryUrl: REGISTRY_WITH_SECRET, packageName: "@acme/skills" }),
    );

    expect(message).toBe(
      "Network error while requesting https://***@npm.acme.example/api/npm/@acme%2Fskills",
    );
  });

  it("keeps them out of the errors for package metadata", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(mockFetchResponse({ ok: false, status: 401 })),
    );
    const rejected = await messageOf(
      fetchPackument({ registryUrl: REGISTRY_WITH_SECRET, packageName: "acme-skills" }),
    );
    expect(rejected).toBe(
      `Failed to fetch package metadata for "acme-skills" from ${REDACTED_REGISTRY}: HTTP 401`,
    );

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ...mockFetchResponse({}),
        json: async () => {
          throw new SyntaxError("Unexpected token");
        },
      }),
    );
    const unparsed = await messageOf(
      fetchPackument({ registryUrl: REGISTRY_WITH_SECRET, packageName: "acme-skills" }),
    );
    expect(unparsed).toBe(
      `Failed to parse package metadata for "acme-skills" from ${REDACTED_REGISTRY}`,
    );
  });

  it("keeps a token in the tarball URL out of the download errors", async () => {
    const registryUrl = "https://npm.acme.example";
    const tarballUrl = `https://cdn.acme.example/acme-skills-1.0.0.tgz?token=${SECRET}`;
    const redactedTarballUrl = "https://cdn.acme.example/acme-skills-1.0.0.tgz?…";

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(mockFetchResponse({ ok: false, status: 403 })),
    );
    const rejected = await messageOf(fetchTarball({ tarballUrl, registryUrl }));
    expect(rejected).toBe(`Failed to download tarball ${redactedTarballUrl}: HTTP 403`);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(mockFetchResponse({ body: Buffer.alloc(0), contentLength: "100" })),
    );
    const oversized = await messageOf(fetchTarball({ tarballUrl, registryUrl, maxSize: 10 }));
    expect(oversized).toContain(`Tarball ${redactedTarballUrl} exceeds max size`);
    expect(oversized).not.toContain(SECRET);

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    const unreachable = await messageOf(fetchTarball({ tarballUrl, registryUrl }));
    expect(unreachable).toBe(`Network error while requesting ${redactedTarballUrl}`);

    const unsupported = await messageOf(
      fetchTarball({ tarballUrl: `ftp://ci-user:${SECRET}@cdn.acme.example/a.tgz`, registryUrl }),
    );
    expect(unsupported).toBe(
      'Unsupported tarball URL: "ftp://***@cdn.acme.example/a.tgz". Use https:// (or http://).',
    );
  });
});

describe("URLs of a scoped package in error messages", () => {
  it("names the registry and the package when the metadata request fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));

    await expect(
      fetchPackument({ registryUrl: "http://localhost:4873", packageName: "@acme/skills" }),
    ).rejects.toThrow("Network error while requesting http://localhost:4873/@acme%2Fskills");
  });

  it.each([
    "https://r.example/npm?token=SECRET",
    "https://r.example/npm#SECRET",
    "https://r.example/npm?token=SECRET#SECRET",
  ])("names the registry path when the registry URL is %s", async (registryUrl) => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchPackument({
        registryUrl,
        packageName: "@acme/skills",
      }),
    ).rejects.toMatchObject({
      message: "Network error while requesting https://r.example/npm/@acme%2Fskills",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://r.example/npm/@acme%2Fskills",
      expect.anything(),
    );
  });

  it("names the whole tarball URL when the download fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(mockFetchResponse({ ok: false, status: 404 })),
    );

    await expect(
      fetchTarball({
        tarballUrl: "http://localhost:4873/@acme/skills/-/skills-1.0.0.tgz",
        registryUrl: "http://localhost:4873",
      }),
    ).rejects.toThrow(
      "Failed to download tarball http://localhost:4873/@acme/skills/-/skills-1.0.0.tgz: HTTP 404",
    );
  });
});
