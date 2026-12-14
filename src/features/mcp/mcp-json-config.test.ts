import { describe, expect, it } from "vite-plus/test";

import { parseJsonc } from "../../utils/jsonc.js";
import { convertFromPassThroughMcpServers, parseMcpJsonObjectOrThrow } from "./mcp-json-config.js";

describe("parseMcpJsonObjectOrThrow", () => {
  it("returns the parsed root object", () => {
    expect(
      parseMcpJsonObjectOrThrow({
        fileContent: '{"mcpServers":{}}',
        relativePath: ".tool/mcp.json",
        label: "Tool",
        parse: JSON.parse,
      }),
    ).toEqual({ mcpServers: {} });
  });

  it("uses the given parser", () => {
    expect(
      parseMcpJsonObjectOrThrow({
        fileContent: '{\n  // comment\n  "a": 1,\n}',
        relativePath: ".tool/mcp.json",
        label: "Tool",
        parse: parseJsonc,
      }),
    ).toEqual({ a: 1 });
  });

  it("wraps a parse failure with the label, path and cause", () => {
    let thrown: unknown;
    try {
      parseMcpJsonObjectOrThrow({
        fileContent: "{not json",
        relativePath: ".tool/mcp.json",
        label: "Tool",
        parse: JSON.parse,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(
      /^Failed to parse Tool MCP config at \.tool\/mcp\.json: /,
    );
    expect((thrown as Error).cause).toBeInstanceOf(SyntaxError);
  });

  it.each(["null", "[]", "1", '"text"'])("rejects a non-object root: %s", (fileContent) => {
    expect(() =>
      parseMcpJsonObjectOrThrow({
        fileContent,
        relativePath: ".tool/mcp.json",
        label: "Tool",
        parse: JSON.parse,
      }),
    ).toThrow(
      new Error(
        "Failed to parse Tool MCP config at .tool/mcp.json: expected a JSON object at the root",
      ),
    );
  });
});

describe("convertFromPassThroughMcpServers", () => {
  it("passes servers through, dropping prototype-pollution keys and non-object entries", () => {
    const parsed: unknown = JSON.parse(
      JSON.stringify({
        git: { type: "stdio", command: "git-mcp", env: { A: "1" }, description: "Git" },
        remote: { type: "http", url: "https://example.com/mcp", headers: { X: "y" } },
        broken: "not-a-server",
        list: ["not", "a", "server"],
      }).replace('"broken"', '"__proto__":{"command":"evil"},"broken"'),
    );
    const nested: unknown = JSON.parse('{"git":{"command":"git-mcp","__proto__":{"x":1}}}');

    expect(convertFromPassThroughMcpServers(parsed)).toEqual({
      git: { type: "stdio", command: "git-mcp", env: { A: "1" }, description: "Git" },
      remote: { type: "http", url: "https://example.com/mcp", headers: { X: "y" } },
    });
    const result = convertFromPassThroughMcpServers(nested);
    expect(result).toEqual({ git: { command: "git-mcp" } });
    expect(Object.hasOwn(result.git ?? {}, "__proto__")).toBe(false);
  });

  it.each([undefined, null, "servers", ["a"], 1])(
    "yields no servers for a value that is not a server map: %s",
    (value) => {
      expect(convertFromPassThroughMcpServers(value)).toEqual({});
    },
  );
});
