import { describe, expect, it } from "vite-plus/test";

import * as v from "../utils/valibot.js";
import { McpServerSchema, isEnvVarEntryArray, isMcpServers } from "./mcp.js";

describe("isMcpServers", () => {
  it("should return true for a plain object", () => {
    expect(isMcpServers({ foo: { command: "npx" } })).toBe(true);
    expect(isMcpServers({})).toBe(true);
  });

  it("should return false for arrays", () => {
    expect(isMcpServers([])).toBe(false);
    expect(isMcpServers([{ command: "npx" }])).toBe(false);
  });

  it("should return false for null, undefined, and non-objects", () => {
    expect(isMcpServers(null)).toBe(false);
    expect(isMcpServers(undefined)).toBe(false);
    expect(isMcpServers("x")).toBe(false);
    expect(isMcpServers(1)).toBe(false);
    expect(isMcpServers(true)).toBe(false);
  });
});

describe("McpServerSchema", () => {
  it("should accept valid uppercase envVars names", () => {
    const result = v.safeParse(McpServerSchema, {
      command: "node",
      envVars: ["OPENAI_API_KEY", "_PRIVATE", "KEY_123"],
    });
    expect(result.success).toBe(true);
  });

  it("should accept valid lowercase envVars names (POSIX compliant)", () => {
    const result = v.safeParse(McpServerSchema, {
      command: "node",
      envVars: ["openai_api_key", "_private_key"],
    });
    expect(result.success).toBe(true);
  });

  it("should reject envVars names starting with a digit", () => {
    const result = v.safeParse(McpServerSchema, {
      command: "node",
      envVars: ["1BAD"],
    });
    expect(result.success).toBe(false);
  });

  it("should reject envVars names with invalid characters like dashes", () => {
    const result = v.safeParse(McpServerSchema, {
      command: "node",
      envVars: ["HAS-DASH"],
    });
    expect(result.success).toBe(false);
  });

  it("should reject empty envVars names", () => {
    const result = v.safeParse(McpServerSchema, {
      command: "node",
      envVars: [""],
    });
    expect(result.success).toBe(false);
  });

  it("should accept the WebSocket transport (type/transport: ws)", () => {
    const result = v.safeParse(McpServerSchema, {
      type: "ws",
      transport: "ws",
      url: "wss://mcp.example.com/socket",
      headers: { Authorization: "Bearer token" },
    });
    expect(result.success).toBe(true);
  });

  it("should accept streamable-http as an alias of http (type/transport)", () => {
    const result = v.safeParse(McpServerSchema, {
      type: "streamable-http",
      transport: "streamable-http",
      url: "https://mcp.example.com/mcp",
    });
    expect(result.success).toBe(true);
  });

  it("should still accept the existing http/stdio/sse/local transports", () => {
    for (const type of ["local", "stdio", "sse", "http"] as const) {
      expect(v.safeParse(McpServerSchema, { type, transport: type }).success).toBe(true);
    }
  });

  it("should reject an unknown transport value", () => {
    const result = v.safeParse(McpServerSchema, { type: "grpc" });
    expect(result.success).toBe(false);
  });
});

describe("envVars entries", () => {
  it("should accept bare names and the object form naming a source", () => {
    const result = v.safeParse(McpServerSchema, {
      command: "uvx",
      envVars: [
        "LOCAL_TOKEN",
        { name: "REMOTE_TOKEN", source: "remote" },
        { name: "L", source: "local" },
      ],
    });
    expect(result.success).toBe(true);
  });

  it("should reject an object entry carrying a key Codex would not accept", () => {
    // Upstream deny_unknown_fields: one stray key rejects the whole config.toml.
    expect(
      v.safeParse(McpServerSchema, { command: "uvx", envVars: [{ name: "A", extra: 1 }] }).success,
    ).toBe(false);
  });

  it("should reject an unknown source and a non-name entry", () => {
    expect(
      v.safeParse(McpServerSchema, { command: "uvx", envVars: [{ name: "A", source: "bogus" }] })
        .success,
    ).toBe(false);
    expect(
      v.safeParse(McpServerSchema, { command: "uvx", envVars: [{ source: "remote" }] }).success,
    ).toBe(false);
    expect(v.safeParse(McpServerSchema, { command: "uvx", envVars: ["1BAD"] }).success).toBe(false);
  });
});

describe("isEnvVarEntryArray", () => {
  it("should agree with the schema, so import cannot write what generate rejects", () => {
    expect(isEnvVarEntryArray(["A", { name: "B", source: "remote" }])).toBe(true);
    expect(isEnvVarEntryArray([{ name: "A", source: "bogus" }])).toBe(false);
    expect(isEnvVarEntryArray([{ name: "A", extra: 1 }])).toBe(false);
    expect(isEnvVarEntryArray("A")).toBe(false);
  });
});
