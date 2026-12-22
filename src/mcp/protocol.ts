import { z } from "zod/mini";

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

const requestIdSchema = z.union([z.string(), z.int()]);

const paramsSchema = z.looseObject({
  _meta: z.optional(z.looseObject({ progressToken: z.optional(z.union([z.string(), z.int()])) })),
});

// Strict, so that a request without a usable id is not taken for a notification.
const requestSchema = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: requestIdSchema,
  method: z.string(),
  params: z.optional(paramsSchema),
});

const notificationSchema = z.strictObject({
  jsonrpc: z.literal("2.0"),
  method: z.string(),
  params: z.optional(paramsSchema),
});

// The schemas below include the `params` level so that the paths in their error
// messages start from the request, e.g. `["params", "name"]`.
const initializeSchema = z.object({
  params: z.looseObject({
    protocolVersion: z.string(),
    // Never acted on: this server sends the client no requests.
    capabilities: z.looseObject({}),
    clientInfo: z.looseObject({ name: z.string(), version: z.string() }),
  }),
});

const listToolsSchema = z.object({
  params: z.optional(z.looseObject({ cursor: z.optional(z.string()) })),
});

const callToolSchema = z.object({
  params: z.looseObject({
    task: z.optional(z.looseObject({ ttl: z.optional(z.number()) })),
    name: z.string(),
    arguments: z.optional(z.record(z.string(), z.unknown())),
  }),
});

const cancelledSchema = z.object({ params: z.looseObject({ requestId: requestIdSchema }) });

type RequestId = z.infer<typeof requestIdSchema>;
type Request = z.infer<typeof requestSchema>;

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
  parameters: z.ZodMiniType<Args>;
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

function parseRequest<T>({ schema, request }: { schema: z.ZodMiniType<T>; request: Request }): T {
  const parsed = schema.safeParse(request);
  if (!parsed.success) {
    throw new ProtocolError({ code: INTERNAL_ERROR, message: parsed.error.message });
  }
  return parsed.data;
}

/** Write an issue path the way JavaScript would, e.g. `options.targets[0]`. */
function formatIssuePath(path: PropertyKey[]): string {
  return path
    .map((segment, index) => {
      if (index === 0) return String(segment);
      return typeof segment === "number" ? `[${segment}]` : `.${String(segment)}`;
    })
    .join("");
}

function formatIssues(issues: z.core.$ZodIssue[]): string {
  return issues
    .map(({ message, path }) =>
      path.length === 0 ? message : `${message} at ${formatIssuePath(path)}`,
    )
    .join("\n");
}

function toolError(text: string): Record<string, unknown> {
  return { content: [{ type: "text", text }], isError: true };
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
          inputSchema: z.toJSONSchema(tool.parameters, { target: "draft-7", io: "input" }),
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
    const args = tool.parameters.safeParse(params.arguments ?? {});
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
      return { jsonrpc: "2.0", id, error: { code, message } };
    }
  }

  function cancel(notification: unknown): void {
    const parsed = cancelledSchema.safeParse(notification);
    const call = parsed.success ? runningCalls.get(parsed.data.params.requestId) : undefined;
    if (call) call.cancelled = true;
  }

  return {
    handleMessage: async (message) => {
      const request = requestSchema.safeParse(message);
      if (!request.success) {
        const notification = notificationSchema.safeParse(message);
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
