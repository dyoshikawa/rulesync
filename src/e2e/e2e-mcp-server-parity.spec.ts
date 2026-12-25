import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { PassThrough, type Readable, type Writable } from "node:stream";

import { McpServer as SdkMcpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { rulesyncTool } from "../mcp/tools.js";
import * as v from "../utils/valibot.js";
import { rulesyncArgs, rulesyncCmd, useTestDirectory } from "./e2e-helper.js";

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

type Streams = { input: Writable; output: Readable };

/**
 * Send one line to a server, then a ping, and return what it wrote apart from
 * the ping's answer. The ping shows that a message was ignored, without a
 * timeout.
 */
async function exchange({ streams, line }: { streams: Streams; line: string }): Promise<string> {
  const marker = '"id":"end-of-exchange"';
  // A tool call can be answered after the ping, so its response is waited for.
  const lineCount = line.includes('"method":"tools/call"') ? 2 : 1;
  const chunks: Buffer[] = [];
  let written = "";
  await new Promise<void>((resolve) => {
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);
      written = Buffer.concat(chunks).toString();
      if (!written.includes(marker) || written.split("\n").length <= lineCount) return;
      streams.output.off("data", onData);
      resolve();
    };
    streams.output.on("data", onData);
    streams.input.write(
      `${line}\n${JSON.stringify(request({ method: "ping", id: "end-of-exchange" }))}\n`,
    );
  });
  return written
    .split("\n")
    .filter((text) => !text.includes(marker))
    .join("\n");
}

/**
 * Split a response into what has to be the same and the places it complains
 * about. The SDK words a refusal its own way and builds the tool's JSON Schema
 * from its own schema, so the two servers differ in those texts.
 */
function comparable({ response, isSdk }: { response: string; isSdk: boolean }) {
  const parsed = JSON.parse(response);
  const paths: string[] = [];
  const tool = parsed.result?.tools?.[0];
  if (tool) delete tool.inputSchema;
  const refusal = /^(MCP error -32602: Input validation error: .*? rulesyncTool: )(.*)$/s.exec(
    parsed.result?.content?.[0]?.text ?? "",
  );
  if (refusal) {
    parsed.result.content[0].text = refusal[1];
    paths.push(...refusal[2]!.split("\n").map((line) => line.slice(line.lastIndexOf(" at ") + 4)));
  }
  const message: string | undefined = parsed.error?.message;
  if (isSdk ? message?.startsWith("[") : message?.startsWith("params")) {
    parsed.error.message = "";
    paths.push(
      ...(isSdk
        ? z
            .array(z.object({ path: z.array(z.string()) }))
            .parse(JSON.parse(message!))
            .map(({ path }) => path.join("."))
        : message!.split("; ").map((issue) => issue.slice(0, issue.search(/:? (?:is|expected) /)))),
    );
  }
  return { response: JSON.stringify(parsed), paths };
}

const initializedSchema = v.object({
  result: v.object({
    instructions: v.string(),
    serverInfo: v.object({ name: v.string(), version: v.string() }),
  }),
});

async function startSdkServer({
  instructions,
  serverInfo,
}: v.InferOutput<typeof initializedSchema>["result"]): Promise<Streams> {
  const server = new SdkMcpServer(serverInfo, { instructions });
  server.registerTool(
    rulesyncTool.name,
    // The SDK takes zod schemas only.
    {
      description: rulesyncTool.description,
      inputSchema: z.fromJSONSchema(rulesyncTool.inputSchema),
    },
    async (args: unknown) => ({
      content: [
        {
          type: "text",
          text: await rulesyncTool.execute(v.parse(rulesyncTool.parameters, args)),
        },
      ],
    }),
  );
  const input = new PassThrough();
  const output = new PassThrough();
  await server.connect(new StdioServerTransport(input, output));
  return { input, output };
}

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

// `rulesync mcp` runs in a process of its own. The SDK changes process-wide
// state, which could hide a difference.
describe("E2E: mcp server parity with the MCP SDK", () => {
  useTestDirectory();

  let child: ChildProcess;
  let ours: Streams;
  let sdk: Streams;

  beforeEach(async () => {
    const spawned = spawn(rulesyncCmd, [...rulesyncArgs, "mcp"], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    child = spawned;
    ours = { input: spawned.stdin, output: spawned.stdout };
    const initialized = await exchange({
      streams: ours,
      line: JSON.stringify(request({ method: "initialize", params: INITIALIZE_PARAMS })),
    });
    sdk = await startSdkServer(v.parse(initializedSchema, JSON.parse(initialized)).result);
  });

  afterEach(async () => {
    const exit = once(child, "exit");
    ours.input.end();
    await exit;
  });

  it("answers like a server built on the SDK, apart from the wording of refusals", async () => {
    for (const [name, message] of answered) {
      const line = JSON.stringify(message);
      const actual = await exchange({ streams: ours, line });

      expect(actual, name).not.toBe("");
      const expected = await exchange({ streams: sdk, line });
      if (actual === expected) continue;
      expect(comparable({ response: actual, isSdk: false }), name).toEqual(
        comparable({ response: expected, isSdk: true }),
      );
    }
  });

  it("ignores what a server built on the SDK ignores", async () => {
    for (const [name, line] of ignored) {
      expect(await exchange({ streams: sdk, line }), name).toBe("");
      expect(await exchange({ streams: ours, line }), name).toBe("");
    }
  });
});
