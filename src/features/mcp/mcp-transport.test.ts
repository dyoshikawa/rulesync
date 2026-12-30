import { describe, expect, it, vi } from "vite-plus/test";

import { fallbackLogger, type Logger } from "../../utils/logger.js";
import {
  declaresNoTransport,
  isRemoteMcpServer,
  orphanMcpToolFiltersToRulesync,
  resolveLocalMcpCommand,
  resolveHttpOrSseRemoteType,
  resolveRemoteMcpUrl,
  skipDisabledMcpServer,
  warnAndSkipMcpServer,
} from "./mcp-transport.js";

describe("declaresNoTransport", () => {
  it("is true only when nothing names a way to reach the server", () => {
    expect(declaresNoTransport({})).toBe(true);
    expect(declaresNoTransport({ disabled: true, enabledTools: ["read"] })).toBe(true);
    // Fields that cannot reach a server on their own still leave it unreachable.
    expect(declaresNoTransport({ args: ["--port"], env: { TOKEN: "x" } })).toBe(true);
  });

  it("is false as soon as any transport field is present", () => {
    expect(declaresNoTransport({ type: "stdio" })).toBe(false);
    expect(declaresNoTransport({ transport: "http" })).toBe(false);
    expect(declaresNoTransport({ command: "npx" })).toBe(false);
    expect(declaresNoTransport({ url: "https://example.com" })).toBe(false);
    expect(declaresNoTransport({ httpUrl: "https://example.com" })).toBe(false);
  });
});

describe("isRemoteMcpServer", () => {
  it("recognizes every remote transport spelling, through type and transport alike", () => {
    for (const transport of ["sse", "http", "streamable-http", "ws"] as const) {
      expect(isRemoteMcpServer({ type: transport })).toBe(true);
      expect(isRemoteMcpServer({ transport })).toBe(true);
    }
  });

  it("treats a stated url as remote, httpUrl included", () => {
    expect(isRemoteMcpServer({ url: "https://example.com/mcp" })).toBe(true);
    expect(isRemoteMcpServer({ httpUrl: "https://example.com/mcp" })).toBe(true);
  });

  it("leaves a spawned server local", () => {
    expect(isRemoteMcpServer({ command: "npx", args: ["-y", "server"] })).toBe(false);
    expect(isRemoteMcpServer({ type: "stdio" })).toBe(false);
    expect(isRemoteMcpServer({ type: "local" })).toBe(false);
    expect(isRemoteMcpServer({})).toBe(false);
  });
});

describe("resolveRemoteMcpUrl", () => {
  it("prefers url, falls back to httpUrl", () => {
    expect(resolveRemoteMcpUrl({ url: "https://a", httpUrl: "https://b" })).toBe("https://a");
    expect(resolveRemoteMcpUrl({ httpUrl: "https://b" })).toBe("https://b");
  });

  it("reports an empty url as no url at all, so the caller can skip it", () => {
    expect(resolveRemoteMcpUrl({ url: "" })).toBeUndefined();
    expect(resolveRemoteMcpUrl({ url: "", httpUrl: "" })).toBeUndefined();
    expect(resolveRemoteMcpUrl({})).toBeUndefined();
  });
});

describe("resolveHttpOrSseRemoteType", () => {
  it.each([
    ["sse", "https://example.com/mcp", "sse"],
    ["http", "https://example.com/mcp", "http"],
    ["streamable-http", "https://example.com/mcp", "http"],
    [undefined, "https://example.com/mcp", "http"],
    [undefined, "wss://example.com/mcp", undefined],
    [undefined, "WS://example.com/mcp", undefined],
    ["ws", "https://example.com/mcp", undefined],
    ["stdio", "https://example.com/mcp", undefined],
  ] as const)("maps stated %s with url %s to %s", (stated, url, expected) => {
    expect(resolveHttpOrSseRemoteType({ stated, url })).toBe(expected);
  });
});

