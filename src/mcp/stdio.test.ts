import { PassThrough, Writable } from "node:stream";

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { JsonRpcResponse } from "./protocol.js";
import { MAX_MESSAGE_BYTES, MAX_UNREAD_OUTPUT_BYTES, serveStdio } from "./stdio.js";

const handleMessage = vi.fn<(message: unknown) => Promise<JsonRpcResponse | undefined>>();

function response(id: number): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result: {} };
}

function start(output: Writable = new PassThrough()) {
  const input = new PassThrough();
  const closed = serveStdio({ server: { handleMessage }, input, output });
  return { input, output, closed };
}

async function readAll(output: Writable): Promise<string> {
  if (!(output instanceof PassThrough)) throw new Error("not readable");
  output.end();
  let text = "";
  for await (const chunk of output) text += String(chunk);
  return text;
}

function receivedMessages(): unknown[] {
  return handleMessage.mock.calls.map(([message]) => message);
}

describe("serveStdio", () => {
  beforeEach(() => {
    handleMessage.mockReset();
    handleMessage.mockResolvedValue(undefined);
  });

  it("reads several messages from one chunk, with LF and CRLF line ends", async () => {
    const { input, closed } = start();
    input.end('{"a":1}\n{"a":2}\r\n\n{"a":3}\n');
    await closed;

    expect(receivedMessages()).toEqual([{ a: 1 }, { a: 2 }, undefined, { a: 3 }]);
  });

  it("joins a message split into single bytes, also within a character", async () => {
    const message = { text: "日本語 🚀 é" };
    const { input, closed } = start();
    for (const byte of Buffer.from(`${JSON.stringify(message)}\r\n${JSON.stringify(message)}\n`)) {
      input.write(Buffer.from([byte]));
    }
    input.end();
    await closed;

    expect(receivedMessages()).toEqual([message, message]);
  });

  it("ignores a last line without a line end", async () => {
    const { input, closed } = start();
    input.end('{"a":1}\n{"a":2}');
    await closed;

    expect(receivedMessages()).toEqual([{ a: 1 }]);
  });

  it("writes each response on a line of its own, as the calls finish", async () => {
    const first = Promise.withResolvers<JsonRpcResponse>();
    handleMessage.mockReturnValueOnce(first.promise).mockImplementationOnce(async () => {
      setImmediate(() => {
        first.resolve(response(1));
      });
      return { jsonrpc: "2.0", id: 2, result: { text: "a\nb" } };
    });
    const { input, output, closed } = start();
    input.end("1\n2\n");
    await closed;

    expect(await readAll(output)).toBe(
      '{"jsonrpc":"2.0","id":2,"result":{"text":"a\\nb"}}\n{"jsonrpc":"2.0","id":1,"result":{}}\n',
    );
  });

  it("finishes the running calls and writes their responses after the input ends", async () => {
    const call = Promise.withResolvers<JsonRpcResponse>();
    handleMessage.mockReturnValue(call.promise);
    const { input, output, closed } = start();
    let isClosed = false;
    void closed.then(() => {
      isClosed = true;
    });
    input.end("1\n");
    await new Promise((resolve) => input.once("close", resolve));
    await new Promise(setImmediate);
    expect(isClosed).toBe(false);

    call.resolve(response(1));
    await closed;

    expect(await readAll(output)).toBe(`${JSON.stringify(response(1))}\n`);
  });

  it("answers a result that cannot be serialized with an error and keeps serving", async () => {
    const slow = Promise.withResolvers<JsonRpcResponse>();
    const tooLong = {
      toJSON: () => {
        throw new RangeError("Invalid string length");
      },
    };
    handleMessage
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce({ jsonrpc: "2.0", id: 2, result: { tooLong } })
      .mockResolvedValueOnce(response(3));
    const { input, output, closed } = start();
    input.write("1\n2\n");
    await new Promise(setImmediate);
    input.end("3\n");
    await new Promise(setImmediate);
    slow.resolve(response(1));
    await closed;

    const lines = (await readAll(output)).trimEnd().split("\n");
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      {
        jsonrpc: "2.0",
        id: 2,
        error: { code: -32603, message: "The response could not be serialized" },
      },
      response(3),
      response(1),
    ]);
  });

  it("delivers everything, in order, to a client that reads slowly", async () => {
    let written = "";
    const slowOutput = new Writable({
      highWaterMark: 1,
      write(chunk: Buffer, _encoding, callback) {
        written += chunk.toString();
        setImmediate(callback);
      },
    });
    const ids = Array.from({ length: 200 }, (_, index) => index);
    handleMessage.mockImplementation(async (id) => response(Number(id)));
    const { input, closed } = start(slowOutput);
    input.end(ids.map((id) => `${id}\n`).join(""));
    await closed;

    expect(written).toBe(ids.map((id) => `${JSON.stringify(response(id))}\n`).join(""));
  });

  it("stops reading, but finishes the running calls, once the output fails", async () => {
    const running = Promise.withResolvers<JsonRpcResponse>();
    handleMessage.mockResolvedValueOnce(response(1)).mockReturnValueOnce(running.promise);
    const { input, closed } = start(
      new Writable({
        write(_chunk, _encoding, callback) {
          callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
        },
      }),
    );
    input.write("1\n2\n");
    await new Promise((resolve) => input.once("close", resolve));
    let isClosed = false;
    void closed.then(() => {
      isClosed = true;
    });
    await new Promise(setImmediate);
    expect(isClosed).toBe(false);

    running.resolve(response(2));

    await expect(closed).resolves.toBeUndefined();
  });

  it("gives up on a client that stops reading, once the running calls ended", async () => {
    const running = Promise.withResolvers<JsonRpcResponse>();
    const text = "a".repeat(MAX_UNREAD_OUTPUT_BYTES / 2);
    handleMessage
      .mockImplementation(async (id) => ({ jsonrpc: "2.0", id: Number(id), result: { text } }))
      .mockReturnValueOnce(running.promise);
    let writes = 0;
    const { input, closed } = start(
      new Writable({
        write() {
          // Never done: nobody reads the pipe behind it.
          writes++;
        },
      }),
    );
    input.write("0\n1\n2\n3\n4\n");
    await new Promise((resolve) => input.once("close", resolve));
    let isClosed = false;
    void closed.catch(() => {
      isClosed = true;
    });
    await new Promise(setImmediate);
    expect(isClosed).toBe(false);
    running.resolve(response(0));

    await expect(closed).rejects.toThrow("left more than 67108864 bytes of output unread");
    expect(writes).toBe(1);
  });

  it("ends when reading the input fails", async () => {
    const { input, closed } = start();
    input.destroy(new Error("read ECONNRESET"));

    await expect(closed).resolves.toBeUndefined();
  });

  it("accepts a message of the maximum size", async () => {
    const { input, closed } = start();
    const text = "a".repeat(MAX_MESSAGE_BYTES - 2);
    input.write(`"${text}"`);
    input.end("\n");
    await closed;

    expect(receivedMessages()).toEqual([text]);
  });

  it.each([
    ["with a line end", "\n"],
    ["without a line end", ""],
  ])("stops at a message over the maximum size %s", async (_name, lineEnd) => {
    handleMessage.mockResolvedValue(response(1));
    const { input, output, closed } = start();
    input.write("1\n");
    input.write(`"${"a".repeat(MAX_MESSAGE_BYTES)}"${lineEnd}`);

    await expect(closed).rejects.toThrow("exceeds the maximum of 10485760 bytes");
    expect(input.destroyed).toBe(true);
    expect(receivedMessages()).toEqual([1]);
    expect(await readAll(output)).toBe(`${JSON.stringify(response(1))}\n`);
  });
});
