import { PassThrough } from "node:stream";

import { McpServer as SdkMcpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod/mini";

import { setupTestDirectory } from "../test-utils/test-directories.js";
import { createMcpServer } from "./protocol.js";
import { createRulesyncMcpServer } from "./server.js";
import { serveStdio } from "./stdio.js";
import { rulesyncTool } from "./tools.js";

const RULESYNC_TOOL = "rulesyncTool";
const INITIALIZE_PARAMS = {
  protocolVersion: "2025-11-25",
  capabilities: { roots: { listChanged: true } },
  clientInfo: { name: "client", version: "1.0.0" },
};
const LIST_RULES = { feature: "rule", operation: "list" };

function request({ method, params, id = 1 }: { method: string; params?: unknown; id?: unknown }) {
  return { jsonrpc: "2.0", id, method, params };
}

function call(params?: unknown) {
  return request({ method: "tools/call", params });
}

/**
 * Send one line to a server, then a ping, and return what it wrote before the
 * ping's answer. The ping shows that a message was ignored, without a timeout.
 */
async function exchange({
  connect,
  line,
}: {
  connect: (streams: { input: PassThrough; output: PassThrough }) => void;
  line: string;
}): Promise<string> {
  const input = new PassThrough();
  const output = new PassThrough();
  const marker = '"id":"end-of-exchange"';
  // A tool call can be answered after the ping, so its response is waited for.
  const lineCount = line.includes('"method":"tools/call"') ? 2 : 1;
  let written = "";
  const done = new Promise<void>((resolve) => {
    output.on("data", (chunk: Buffer) => {
      written += chunk.toString();
      if (written.includes(marker) && written.split("\n").length > lineCount) resolve();
    });
  });
  connect({ input, output });
  input.write(`${line}\n${JSON.stringify(request({ method: "ping", id: "end-of-exchange" }))}\n`);
  await done;
  input.end();
  return written
    .split("\n")
    .filter((text) => !text.includes(marker))
    .join("\n");
}

describe("createMcpServer", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  async function exchangeWithOurs(line: string): Promise<string> {
    return await exchange({
      line,
      connect: ({ input, output }) => {
        void serveStdio({ server: createRulesyncMcpServer({ version: "1.2.3" }), input, output });
      },
    });
  }

  async function exchangeWithSdk(line: string): Promise<string> {
    const initialized: unknown = await createRulesyncMcpServer({ version: "1.2.3" }).handleMessage(
      request({ method: "initialize", params: INITIALIZE_PARAMS }),
    );
    const { instructions } = z
      .object({ result: z.object({ instructions: z.string() }) })
      .parse(initialized).result;
    const server = new SdkMcpServer(
      { name: "Rulesync MCP Server", version: "1.2.3" },
      { instructions },
    );
    server.registerTool(
      rulesyncTool.name,
      { description: rulesyncTool.description, inputSchema: rulesyncTool.parameters },
      async (args) => ({ content: [{ type: "text", text: await rulesyncTool.execute(args) }] }),
    );
    return await exchange({
      line,
      connect: ({ input, output }) => {
        void server.connect(new StdioServerTransport(input, output));
      },
    });
  }

  describe("answers byte for byte like a server built on the MCP SDK", () => {
    const answered: [string, unknown][] = [
      ...[...SUPPORTED_PROTOCOL_VERSIONS, "2026-07-28", "1.0.0", ""].map(
        (protocolVersion): [string, unknown] => [
          `initialize with version "${protocolVersion}"`,
          request({ method: "initialize", params: { ...INITIALIZE_PARAMS, protocolVersion } }),
        ],
      ),
      ["initialize without params", request({ method: "initialize" })],
      ["initialize with empty params", request({ method: "initialize", params: {} })],
      [
        "initialize with a numeric version",
        request({ method: "initialize", params: { ...INITIALIZE_PARAMS, protocolVersion: 1 } }),
      ],
      [
        "initialize with capabilities that are not an object",
        request({ method: "initialize", params: { ...INITIALIZE_PARAMS, capabilities: [] } }),
      ],
      [
        "initialize with an incomplete clientInfo",
        request({ method: "initialize", params: { ...INITIALIZE_PARAMS, clientInfo: {} } }),
      ],
      ["ping", request({ method: "ping" })],
      ["ping with params", request({ method: "ping", params: { extra: true } })],
      ...["text", "", "1", 0, -1, Number.MAX_SAFE_INTEGER].map((id): [string, unknown] => [
        `the id ${JSON.stringify(id)}`,
        request({ method: "ping", id }),
      ]),
      ["tools/list before initialize", request({ method: "tools/list" })],
      ["tools/list with a cursor", request({ method: "tools/list", params: { cursor: "a" } })],
      ["tools/list with a bad cursor", request({ method: "tools/list", params: { cursor: 1 } })],
      ["a successful call", call({ name: RULESYNC_TOOL, arguments: LIST_RULES })],
      [
        "a call with a progress token",
        call({ name: RULESYNC_TOOL, arguments: LIST_RULES, _meta: { progressToken: 5 } }),
      ],
      [
        "a call that throws",
        call({ name: RULESYNC_TOOL, arguments: { feature: "permissions", operation: "put" } }),
      ],
      [
        "a call that throws a schema error",
        call({
          name: RULESYNC_TOOL,
          arguments: {
            feature: "rule",
            operation: "put",
            targetPathFromCwd: ".rulesync/rules/a.md",
            frontmatter: { root: "yes" },
            body: "x",
          },
        }),
      ],
      ["a call without arguments", call({ name: RULESYNC_TOOL })],
      [
        "a call with invalid nested arguments",
        call({
          name: RULESYNC_TOOL,
          arguments: { feature: "none", operation: "run", generateOptions: { targets: [1, "x"] } },
        }),
      ],
      ["a call with null arguments", call({ name: RULESYNC_TOOL, arguments: null })],
      ["a call with array arguments", call({ name: RULESYNC_TOOL, arguments: [] })],
      ["a call without params", call()],
      ["a call without a name", call({})],
      ["a call of an unknown tool", call({ name: "nope", arguments: {} })],
      ["a call as a task", call({ name: RULESYNC_TOOL, arguments: LIST_RULES, task: {} })],
      ["a call as a malformed task", call({ name: RULESYNC_TOOL, task: { ttl: "1" } })],
      ["an unknown method", request({ method: "nope" })],
      ["the discovery probe of newer clients", request({ method: "server/discover" })],
      ["a method of an absent capability", request({ method: "resources/list" })],
      ["a method named like an object member", request({ method: "constructor" })],
      ["a notification method sent with an id", request({ method: "notifications/initialized" })],
    ];

    it.each(answered)("%s", async (_name, message) => {
      const line = JSON.stringify(message);
      const actual = await exchangeWithOurs(line);

      expect(actual).not.toBe("");
      expect(actual).toBe(await exchangeWithSdk(line));
    });

    const ignored: [string, string][] = [
      ["an empty line", ""],
      ["broken JSON", '{"jsonrpc":"2.0",'],
      ["a byte order mark", `\uFEFF${JSON.stringify(request({ method: "nope" }))}`],
      ["a scalar", "1"],
      ["a batch", JSON.stringify([request({ method: "nope" })])],
      ["an empty batch", "[]"],
      ["a missing jsonrpc member", '{"id":1,"method":"nope"}'],
      ["another JSON-RPC version", '{"jsonrpc":"1.0","id":1,"method":"nope"}'],
      ...[null, 1.5, true, {}, [], Number.MAX_SAFE_INTEGER + 1].map((id): [string, string] => [
        `the id ${JSON.stringify(id)}`,
        JSON.stringify(request({ method: "nope", id })),
      ]),
      ["params that are an array", '{"jsonrpc":"2.0","id":1,"method":"nope","params":[]}'],
      [
        "a progress token that is an object",
        '{"jsonrpc":"2.0","id":1,"method":"nope","params":{"_meta":{"progressToken":{}}}}',
      ],
      ["an unknown member", '{"jsonrpc":"2.0","id":1,"method":"nope","extra":1}'],
      ["a result", '{"jsonrpc":"2.0","id":1,"result":{}}'],
      ["an error", '{"jsonrpc":"2.0","id":1,"error":{"code":1,"message":"x"}}'],
      ["the initialized notification", '{"jsonrpc":"2.0","method":"notifications/initialized"}'],
      ["an unknown notification", '{"jsonrpc":"2.0","method":"notifications/nope"}'],
      ["a cancellation of nothing", '{"jsonrpc":"2.0","method":"notifications/cancelled"}'],
    ];

    it.each(ignored)("ignores %s", async (_name, line) => {
      expect(await exchangeWithSdk(line)).toBe("");
      expect(await exchangeWithOurs(line)).toBe("");
    });
  });

  it("does not find a tool named like an object member", async () => {
    const response = await createRulesyncMcpServer({ version: "1" }).handleMessage(
      call({ name: "constructor" }),
    );

    expect(response).toMatchObject({
      result: {
        content: [{ type: "text", text: "MCP error -32602: Tool constructor not found" }],
        isError: true,
      },
    });
  });

  describe("with a tool the test controls", () => {
    const execute = vi.fn<(args: { key: string }) => Promise<string>>();

    function createServer() {
      return createMcpServer({
        name: "test",
        version: "1",
        instructions: "",
        tool: {
          name: "tool",
          description: "",
          parameters: z.object({ key: z.string() }),
          execute,
        },
      });
    }

    function callWithId(id: unknown) {
      return request({
        method: "tools/call",
        id,
        params: { name: "tool", arguments: { key: "a", unknown: 1 } },
      });
    }

    function cancellation(requestId: unknown) {
      return { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } };
    }

    beforeEach(() => {
      execute.mockReset();
    });

    it("passes the parsed arguments", async () => {
      execute.mockResolvedValue("done");
      await createServer().handleMessage(callWithId(1));

      expect(execute).toHaveBeenCalledWith({ key: "a" });
    });

    it("does not run a call sent as a notification", async () => {
      const { id: _id, ...notification } = callWithId(1);

      expect(await createServer().handleMessage(notification)).toBeUndefined();
      expect(execute).not.toHaveBeenCalled();
    });

    it("returns a thrown value that is not an Error as text", async () => {
      execute.mockRejectedValue("plain");

      expect(await createServer().handleMessage(callWithId(1))).toMatchObject({
        result: { content: [{ type: "text", text: "plain" }], isError: true },
      });
    });

    it.each([0, "", 7, "seven"])("drops the response of a cancelled call %j", async (id) => {
      const { promise, resolve } = Promise.withResolvers<string>();
      execute.mockReturnValue(promise);
      const server = createServer();
      const response = server.handleMessage(callWithId(id));
      await server.handleMessage(cancellation(id));
      resolve("done");

      expect(await response).toBeUndefined();
    });

    it("cancels only the call with the same id and type of id", async () => {
      const { promise, resolve } = Promise.withResolvers<string>();
      execute.mockReturnValue(promise);
      const server = createServer();
      const responses = [server.handleMessage(callWithId(1)), server.handleMessage(callWithId(2))];
      await server.handleMessage(cancellation("1"));
      await server.handleMessage(cancellation(2));
      await server.handleMessage(cancellation({}));
      resolve("done");

      const [first, second] = await Promise.all(responses);
      expect(first).toMatchObject({ id: 1, result: { content: [{ text: "done" }] } });
      expect(second).toBeUndefined();
    });

    it("answers a call whose id was cancelled in an earlier call", async () => {
      execute.mockResolvedValue("done");
      const server = createServer();
      await server.handleMessage(callWithId(1));
      await server.handleMessage(cancellation(1));

      expect(await server.handleMessage(callWithId(1))).toMatchObject({ id: 1 });
    });
  });
});
