import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import type { McpServers } from "../../types/mcp.js";
import { writeFileContent } from "../../utils/file.js";
import { parseJsonc } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { BbMcp } from "./bb-mcp.js";
import { ClaudecodeMcp } from "./claudecode-mcp.js";
import { CodebuddyMcp } from "./codebuddy-mcp.js";
import { CommandcodeMcp } from "./commandcode-mcp.js";
import { CopilotMcp } from "./copilot-mcp.js";
import {
  convertFromPassThroughMcpServers,
  parseMcpJsonObjectOrThrow,
  splitArrayCommandsInMcpServers,
} from "./mcp-json-config.js";
import { QoderMcp } from "./qoder-mcp.js";
import { QodercnMcp } from "./qodercn-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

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

describe("splitArrayCommandsInMcpServers", () => {
  const makeLogger = () => {
    const warn = vi.fn();
    return { logger: { warn } as unknown as Logger, warn };
  };

  const split = (mcpServers: Record<string, unknown>, logger?: Logger) =>
    splitArrayCommandsInMcpServers({
      mcpServers: mcpServers as McpServers,
      toolName: "Tool",
      relativePath: ".mcp.json",
      logger,
    });

  it("splits an array command into a string command and args", () => {
    const { logger, warn } = makeLogger();

    expect(split({ s: { command: ["npx", "-y", "server"] } }, logger)).toEqual({
      s: { command: "npx", args: ["-y", "server"] },
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps existing args after the arguments split off the command", () => {
    expect(split({ s: { command: ["npx", "-y", "server"], args: ["--port", "1"] } })).toEqual({
      s: { command: "npx", args: ["-y", "server", "--port", "1"] },
    });
  });

  it("writes no args for a one-member array without args, and keeps authored empty args", () => {
    expect(split({ a: { command: ["node"] }, b: { command: ["node"], args: [] } })).toEqual({
      a: { command: "node" },
      b: { command: "node", args: [] },
    });
  });

  it("puts args after command, or where the server already has it, and keeps other keys", () => {
    const result = split({
      a: { type: "stdio", command: ["node", "a.js"], env: { A: "1" }, disabled: true },
      b: { args: ["x"], env: { A: "1" }, command: ["node", "b.js"] },
    });

    expect(JSON.stringify(result)).toBe(
      JSON.stringify({
        a: { type: "stdio", command: "node", args: ["a.js"], env: { A: "1" }, disabled: true },
        b: { args: ["b.js", "x"], env: { A: "1" }, command: "node" },
      }),
    );
  });

  it("returns a server with a string or absent command as it is", () => {
    const servers = {
      stdio: { command: "npx", args: ["-y", "server"] },
      remote: { type: "http", url: "https://example.com/mcp" },
    };
    const { logger, warn } = makeLogger();

    const result = split(servers, logger);

    expect(result).toEqual(servers);
    expect(result.stdio).toBe(servers.stdio);
    expect(result.remote).toBe(servers.remote);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty array", { command: [] }, "is empty", "Write `command` as"],
    ["a non-string member", { command: ["node", 1] }, "not a string", "Write `command` as"],
    ["a non-string first member", { command: [null, "x"] }, "not a string", "Write `command` as"],
    [
      "an empty first member",
      { command: ["", "x"] },
      "starts with an empty string",
      "Write `command` as",
    ],
    [
      "args that is not a list",
      { command: ["node", "x"], args: "y" },
      "`args` is not a list",
      "Write `args` as a list of strings, or remove it.",
    ],
  ])("warns about, and writes as authored, %s", (_label, server, reason, advice) => {
    const { logger, warn } = makeLogger();

    const result = split({ ok: { command: ["node", "x"] }, broken: server }, logger);

    expect(result).toEqual({ ok: { command: "node", args: ["x"] }, broken: server });
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]?.[0]);
    expect(message).toContain('Tool MCP: server "broken" in .mcp.json');
    expect(message).toContain(reason);
    expect(message).toContain(advice);
    // One piece of advice only: the one that fits the reason.
    expect(message.match(/Write `/g)).toHaveLength(1);
  });

  it("drops an own __proto__ key of a server instead of making it the prototype", () => {
    const servers = JSON.parse(
      '{"s":{"command":["node","x"],"__proto__":{"polluted":true},"constructor":1,"env":{"A":"1"}}}',
    );

    const result = split(servers);

    expect(Object.getPrototypeOf(result.s)).toBe(Object.prototype);
    expect(Object.keys(result.s ?? {})).toEqual(["command", "args", "env"]);
    expect("polluted" in (result.s ?? {})).toBe(false);
  });

  it("quotes the server name in the warning", () => {
    const { logger, warn } = makeLogger();

    split({ "a\nb": { command: [] } }, logger);

    expect(String(warn.mock.calls[0]?.[0])).not.toContain("\n");
  });

  it("keeps a server named like an inherited property as an own entry", () => {
    const servers = JSON.parse('{"__proto__":{"command":["node","x"]}}');

    const result = split(servers);

    expect(Object.keys(result)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  });
});

describe("the Claude-format .mcp.json writers", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
  });

  const writers = [
    ["claudecode", ClaudecodeMcp],
    ["codebuddy", CodebuddyMcp],
    ["commandcode", CommandcodeMcp],
    ["qoder", QoderMcp],
    ["qodercn", QodercnMcp],
    ["bb", BbMcp],
    ["copilot", CopilotMcp],
  ] as const;

  const authored = {
    inline: { command: ["npx", "-y", "server"] },
    inlineWithArgs: {
      type: "stdio",
      command: ["node", "--inspect", "./server.js"],
      args: ["--port", "1"],
      env: { A: "${A:-1}" },
    },
    single: { command: ["server"] },
    plain: { command: "npx", args: ["-y", "other"] },
    remote: { type: "http", url: "https://example.com/mcp" },
    empty: { command: [] },
  };

  const written = {
    inline: { command: "npx", args: ["-y", "server"] },
    inlineWithArgs: {
      type: "stdio",
      command: "node",
      args: ["--inspect", "./server.js", "--port", "1"],
      env: { A: "${A:-1}" },
    },
    single: { command: "server" },
    plain: { command: "npx", args: ["-y", "other"] },
    remote: { type: "http", url: "https://example.com/mcp" },
    empty: { command: [] },
  };

  const makeRulesyncMcp = () =>
    new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: "mcp.json",
      fileContent: JSON.stringify({ mcpServers: authored }),
    });

  it("all write the project .mcp.json at the root", () => {
    for (const [, writer] of writers) {
      expect(writer.getSettablePaths()).toEqual({
        relativeDirPath: ".",
        relativeFilePath: ".mcp.json",
      });
    }
  });

  it("split an array command the same way, leaving byte-identical files", async () => {
    await writeFileContent(join(testDir, ".mcp.json"), JSON.stringify({ other: true }));

    const contents = new Map<string, string>();
    for (const [target, writer] of writers) {
      const mcp = await writer.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp(),
      });
      contents.set(target, mcp.getFileContent());
    }

    const claudecode = contents.get("claudecode");
    expect(claudecode).toBe(JSON.stringify({ other: true, mcpServers: written }, null, 2));
    for (const [target] of writers) {
      expect(contents.get(target), target).toBe(claudecode);
    }
  });

  it("each warn once about an array command that cannot be split", async () => {
    for (const [target, writer] of writers) {
      const warn = vi.fn();
      await writer.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp(),
        logger: { warn } as unknown as Logger,
      });

      const messages = warn.mock.calls.map((call) => String(call[0]));
      expect(messages, target).toHaveLength(1);
      expect(messages[0], target).toContain('"empty"');
    }
  });

  it("qoder and qodercn warn under their own names", async () => {
    const warnings = new Map<string, string>();
    for (const [target, writer] of [
      ["qoder", QoderMcp],
      ["qodercn", QodercnMcp],
    ] as const) {
      const warn = vi.fn();
      await writer.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp(),
        logger: { warn } as unknown as Logger,
      });
      warnings.set(target, String(warn.mock.calls[0]?.[0]));
    }

    expect(warnings.get("qoder")).toMatch(/^Qoder MCP: server "empty"/);
    expect(warnings.get("qodercn")).toMatch(/^Qoder CN MCP: server "empty"/);
    expect(warnings.get("qodercn")).toContain("and Qoder CN reads `command`");
  });

  it("read the split server back as a string command with its args", async () => {
    for (const [target, writer] of writers) {
      const generated = await writer.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp(),
      });
      await writeFileContent(join(testDir, ".mcp.json"), generated.getFileContent());

      const imported = (await writer.fromFile({ outputRoot: testDir })).toRulesyncMcp();
      const regenerated = await writer.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: imported,
      });

      expect(JSON.parse(imported.getFileContent()).mcpServers, target).toEqual(written);
      expect(regenerated.getFileContent(), target).toBe(generated.getFileContent());
    }
  });
});
