import type { Readable, Writable } from "node:stream";

import { INTERNAL_ERROR, type JsonRpcResponse, type McpServer } from "./protocol.js";

/** The longest message accepted, which also bounds the memory a line can take. */
export const MAX_MESSAGE_BYTES = 10 * 1024 * 1024; // 10MB

/**
 * How much output may wait for the client to read it before the server takes
 * the client for stuck and stops. A response is always accepted while less than
 * this is waiting, whatever its own size.
 */
export const MAX_UNREAD_OUTPUT_BYTES = 64 * 1024 * 1024; // 64MB

const LINE_FEED = 0x0a;
const INITIAL_BUFFER_BYTES = 1024;

/**
 * Splits a byte stream into lines. It works on bytes, not on text, so that a
 * character split across two chunks is decoded only once it is complete.
 */
class LineSplitter {
  // The unfinished line is `partial[0..partialLength)`. The buffer doubles when
  // full, so a line arriving in many small chunks costs linear time and memory.
  private partial = Buffer.alloc(0);
  private partialLength = 0;

  *push(chunk: Buffer): Generator<string> {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(LINE_FEED, start);
      const piece = chunk.subarray(start, end === -1 ? chunk.length : end);
      if (this.partialLength + piece.length > MAX_MESSAGE_BYTES) {
        throw new Error(`MCP message exceeds the maximum of ${MAX_MESSAGE_BYTES} bytes`);
      }
      if (end === -1) {
        this.append(piece);
        return;
      }
      yield this.takeLine(piece);
      start = end + 1;
    }
  }

  private append(piece: Buffer): void {
    const length = this.partialLength + piece.length;
    if (length > this.partial.length) {
      const grown = Buffer.allocUnsafe(
        Math.max(length, this.partial.length * 2, INITIAL_BUFFER_BYTES),
      );
      this.partial.copy(grown, 0, 0, this.partialLength);
      this.partial = grown;
    }
    piece.copy(this.partial, this.partialLength);
    this.partialLength = length;
  }

  private takeLine(lastPiece: Buffer): string {
    if (this.partialLength === 0) return lastPiece.toString("utf8");
    this.append(lastPiece);
    const line = this.partial.toString("utf8", 0, this.partialLength);
    this.partial = Buffer.alloc(0);
    this.partialLength = 0;
    return line;
  }
}

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    // Not a message, and `undefined` is ignored like any other non-message.
    return undefined;
  }
}

/** Encode a response, or an error in its place when it is too long for a string. */
function serializeResponse(response: JsonRpcResponse): string {
  try {
    return `${JSON.stringify(response)}\n`;
  } catch {
    const error = { code: INTERNAL_ERROR, message: "The response could not be serialized" };
    return `${JSON.stringify({ jsonrpc: "2.0", id: response.id, error })}\n`;
  }
}

/**
 * Serve MCP over a pair of streams, one JSON-RPC message per line.
 *
 * Requests run concurrently and are answered as they finish. Resolves once the
 * client has closed either stream and the calls still running have ended, so no
 * call is cut off while it writes files. Rejects, also after those calls, when
 * the client sends a message over `MAX_MESSAGE_BYTES` or leaves more than
 * `MAX_UNREAD_OUTPUT_BYTES` unread.
 */
export async function serveStdio({
  server,
  input,
  output,
}: {
  server: McpServer;
  input: Readable;
  output: Writable;
}): Promise<void> {
  const pending = new Set<Promise<void>>();
  let outputFailed = false;
  let fatalError: unknown;
  // Resolves when the server gives up on the client: what it has not read by
  // then is not waited for.
  const abandoned = Promise.withResolvers<void>();

  // The client is gone (EPIPE): there is nobody left to serve. The listener
  // stays on, because an error without one would crash the process.
  output.on("error", () => {
    outputFailed = true;
    input.destroy();
  });

  // The stream queues what the client is not ready to read. Pausing the input
  // meanwhile could deadlock with a client that writes before it reads, so the
  // queue has a limit instead.
  const send = async (line: string): Promise<void> => {
    if (output.writableLength > MAX_UNREAD_OUTPUT_BYTES) {
      fatalError ??= new Error(
        `The MCP client left more than ${MAX_UNREAD_OUTPUT_BYTES} bytes of output unread`,
      );
      outputFailed = true;
      input.destroy();
      output.destroy();
      abandoned.resolve();
      return;
    }
    const written = new Promise<void>((resolve) => {
      output.write(line, () => {
        resolve();
      });
    });
    await Promise.race([written, abandoned.promise]);
  };

  // Never rejects: `handleMessage`, `serializeResponse` and `send` do not.
  const handleLine = async (line: string): Promise<void> => {
    const response = await server.handleMessage(parseJson(line));
    if (response && !outputFailed) await send(serializeResponse(response));
  };

  const splitter = new LineSplitter();

  const readChunk = (chunk: Buffer): void => {
    try {
      for (const line of splitter.push(chunk)) {
        const task = handleLine(line);
        pending.add(task);
        void task.finally(() => pending.delete(task));
      }
    } catch (error) {
      fatalError = error;
      input.destroy();
    }
  };

  await new Promise<void>((resolve) => {
    input.on("data", readChunk);
    input.on("end", resolve);
    // A failed read means the client is gone, just as the end of the input does.
    input.on("error", () => {
      resolve();
    });
    input.on("close", resolve);
  });

  await Promise.all(pending);
  if (fatalError !== undefined) throw fatalError;
}
