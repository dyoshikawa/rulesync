import { truncateText } from "../utils/truncate.js";
import * as v from "../utils/valibot.js";

/**
 * The handshake-based MCP revisions this server speaks, newest first. A client
 * asking for any other version is offered the newest one and decides for itself
 * whether to go on. Revisions from 2026-07-28 on have no handshake; a client of
 * those probes with `server/discover` and falls back to `initialize` on the
 * "Method not found" it gets here.
 */
const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
] as const;

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

/**
 * The most characters of an error sent to the client. An error can quote the
 * request or list every problem with it, and a request may be 10MB long.
 */
export const MAX_ERROR_TEXT_LENGTH = 10_000;

const requestIdSchema = v.union([v.string(), v.pipe(v.number(), v.safeInteger())]);

const paramsSchema = v.looseObject({
  _meta: v.optional(
    v.looseObject({
      progressToken: v.optional(v.union([v.string(), v.pipe(v.number(), v.safeInteger())])),
    }),
  ),
});

// Strict, so that a request without a usable id is not taken for a notification.
const requestSchema = v.strictObject({
  jsonrpc: v.literal("2.0"),
  id: requestIdSchema,
  method: v.string(),
  params: v.optional(paramsSchema),
});

const notificationSchema = v.strictObject({
  jsonrpc: v.literal("2.0"),
  method: v.string(),
  params: v.optional(paramsSchema),
});

// The schemas below include the `params` level so that the paths in their error
// messages start from the request, e.g. `["params", "name"]`.
const initializeSchema = v.object({
  params: v.looseObject({
    protocolVersion: v.string(),
    // Never acted on: this server sends the client no requests.
    capabilities: v.looseObject({}),
    clientInfo: v.looseObject({ name: v.string(), version: v.string() }),
  }),
});

const listToolsSchema = v.object({
  params: v.optional(v.looseObject({ cursor: v.optional(v.string()) })),
});

const callToolSchema = v.object({
  params: v.looseObject({
    task: v.optional(v.looseObject({ ttl: v.optional(v.number()) })),
    name: v.string(),
    arguments: v.optional(v.record(v.string(), v.unknown())),
  }),
});

const cancelledSchema = v.object({ params: v.looseObject({ requestId: requestIdSchema }) });

type RequestId = v.InferOutput<typeof requestIdSchema>;
type Request = v.InferOutput<typeof requestSchema>;

export type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: RequestId;
} & ({ result: Record<string, unknown> } | { error: { code: number; message: string } });

export type McpServer = {
  /**
   * Handle one decoded message. Resolves to the response to send, or to
   * `undefined` when the message gets none. Never rejects.
   */
  handleMessage: (message: unknown) => Promise<JsonRpcResponse | undefined>;
};

type McpTool<Args> = {
  name: string;
  description: string;
  parameters: v.GenericSchema<unknown, Args>;
  /** `parameters` as JSON Schema, for the client. */
  inputSchema: Record<string, unknown>;
  execute: (args: Args) => Promise<string>;
};

/** An error answered as a JSON-RPC error rather than as a tool result. */
class ProtocolError extends Error {
  readonly code: number;

  constructor({ code, message }: { code: number; message: string }) {
    super(message);
    this.code = code;
  }
}

function parseRequest<T>({
  schema,
  request,
}: {
  schema: v.GenericSchema<unknown, T>;
  request: Request;
}): T {
  const parsed = v.safeParse(schema, request);
  if (!parsed.success) {
    throw new ProtocolError({ code: INTERNAL_ERROR, message: parsed.error.message });
  }
  return parsed.data;
}

function limitErrorText(text: string): string {
  return truncateText({ text, maxLength: MAX_ERROR_TEXT_LENGTH, suffix: "…(truncated)" });
}

/** The issues one per line, no more of them than an error text can hold. */
function formatIssues(issues: v.SchemaIssue[]): string {
  const lines: string[] = [];
  let length = 0;
  for (const { message, path } of issues) {
    const line = path.length === 0 ? message : `${message} at ${v.formatIssuePath(path)}`;
    lines.push(line);
    length += line.length;
    if (length > MAX_ERROR_TEXT_LENGTH) break;
  }
  return lines.join("\n");
}