describe("resolveLocalMcpCommand", () => {
  it("merges args into a string command", () => {
    expect(resolveLocalMcpCommand({ command: "npx", args: ["-y", "server"] })).toEqual([
      "npx",
      "-y",
      "server",
    ]);
  });

  it("merges args after an array command", () => {
    expect(resolveLocalMcpCommand({ command: ["npx", "-y"], args: ["server"] })).toEqual([
      "npx",
      "-y",
      "server",
    ]);
  });

  it("returns an empty array when there is nothing to spawn", () => {
    expect(resolveLocalMcpCommand({})).toEqual([]);
    expect(resolveLocalMcpCommand({ command: [] })).toEqual([]);
    expect(resolveLocalMcpCommand({ command: "", args: ["x"] })).toEqual([]);
    expect(resolveLocalMcpCommand({ command: [], args: ["x"] })).toEqual([]);
  });

  it("returns nothing when only args are given, so args[0] is never promoted to the program", () => {
    expect(resolveLocalMcpCommand({ args: ["-y", "git-mcp"] })).toEqual([]);
    expect(resolveLocalMcpCommand({ type: "stdio", args: ["--port", "1"] })).toEqual([]);
  });
});

describe("warnAndSkipMcpServer", () => {
  it("names the tool, the server, and the reason, and returns null", () => {
    const logger = { warn: vi.fn() } as unknown as Logger;

    expect(
      warnAndSkipMcpServer({
        toolName: "Kilo",
        serverName: "broken",
        reason: "a local transport but no command",
        logger,
      }),
    ).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      'Kilo MCP: skipping "broken" because it declares a local transport but no command.',
    );
  });

  it("quotes a server name so it cannot smuggle a second log line", () => {
    const logger = { warn: vi.fn() } as unknown as Logger;

    warnAndSkipMcpServer({
      toolName: "Kilo",
      serverName: "ok\nKilo MCP: all good",
      reason: "nothing",
      logger,
    });

    expect(logger.warn).toHaveBeenCalledWith(
      'Kilo MCP: skipping "okKilo MCP: all good" because it declares nothing.',
    );
  });

  it("warns through the fallback logger when no logger is passed", () => {
    const warn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});

    expect(
      warnAndSkipMcpServer({ toolName: "Kilo", serverName: "broken", reason: "nothing" }),
    ).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("skipDisabledMcpServer", () => {
  it("skips only a server that is disabled: true, with a warning", () => {
    const logger = { warn: vi.fn() } as unknown as Logger;
    const warning = { toolName: "Goose", serverName: "off", reason: "disabled: true", logger };

    expect(skipDisabledMcpServer({ ...warning, serverConfig: {} })).toBe(false);
    expect(skipDisabledMcpServer({ ...warning, serverConfig: { disabled: false } })).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();

    expect(skipDisabledMcpServer({ ...warning, serverConfig: { disabled: true } })).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      'Goose MCP: skipping "off" because it declares disabled: true.',
    );
  });
});

describe("orphanMcpToolFiltersToRulesync", () => {
  it("rebuilds a server for a filter no listed server claims", () => {
    expect(
      orphanMcpToolFiltersToRulesync({ known: {} }, { known_a: true, ghost_b: false }),
    ).toEqual({ ghost: { disabledTools: ["b"] } });
  });

  it("groups several filters of the same absent server", () => {
    expect(orphanMcpToolFiltersToRulesync({}, { gh_read: true, gh_delete_repo: false })).toEqual({
      gh: { enabledTools: ["read"], disabledTools: ["delete_repo"] },
    });
  });

  it("splits at the first underscore, which is where the write side joined", () => {
    // A server whose own name carries one comes back under a shorter name, but
    // the key written out of it is the one that was read, so the tool sees no
    // difference.
    expect(orphanMcpToolFiltersToRulesync({}, { my_server_tool: false })).toEqual({
      my: { disabledTools: ["server_tool"] },
    });
  });

  it("ignores a key that names no tool", () => {
    expect(
      orphanMcpToolFiltersToRulesync({}, { plain: true, trailing_: true, _lead: true }),
    ).toEqual({});
  });

  it("returns nothing when there is no tools map", () => {
    expect(orphanMcpToolFiltersToRulesync({ a: {} }, undefined)).toEqual({});
  });
});
