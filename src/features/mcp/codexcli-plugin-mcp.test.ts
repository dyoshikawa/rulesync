import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { CodexcliPluginMcp } from "./codexcli-plugin-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

const buildRulesyncMcp = (mcpServers: Record<string, unknown>) =>
  new RulesyncMcp({
    outputRoot: ".",
    relativeDirPath: ".rulesync",
    relativeFilePath: "mcp.json",
    fileContent: JSON.stringify({ mcpServers }),
  });

describe("CodexcliPluginMcp", () => {
  it("writes mcp.json at the plugin root", () => {
    expect(CodexcliPluginMcp.getSettablePaths()).toEqual({
      relativeDirPath: ".",
      relativeFilePath: "mcp.json",
    });
  });

  it("writes the Agent Plugins 1.0.0 shape and rewrites a ${PLUGIN_ROOT} command", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CodexcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          local: { command: "node", args: ["${PLUGIN_ROOT}/server.js"], cwd: "${PLUGIN_DATA}" },
          bundled: { command: "${PLUGIN_ROOT}/bin/server" },
          remote: { type: "http", url: "https://example.com/mcp" },
        }),
        logger,
      });

      expect(JSON.parse(mcp.getFileContent())).toEqual({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: {
          local: {
            type: "stdio",
            command: "node",
            args: ["${PLUGIN_ROOT}/server.js"],
            cwd: "${PLUGIN_DATA}",
          },
          bundled: { type: "stdio", command: "./bin/server" },
          remote: { type: "streamable-http", url: "https://example.com/mcp" },
        },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  it("skips SSE servers, which Codex refuses", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CodexcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          legacy: { type: "sse", url: "https://example.com/sse" },
        }),
        logger,
      });

      expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({});
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"legacy"'));
    } finally {
      await cleanup();
    }
  });

  it.each([
    ["plain HTTP to a non-loopback host", "http://example.com/mcp", "must use HTTPS"],
    ["user information", "https://user@example.com/mcp", "user information"],
    ["a fragment", "https://example.com/mcp#frag", "a fragment"],
    ["a non-HTTP scheme", "ws://example.com/mcp", "not an absolute HTTP or HTTPS URL"],
    ["no scheme", "example.com/mcp", "not an absolute URL"],
  ])("skips a remote server whose url has %s", async (_label, url, reason) => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CodexcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({ remote: { type: "http", url } }),
        logger,
      });

      expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({});
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(reason));
    } finally {
      await cleanup();
    }
  });

  it.each([
    [
      "user information",
      "https://user:PASSWORD-SECRET@example.com/mcp",
      "https://***@example.com/mcp",
    ],
    [
      "a '/' in the password",
      "https://user:SECRET/PART@example.com/mcp",
      "https://***@example.com/mcp",
    ],
    // Parsed as host "user" and port 12 with the rest as the query, so the
    // parsed form would print part of the password; the raw string cannot
    // tell it from a query string holding an "@", so nothing is shown.
    ["a '?' in the password", "http://user:12?SECRET@example.com/mcp", "http://***…"],
    [
      "an '@' in the query string",
      "http://example.com/mcp?email=a@b.com&key=SECRET",
      "http://***…",
    ],
    ["an '@' in a ';'-separated query", "http://example.com/mcp?u=a@b;key=SECRET", "http://***…"],
    ["an '@' in the fragment", "https://example.com/mcp#a@b&token=SECRET", "https://***…"],
    ["a query string", "http://example.com/mcp?key=SECRET", "http://example.com/mcp?…"],
    ["a fragment", "https://example.com/mcp#token=SECRET", "https://example.com/mcp"],
    ["no scheme", "example.com/mcp?token=SECRET", "example.com/mcp?…"],
  ])(
    "keeps the secret in a rejected url with %s out of the warning",
    async (_label, url, shown) => {
      const { testDir, cleanup } = await setupTestDirectory();
      try {
        const logger = createMockLogger();
        await CodexcliPluginMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: buildRulesyncMcp({ remote: { type: "http", url } }),
          logger,
        });

        expect(logger.warn).toHaveBeenCalledTimes(1);
        const message = String(logger.warn.mock.calls[0]?.[0]);
        expect(message).toContain(`rejects the url ${JSON.stringify(shown)} because`);
        expect(message).not.toContain("SECRET");
        expect(message).not.toContain("PART");
      } finally {
        await cleanup();
      }
    },
  );

  it.each([
    // Parsed as host "user", port 12 and query "SECRET@example.com/mcp".
    ["a '?' in the password", "https://user:12?SECRET@example.com/mcp", "https://***…"],
    // Parsed as host "user", port 12 and path "/SECRET@example.com/mcp".
    [
      "a '/' in the password",
      "https://user:12/SECRET@example.com/mcp",
      "https://***@example.com/mcp",
    ],
    // An empty port is valid, so a password that starts with the character parses too.
    ["a password that starts with '?'", "https://user:?SECRET@example.com/mcp", "https://***…"],
    ["a loopback host after the '@'", "https://user:12?SECRET@localhost:8080/mcp", "https://***…"],
    ["a numeric user name", "https://1234:56?SECRET@example.com/mcp", "https://***…"],
    // Parsed as host "user", port 12 and path "/SECRET@example.com/mcp": "\\" ends the authority too.
    [
      "a '\\' in the password",
      "https://user:12\\SECRET@example.com/mcp",
      "https://***@example.com/mcp",
    ],
    ["a fullwidth '@'", "https://user:12?SECRET\uFF20example.com/mcp", "https://***…"],
    ["a small '@'", "https://user:12?SECRET\uFE6Bexample.com/mcp", "https://***…"],
    // Cannot be told from the mistyped form, so it is reported; `%40` silences it.
    [
      "a dotless host, a port and an '@' in the path",
      "https://my-service:8443/users/@me",
      "https://***@me",
    ],
    [
      "a dotless host, a port and an '@' in the query",
      "https://mcp:8443/sse?user=bob@corp.example",
      "https://***…",
    ],
  ])(
    "writes, with a warning that keeps the secret out, a url that looks like user information with %s",
    async (_label, url, shown) => {
      const { testDir, cleanup } = await setupTestDirectory();
      try {
        const logger = createMockLogger();
        const mcp = await CodexcliPluginMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: buildRulesyncMcp({ remote: { type: "http", url } }),
          logger,
        });

        // Warning only: the url is still accepted and written as authored.
        expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
          remote: { type: "streamable-http", url },
        });
        expect(logger.warn).toHaveBeenCalledTimes(1);
        const message = String(logger.warn.mock.calls[0]?.[0]);
        const sign = url.includes("\uFF20")
          ? { shown: '"\uFF20" (U+FF20)', encoded: "%EF%BC%A0" }
          : url.includes("\uFE6B")
            ? { shown: '"\uFE6B" (U+FE6B)', encoded: "%EF%B9%AB" }
            : { shown: '"@"', encoded: "%40" };
        expect(message).toContain(
          `"remote": the url ${JSON.stringify(shown)} has an ${sign.shown} after a "/", "\\" or "?"`,
        );
        expect(message).toContain('percent-encode those characters in it ("/" as %2F, "\\" as %5C');
        expect(message).toContain(
          `write the ${sign.shown} as ${sign.encoded} to silence this warning`,
        );
        if (sign.encoded === "%40") {
          expect(message).not.toContain("ASCII");
        } else {
          expect(message).toContain(`and write the ${sign.shown} as an ASCII "@"`);
          expect(message).not.toContain("%40");
        }
        expect(message).not.toContain("#");
        expect(message).not.toContain("SECRET");
        expect(message).not.toContain("12");
        expect(message).not.toContain("user:");
      } finally {
        await cleanup();
      }
    },
  );

  it.each([
    ["an '@' in the path", "https://example.com/users/@me"],
    ["a scoped package in the path", "https://registry.example.com/@scope/pkg"],
    ["an '@' in the query", "https://example.com/mcp?email=a@b.c"],
    ["a port and an '@' in the path", "https://api.example.com:8443/users/@me"],
    ["a port and an '@' in the query", "https://api.example.com:8443/mcp?email=a@b.c"],
    ["a loopback port and an '@' in the path", "http://localhost:3000/users/@me"],
    ["a loopback port and an '@' in the query", "http://localhost:3000/mcp?email=a@b.c"],
    ["an IPv4 host with a port", "http://127.0.0.1:3000/mcp?email=a@b.c"],
    ["an IPv6 host with a port", "http://[::1]:3000/mcp?email=a@b.c"],
    ["a dotless host without a port", "https://intranet/users/@me"],
    ["a dotless host with a port and no '@'", "https://intranet:8443/mcp"],
    ["a dotless host with a port and nothing after the '@'", "https://intranet:8443/users/me@"],
    ["no '@' at all", "https://example.com/mcp?key=value"],
    ["a dotless host, a port and '%40' in the path", "https://my-service:8443/users/%40me"],
    ["a dotless host, a port and '%40' in the path start", "https://gateway:8443/%40scope/pkg"],
    [
      "a dotless host, a port and '%40' in the query",
      "https://mcp:8443/sse?user=bob%40corp.example",
    ],
    [
      "a dotless host, a port and an encoded fullwidth '@'",
      "https://my-service:8443/users/%EF%BC%A0me",
    ],
    [
      "a dotless host, a port and an encoded small '@'",
      "https://my-service:8443/users/%EF%B9%ABme",
    ],
  ])("does not warn about an ordinary url with %s", async (_label, url) => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CodexcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({ remote: { type: "http", url } }),
        logger,
      });

      expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
        remote: { type: "streamable-http", url },
      });
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  it("quotes the server name in the warning without its control characters", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      await CodexcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          'evil"\n[warn] forged': { type: "http", url: "http://example.com/mcp" },
        }),
        logger,
      });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'Skipping codexcli-plugin MCP server "evil\\"[warn] forged": Codex rejects',
        ),
      );
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("\n"));
    } finally {
      await cleanup();
    }
  });

  it("quotes dropped keys, the command, cwd and transport without C1 or bidi characters", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      await CodexcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          local: { command: "bin/server\u202e", cwd: "/ab\u009bs", "time\u202eout": 5 },
          remote: { type: "w\u2066s", url: "https://example.com/mcp" },
        }),
        logger,
      });

      const messages = logger.warn.mock.calls.map(([message]) => String(message));
      expect(messages).toContainEqual(expect.stringContaining('dropping "timeout", which'));
      expect(messages).toContainEqual(expect.stringContaining('so "bin/server" will be rejected'));
      expect(messages).toContainEqual(expect.stringContaining('so "/abs" will be rejected'));
      expect(messages).toContainEqual(expect.stringContaining('from a plugin, not "ws".'));
      expect(messages.filter((message) => /[\u009b\u202e\u2066]/.test(message))).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it.each(["http://localhost:3000/mcp", "http://127.0.0.1:3000/mcp", "http://[::1]:3000/mcp"])(
    "keeps plain HTTP to the loopback host in %s",
    async (url) => {
      const { testDir, cleanup } = await setupTestDirectory();
      try {
        const logger = createMockLogger();
        const mcp = await CodexcliPluginMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: buildRulesyncMcp({ local: { type: "http", url } }),
          logger,
        });

        expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
          local: { type: "streamable-http", url },
        });
        expect(logger.warn).not.toHaveBeenCalled();
      } finally {
        await cleanup();
      }
    },
  );

  it("drops the headers Codex sets itself, case-insensitively", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CodexcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer x", "User-Agent": "y", "X-Team": "z" },
          },
          onlyOwned: {
            type: "http",
            url: "https://example.com/other",
            headers: { "content-type": "application/json" },
          },
        }),
        logger,
      });

      expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
        remote: {
          type: "streamable-http",
          url: "https://example.com/mcp",
          headers: { "X-Team": "z" },
        },
        onlyOwned: { type: "streamable-http", url: "https://example.com/other" },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("dropping headers Authorization, User-Agent"),
      );
    } finally {
      await cleanup();
    }
  });

  it("drops, with a warning, the headers that would make Codex refuse the server", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CodexcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            headers: {
              "X-Team": "a",
              "x-team": "b",
              "X Api Key": "c",
              "": "d",
              "X-Line": "a\nb",
              "X-Del": "a\u007fb",
              "X-Tab": "a\tb",
              "X-Unicode": "café",
              "X-Symbols!#$%&'*+-.^_`|~": "e",
            },
          },
          onlyRejected: {
            type: "http",
            url: "https://example.com/other",
            headers: { "Bad:Name": "x" },
          },
        }),
        logger,
      });

      expect(JSON.parse(mcp.getFileContent()).mcpServers).toEqual({
        remote: {
          type: "streamable-http",
          url: "https://example.com/mcp",
          headers: {
            "X-Team": "a",
            "X-Tab": "a\tb",
            "X-Unicode": "café",
            "X-Symbols!#$%&'*+-.^_`|~": "e",
          },
        },
        onlyRejected: { type: "streamable-http", url: "https://example.com/other" },
      });
      const messages = logger.warn.mock.calls.map(([message]) => String(message));
      expect(messages).toEqual([
        expect.stringContaining(
          'dropping header "x-team", since its name repeats "X-Team" in another letter case',
        ),
        expect.stringContaining(
          'dropping header "X Api Key", since its name is not a valid HTTP header name',
        ),
        expect.stringContaining('dropping header "", since its name is not a valid HTTP header'),
        expect.stringContaining('dropping header "X-Line", since its value holds a control'),
        expect.stringContaining('dropping header "X-Del", since its value holds a control'),
        expect.stringContaining('dropping header "Bad:Name", since its name is not a valid'),
      ]);
      expect(messages.every((message) => message.includes("reject the whole server"))).toBe(true);
      expect(messages[0]).toContain('MCP server "remote": dropping header');
    } finally {
      await cleanup();
    }
  });

  it("escapes control characters in the server name of a header-drop warning", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      await CodexcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          "evil\u001b[2J server": {
            type: "http",
            url: "https://example.com/mcp",
            headers: { "Bad:Name": "x" },
          },
        }),
        logger,
      });

      const messages = logger.warn.mock.calls.map(([message]) => String(message));
      const headerWarning = messages.find((message) => message.includes("dropping header"));
      expect(headerWarning).toBeDefined();
      expect(headerWarning).not.toContain("\u001b");
    } finally {
      await cleanup();
    }
  });

  it("drops PLUGIN_ROOT / PLUGIN_DATA from env in any letter case", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      const mcp = await CodexcliPluginMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          local: {
            command: "node",
            env: { plugin_root: "/x", Plugin_Data: "/y", KEEP: "1" },
          },
        }),
        logger,
      });

      expect(JSON.parse(mcp.getFileContent()).mcpServers.local.env).toEqual({ KEEP: "1" });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("dropping env plugin_root"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("dropping env Plugin_Data"));
    } finally {
      await cleanup();
    }
  });

  it("imports mcp.json back into Rulesync servers", () => {
    const mcp = new CodexcliPluginMcp({
      outputRoot: ".",
      relativeDirPath: ".",
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { local: { type: "stdio", command: "./bin/server" } },
      }),
    });

    expect(JSON.parse(mcp.toRulesyncMcp().getFileContent()).mcpServers).toEqual({
      local: { command: "./bin/server" },
    });
  });
});