function toolError(text: string): Record<string, unknown> {
  return { content: [{ type: "text", text: limitErrorText(text) }], isError: true };
}

/**
 * Create an MCP server that offers a single tool.
 *
 * It implements the part of MCP such a server needs: `initialize`, `ping`,
 * `tools/list`, `tools/call` and `notifications/cancelled`. Anything that is not
 * a well-formed request or notification (a JSON-RPC batch included) is ignored.
 */
export function createMcpServer<Args>({
  name,
  version,
  instructions,
  tool,
}: {
  name: string;
  version: string;
  instructions: string;
  tool: McpTool<Args>;
}): McpServer {
  const runningCalls = new Map<RequestId, { cancelled: boolean }>();

  function initialize(request: Request): Record<string, unknown> {
    const { params } = parseRequest({ schema: initializeSchema, request });
    const protocolVersion =
      SUPPORTED_PROTOCOL_VERSIONS.find((supported) => supported === params.protocolVersion) ??
      SUPPORTED_PROTOCOL_VERSIONS[0];
    return {
      protocolVersion,
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name, version },
      instructions,
    };
  }

  function listTools(request: Request): Record<string, unknown> {
    parseRequest({ schema: listToolsSchema, request });
    return {
      tools: [
        {
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          execution: { taskSupport: "forbidden" },
        },
      ],
    };
  }

  async function callTool(request: Request): Promise<Record<string, unknown>> {
    const { params } = parseRequest({ schema: callToolSchema, request });
    if (params.task) {
      throw new ProtocolError({
        code: INTERNAL_ERROR,
        message: "Server does not support task creation (required for tools/call)",
      });
    }
    if (params.name !== tool.name) {
      return toolError(`MCP error ${INVALID_PARAMS}: Tool ${params.name} not found`);
    }
    const args = v.safeParse(tool.parameters, params.arguments ?? {});
    if (!args.success) {
      return toolError(
        `MCP error ${INVALID_PARAMS}: Input validation error: Invalid arguments for tool ${tool.name}: ${formatIssues(args.error.issues)}`,
      );
    }
    try {
      return { content: [{ type: "text", text: await tool.execute(args.data) }] };
    } catch (error) {
      // Returned as a result, not as a protocol error, so the model sees why
      // the call failed.
      return toolError(error instanceof Error ? error.message : String(error));
    }
  }

  async function dispatch(request: Request): Promise<Record<string, unknown>> {
    switch (request.method) {
      case "initialize":
        return initialize(request);
      case "ping":
        return {};
      case "tools/list":
        return listTools(request);
      case "tools/call":
        return await callTool(request);
      default:
        throw new ProtocolError({ code: METHOD_NOT_FOUND, message: "Method not found" });
    }
  }

  async function respond(request: Request): Promise<JsonRpcResponse> {
    const { id } = request;
    try {
      return { result: await dispatch(request), jsonrpc: "2.0", id };
    } catch (error) {
      const code = error instanceof ProtocolError ? error.code : INTERNAL_ERROR;
      const message = error instanceof Error ? error.message : String(error);
      return { jsonrpc: "2.0", id, error: { code, message: limitErrorText(message) } };
    }
  }

  function cancel(notification: unknown): void {
    const parsed = v.safeParse(cancelledSchema, notification);
    const call = parsed.success ? runningCalls.get(parsed.data.params.requestId) : undefined;
    if (call) call.cancelled = true;
  }

  return {
    handleMessage: async (message) => {
      const request = v.safeParse(requestSchema, message);
      if (!request.success) {
        const notification = v.safeParse(notificationSchema, message);
        if (notification.success && notification.data.method === "notifications/cancelled") {
          cancel(message);
        }
        return undefined;
      }

      const { id, method } = request.data;
      if (method !== "tools/call") return await respond(request.data);

      // A cancelled call runs to its end, since stopping halfway could leave
      // files half written, but its response is dropped.
      const call = { cancelled: false };
      runningCalls.set(id, call);
      const response = await respond(request.data);
      if (runningCalls.get(id) === call) runningCalls.delete(id);
      return call.cancelled ? undefined : response;
    },
  };
}
