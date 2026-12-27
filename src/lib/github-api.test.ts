import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import {
  GitHubRequestError,
  MAX_ERROR_RESPONSE_BYTES,
  MAX_RESPONSE_BYTES,
  requestGitHubApi,
} from "./github-api.js";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** The requests a local server received, and the server itself. */
async function startServer(handler: Handler) {
  const requests: { url: string; headers: IncomingMessage["headers"] }[] = [];
  const server: Server = createServer((req, res) => {
    requests.push({ url: req.url ?? "", headers: req.headers });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    requests,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

const sendJson = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
};

describe("requestGitHubApi", () => {
  let handler: Handler;
  let api: Awaited<ReturnType<typeof startServer>>;
  let other: Awaited<ReturnType<typeof startServer>>;
  let stderr: string[];

  // One for all tests: starting a server takes longer than most of them.
  beforeAll(async () => {
    api = await startServer((req, res) => handler(req, res));
  });

  afterAll(async () => {
    await api.close();
  });

  beforeEach(async () => {
    handler = (_req, res) => sendJson(res, { ok: true });
    api.requests.length = 0;
    other = await startServer((_req, res) => sendJson(res, { from: "other" }));
    stderr = [];
    vi.spyOn(console, "error").mockImplementation((line) => {
      stderr.push(String(line));
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await other.close();
  });

  const get = (params: Partial<Parameters<typeof requestGitHubApi>[0]> = {}) =>
    requestGitHubApi({ baseUrl: api.baseUrl, segments: ["repos", "o", "r"], ...params });

  describe("request", () => {
    it("sends the media type, a user agent and no authorization without a token", async () => {
      await expect(get()).resolves.toEqual({ ok: true });

      expect(api.requests).toHaveLength(1);
      expect(api.requests[0]?.url).toBe("/repos/o/r");
      expect(api.requests[0]?.headers).toMatchObject({
        accept: "application/vnd.github.v3+json",
        "user-agent": "rulesync",
      });
      expect(api.requests[0]?.headers).not.toHaveProperty("authorization");
      expect(stderr).toEqual([]);
    });

    it("asks for the raw media type", async () => {
      await get({ raw: true });

      expect(api.requests[0]?.headers.accept).toBe("application/vnd.github.v3.raw");
    });

    it.each([
      ["ghp_x", "token ghp_x"],
      ["token ghp_x", "token ghp_x"],
      ["Bearer  ghp_x", "token ghp_x"],
      ["a.b.c", "bearer a.b.c"],
      ["ghp_x\n", "token ghp_x"],
    ])("sends the token %j as %j", async (token, expected) => {
      await get({ token });

      expect(api.requests[0]?.headers.authorization).toBe(expected);
    });

    it.each(["secret\nvalue", "secretあ"])(
      "refuses the token %j without quoting it",
      async (token) => {
        const error = await get({ token }).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(Error);
        expect(String(error)).toContain("The GitHub token contains characters");
        expect(String(error)).not.toContain("secret");
        expect(api.requests).toEqual([]);
        expect(stderr).toEqual([]);
      },
    );

    it.each([
      ["feat/x", "feat%2Fx"],
      ["a#b?c=d&e", "a%23b%3Fc%3Dd%26e"],
      ["100%", "100%25"],
      ["%2e%2e", "%252e%252e"],
      ["日本 é", "%E6%97%A5%E6%9C%AC%20%C3%A9"],
      ["!'()*", "%21%27%28%29%2A"],
      ["../../a", "..%2F..%2Fa"],
      ["..\\a", "..%5Ca"],
      ["https://a.test/x", "https%3A%2F%2Fa.test%2Fx"],
      ["//a.test", "%2F%2Fa.test"],
      ["a\r\nb", "a%0D%0Ab"],
      ["...", "..."],
    ])("keeps %j one segment of the path", async (value, encoded) => {
      await get({
        segments: ["repos", "o", "r", "commits", { name: "ref", value }],
        query: { ref: value },
      });

      expect(api.requests).toHaveLength(1);
      const url = new URL(api.requests[0]?.url ?? "", api.baseUrl);
      expect(url.pathname).toBe(`/repos/o/r/commits/${encoded}`);
      expect([...url.searchParams]).toEqual([["ref", value]]);
    });

    it.each(["", ".", ".."])("refuses %j, which would change the endpoint", async (value) => {
      await expect(
        get({ segments: ["repos", { name: "owner", value }, "r"], token: "t" }),
      ).rejects.toThrow(
        `The owner ${JSON.stringify(value)} cannot be used in a GitHub API request`,
      );
      expect(api.requests).toEqual([]);
    });

    it("leaves undefined query parameters out", async () => {
      await get({ query: { ref: undefined, per_page: 7, page: 2 } });

      expect(api.requests[0]?.url).toBe("/repos/o/r?per_page=7&page=2");
    });

    it("keeps the path of the base URL", async () => {
      await get({ baseUrl: `${api.baseUrl}/api/v3` });

      expect(api.requests[0]?.url).toBe("/api/v3/repos/o/r");
    });
  });

  describe("redirects", () => {
    it("follows a renamed repository on the same origin with the token", async () => {
      handler = (req, res) => {
        if (req.url?.startsWith("/repos/")) {
          res.writeHead(301, { location: "/repositories/1?ref=x" }).end("moved");
        } else {
          sendJson(res, { renamed: true });
        }
      };

      await expect(get({ token: "t" })).resolves.toEqual({ renamed: true });
      expect(api.requests.map(({ url }) => url)).toEqual(["/repos/o/r", "/repositories/1?ref=x"]);
      expect(api.requests[1]?.headers.authorization).toBe("token t");
    });

    it.each([301, 302, 303, 307, 308])(
      "does not send the token to another origin (%i)",
      async (status) => {
        handler = (_req, res) => {
          res.writeHead(status, { location: `${other.baseUrl}/x` }).end();
        };

        await expect(get({ token: "t" })).resolves.toEqual({ from: "other" });
        expect(api.requests[0]?.headers.authorization).toBe("token t");
        expect(other.requests).toHaveLength(1);
        expect(other.requests[0]?.headers).not.toHaveProperty("authorization");
      },
    );

    it("does not take the token up again when it is redirected back", async () => {
      const away = await startServer((_req, res) => {
        res.writeHead(302, { location: `${api.baseUrl}/back` }).end();
      });
      try {
        handler = (req, res) => {
          if (req.url === "/back") {
            sendJson(res, { back: true });
          } else {
            res.writeHead(302, { location: `${away.baseUrl}/x` }).end();
          }
        };

        await expect(get({ token: "t" })).resolves.toEqual({ back: true });
        expect(api.requests[1]?.headers).not.toHaveProperty("authorization");
      } finally {
        await away.close();
      }
    });

    it("gives up on a redirect loop", async () => {
      handler = (_req, res) => {
        res.writeHead(302, { location: "/again" }).end();
      };

      await expect(get()).rejects.toThrow("redirect count exceeded");
      expect(api.requests).toHaveLength(21);
    });

    it.each(["file:///etc/passwd", "https://[", "http://hunter2@127.0.0.1/"])(
      "refuses a redirect to %s without quoting it",
      async (location) => {
        handler = (_req, res) => {
          res.writeHead(302, { location }).end();
        };

        const error = await get().catch((e: unknown) => e);

        expect(error).toBeInstanceOf(GitHubRequestError);
        expect(String(error)).toContain("redirected the request to an invalid or insecure URL");
        expect(String(error)).not.toContain("hunter2");
        expect(api.requests).toHaveLength(1);
      },
    );

    it("refuses a redirect from HTTPS to HTTP", async () => {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(null, { status: 302, headers: { location: "http://api.github.com/x" } }),
        );

      await expect(get({ baseUrl: "https://api.github.com", token: "t" })).rejects.toThrow(
        "invalid or insecure URL",
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("response body", () => {
    it.each([
      ["application/json", '{"a":1}', { a: 1 }],
      ["application/json", "{bad", "{bad"],
      ["application/json", "", ""],
      ["text/plain", '{"a":1}', '{"a":1}'],
      ["application/vnd.github.v3.raw; charset=utf-8", "é\r\n", "é\r\n"],
      ['Application/Vnd.github.raw; Charset="UTF-8"', "x", "x"],
      ["application/vnd.github.v3.raw", "x", undefined],
      ["application/octet-stream; charset=utf-8", "x", undefined],
    ])("reads %s %j as %j", async (contentType, body, expected) => {
      handler = (_req, res) => {
        res.writeHead(200, { "content-type": contentType }).end(body);
      };

      await expect(get()).resolves.toEqual(expected);
    });

    it("reads a body without a content type as text", async () => {
      handler = (_req, res) => {
        res.writeHead(200).end("plain");
      };

      await expect(get()).resolves.toBe("plain");
    });

    it("fails on a body that is cut off instead of returning less than the file", async () => {
      handler = (_req, res) => {
        res.writeHead(200, { "content-type": "text/plain", "content-length": "1000" });
        res.write("partial", () => res.destroy());
      };

      await expect(get()).rejects.toMatchObject({ name: "GitHubRequestError", status: 500 });
    });

    it("gives up on a body that decompresses to more than the limit", async () => {
      const body = gzipSync(Buffer.alloc(MAX_RESPONSE_BYTES + 1, "a"));
      handler = (_req, res) => {
        res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" }).end(body);
      };

      await expect(get({ raw: true })).rejects.toMatchObject({
        name: "GitHubRequestError",
        message: "The response is larger than 64MB",
      });
    });

    it("reads a compressed file of the maximum size rulesync accepts", async () => {
      const content = "a".repeat(10 * 1024 * 1024);
      handler = (_req, res) => {
        res
          .writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" })
          .end(gzipSync(content));
      };

      expect((await get({ raw: true })) === content).toBe(true);
    });

    it("refuses a part of the content, empty or not", async () => {
      for (const body of ["", "part"]) {
        handler = (_req, res) => {
          res.writeHead(206, { "content-type": "text/plain" }).end(body);
        };

        await expect(get({ raw: true })).rejects.toThrow("only a part of the content");
      }
    });

    it("closes the connection of a partial answer that goes on", async () => {
      const closed = Promise.withResolvers<void>();
      handler = (_req, res) => {
        res.on("close", closed.resolve);
        res.writeHead(206, { "content-type": "text/plain" }).write("part");
      };

      await expect(get({ raw: true })).rejects.toThrow("only a part of the content");
      await closed.promise;
    });
  });

  describe("responses that are neither a success nor an error", () => {
    it.each([
      [304, {}, "Not modified"],
      [302, {}, "moved"],
      [300, { location: "/x" }, "moved"],
    ])("fails on %i with %j instead of returning its body", async (status, headers, message) => {
      handler = (_req, res) => {
        res.writeHead(status, { "content-type": "text/plain", ...headers });
        res.end(status === 304 ? undefined : "moved");
      };

      await expect(get({ raw: true })).rejects.toMatchObject({
        name: "GitHubRequestError",
        status,
        message,
      });
    });

    it.each([204, 205])("tells %i, which has no content, from an empty file", async (status) => {
      handler = (_req, res) => {
        res.writeHead(status).end();
      };
      await expect(get({ raw: true })).resolves.toBeUndefined();

      handler = (_req, res) => {
        res
          .writeHead(200, { "content-type": "application/vnd.github.v3.raw; charset=utf-8" })
          .end();
      };
      await expect(get({ raw: true })).resolves.toBe("");
    });
  });

  describe("errors", () => {
    it("lets the caller recover when nothing reads stderr any more", async () => {
      handler = (_req, res) => sendJson(res, { message: "Not Found" }, 404);
      const moduleUrl = pathToFileURL(`${import.meta.dirname}/github-api.ts`).href;
      const script = `
        import { requestGitHubApi } from ${JSON.stringify(moduleUrl)};
        const request = () =>
          requestGitHubApi({ baseUrl: ${JSON.stringify(api.baseUrl)}, segments: ["x"] });
        for (let i = 0; i < 3; i++) await request().catch(() => {});
        console.log("recovered");
      `;
      const child = spawn(
        process.execPath,
        ["--import", import.meta.resolve("tsx"), "--input-type=module", "--eval", script],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      child.stderr.destroy();
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += String(chunk)));
      const exitCode = await new Promise((resolve) => child.on("close", resolve));

      expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: "recovered\n" });
      expect(api.requests).toHaveLength(3);
    }, 30_000);

    it.each([
      ["application/json", '{"message":"Not Found","documentation_url":"u"}', "Not Found"],
      ["application/json", '"why"', "why"],
      ["application/json", '{"a":1}', 'Unknown error: {"a":1}'],
      ["application/json", "null", "Unknown error: null"],
      ["application/json", "{bad", "{bad"],
      ["application/json", "", ""],
      ["text/html", "<h1>Oops</h1>", "<h1>Oops</h1>"],
      ["application/octet-stream", "x", "Unknown error"],
    ])("describes an error answered with %s %j as %j", async (contentType, body, message) => {
      handler = (_req, res) => {
        res.writeHead(404, { "content-type": contentType }).end(body);
      };

      await expect(get()).rejects.toMatchObject({
        name: "GitHubRequestError",
        status: 404,
        message,
      });
    });

    it("cuts a long message short", async () => {
      handler = (_req, res) => sendJson(res, { message: "a".repeat(5_000) }, 404);

      await expect(get()).rejects.toMatchObject({
        status: 404,
        message: `${"a".repeat(2_000)}…(truncated)`,
      });
    });

    it("keeps the status of an error whose body is over the limit", async () => {
      const body = gzipSync(Buffer.alloc(MAX_ERROR_RESPONSE_BYTES + 1, "a"));
      handler = (_req, res) => {
        res.writeHead(404, { "content-type": "text/plain", "content-encoding": "gzip" }).end(body);
      };

      await expect(get()).rejects.toMatchObject({ status: 404, message: "" });
    });

    it("reports the failed request on stderr without the token", async () => {
      handler = (_req, res) => {
        res.setHeader("x-github-request-id", "AB:12");
        sendJson(res, { message: "no" }, 403);
      };

      await expect(get({ token: "secret", query: { ref: "main" } })).rejects.toThrow("no");
      expect(stderr).toHaveLength(1);
      expect(stderr[0]).toMatch(/^GET \/repos\/o\/r\?ref=main - 403 with id AB:12 in \d+ms$/);
    });

    it("reports the reason a request got no answer, as status 500", async () => {
      await other.close();

      await expect(get({ baseUrl: other.baseUrl })).rejects.toMatchObject({
        name: "GitHubRequestError",
        status: 500,
        message: expect.stringContaining("ECONNREFUSED"),
      });
      expect(stderr[0]).toMatch(/ - 500 with id UNKNOWN in \d+ms$/);
    });
  });
});
