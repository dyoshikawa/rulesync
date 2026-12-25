import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as v from "../utils/valibot.js";
import { createMcpServer, MAX_ERROR_TEXT_LENGTH } from "./protocol.js";

function request({ method, params, id = 1 }: { method: string; params?: unknown; id?: unknown }) {
  return { jsonrpc: "2.0", id, method, params };
}

// The responses are compared with those of the MCP SDK in
// `src/e2e/e2e-mcp-server-parity.spec.ts`, in a process without the SDK.
describe("createMcpServer", () => {
  const execute = vi.fn<(args: { key: string }) => Promise<string>>();

  function createServer() {
    return createMcpServer({
      name: "test",
      version: "1",
      instructions: "",
      tool: {
        name: "tool",
        description: "",
        parameters: v.object({ key: v.string() }),
        inputSchema: {},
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

  it("does not find a tool named like an object member", async () => {
    expect(
      await createServer().handleMessage(
        request({ method: "tools/call", params: { name: "constructor" } }),
      ),
    ).toMatchObject({
      result: {
        content: [{ type: "text", text: "MCP error -32602: Tool constructor not found" }],
        isError: true,
      },
    });
  });

  it("cuts a long error of a tool short", async () => {
    execute.mockRejectedValue(new Error("a".repeat(MAX_ERROR_TEXT_LENGTH + 1)));

    expect(await createServer().handleMessage(callWithId(1))).toMatchObject({
      result: {
        content: [{ type: "text", text: `${"a".repeat(MAX_ERROR_TEXT_LENGTH)}…(truncated)` }],
        isError: true,
      },
    });
  });

  it("keeps the errors about a large invalid request short", async () => {
    const server = createMcpServer({
      name: "test",
      version: "1",
      instructions: "",
      tool: {
        name: "tool",
        description: "",
        parameters: v.record(v.string(), v.array(v.string())),
        inputSchema: {},
        execute: async () => "",
      },
    });
    const key = "k".repeat(1_000_000);
    const responses = [
      await server.handleMessage(
        request({
          method: "tools/call",
          params: { name: "tool", arguments: { [key]: Array.from({ length: 100_000 }, () => 1) } },
        }),
      ),
      await server.handleMessage(request({ method: "tools/call", params: { name: key } })),
      await server.handleMessage(
        request({ method: "tools/call", params: { name: 1, [key]: 1, arguments: [] } }),
      ),
    ];

    for (const response of responses) {
      expect(JSON.stringify(response).length).toBeLessThan(MAX_ERROR_TEXT_LENGTH + 1_000);
    }
    expect(JSON.stringify(responses[0])).toContain(
      String.raw`expected string, received number at [\"kkk`,
    );
  });

  it("answers an unknown method with an error", async () => {
    expect(await createServer().handleMessage(request({ method: "constructor" }))).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32601, message: "Method not found" },
    });
  });

  it.each([
    ["a batch", [request({ method: "ping" })]],
    ["a null id", request({ method: "ping", id: null })],
    ["no message", undefined],
  ])("ignores %s", async (_name, message) => {
    expect(await createServer().handleMessage(message)).toBeUndefined();
  });
});
