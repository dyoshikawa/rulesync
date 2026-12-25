import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_HOOKS_RELATIVE_FILE_PATH,
  RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
} from "../constants/rulesync-paths.js";
import { fileExists, readFileContent } from "../utils/file.js";
import * as v from "../utils/valibot.js";
import { rulesyncArgs, rulesyncCmd, useTestDirectory } from "./e2e-helper.js";

/**
 * Spawn the `rulesync mcp` daemon and return a connected MCP SDK client.
 * The caller MUST invoke the returned `close` callback to kill the child
 * process and release the stdio transport, even if the test throws.
 */
async function connectRulesyncMcpServer(
  cwd: string,
): Promise<{ client: Client; close: () => Promise<void> }> {
  // Build a clean env map for the child. StdioClientTransport requires
  // Record<string, string>, whereas process.env has `string | undefined`
  // values — filter out `undefined` entries before passing along.
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") {
      childEnv[key] = value;
    }
  }

  const transport = new StdioClientTransport({
    command: rulesyncCmd,
    args: [...rulesyncArgs, "mcp"],
    cwd,
    env: childEnv,
    stderr: "pipe",
  });

  const client = new Client(
    { name: "rulesync-e2e-client", version: "0.0.0" },
    { capabilities: {} },
  );

  await client.connect(transport);

  const close = async (): Promise<void> => {
    try {
      await client.close();
    } catch {
      // Ignore close errors — we're tearing down anyway.
    }
  };

  return { client, close };
}

/**
 * Shape of a `tools/call` response. Validated with a schema so no type
 * assertions are needed at the call sites.
 */
const toolCallResponseSchema = v.object({
  isError: v.optional(v.boolean()),
  content: v.array(v.looseObject({ type: v.string(), text: v.optional(v.string()) })),
});

/**
 * Extract the concatenated text content from a `tools/call` result.
 */
function resultText(result: unknown): string {
  const parsed = v.parse(toolCallResponseSchema, result);
  return parsed.content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text ?? "")
    .join("");
}

describe("E2E: mcp server (daemon over stdio JSON-RPC)", () => {
  const { getTestDir } = useTestDirectory();

  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    if (close) {
      await close();
      close = undefined;
    }
  });

  it("should round-trip put/get/delete for permissions feature", { timeout: 30_000 }, async () => {
    const testDir = getTestDir();

    const connection = await connectRulesyncMcpServer(testDir);
    close = connection.close;
    const { client } = connection;

    const permissionsPayload = {
      permission: {
        bash: {
          "*": "ask",
          "git *": "allow",
          "rm -rf *": "deny",
        },
      },
    };
    const permissionsContent = JSON.stringify(permissionsPayload, null, 2);

    // put
    const putResult = await client.callTool({
      name: "rulesyncTool",
      arguments: {
        feature: "permissions",
        operation: "put",
        content: permissionsContent,
      },
    });
    expect(putResult.isError).not.toBe(true);

    // Verify the file exists on disk with the expected content.
    const writtenContent = await readFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
    );
    expect(JSON.parse(writtenContent)).toEqual(permissionsPayload);

    // get
    const getResult = await client.callTool({
      name: "rulesyncTool",
      arguments: {
        feature: "permissions",
        operation: "get",
      },
    });
    expect(getResult.isError).not.toBe(true);
    const getText = resultText(getResult);
    expect(getText).toContain("git *");
    expect(getText).toContain("allow");

    // delete
    const deleteResult = await client.callTool({
      name: "rulesyncTool",
      arguments: {
        feature: "permissions",
        operation: "delete",
      },
    });
    expect(deleteResult.isError).not.toBe(true);

    // Verify the file no longer exists.
    expect(await fileExists(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH))).toBe(false);
  });

  it("should round-trip put/get/delete for hooks feature", { timeout: 30_000 }, async () => {
    const testDir = getTestDir();

    const connection = await connectRulesyncMcpServer(testDir);
    close = connection.close;
    const { client } = connection;

    const hooksPayload = {
      hooks: {
        preToolUse: [
          {
            matcher: "Bash",
            type: "command",
            command: "echo hi",
          },
        ],
      },
    };
    const hooksContent = JSON.stringify(hooksPayload, null, 2);

    // put
    const putResult = await client.callTool({
      name: "rulesyncTool",
      arguments: {
        feature: "hooks",
        operation: "put",
        content: hooksContent,
      },
    });
    expect(putResult.isError).not.toBe(true);

    const writtenContent = await readFileContent(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH));
    expect(JSON.parse(writtenContent)).toEqual(hooksPayload);

    // get
    const getResult = await client.callTool({
      name: "rulesyncTool",
      arguments: {
        feature: "hooks",
        operation: "get",
      },
    });
    expect(getResult.isError).not.toBe(true);
    const getText = resultText(getResult);
    expect(getText).toContain("preToolUse");
    expect(getText).toContain("echo hi");

    // delete
    const deleteResult = await client.callTool({
      name: "rulesyncTool",
      arguments: {
        feature: "hooks",
        operation: "delete",
      },
    });
    expect(deleteResult.isError).not.toBe(true);

    expect(await fileExists(join(testDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH))).toBe(false);
  });

  it(
    "should generate output files through the daemon and report a no-op on re-run",
    { timeout: 30_000 },
    async () => {
      const testDir = getTestDir();

      const connection = await connectRulesyncMcpServer(testDir);
      close = connection.close;
      const { client } = connection;

      // Seed a rule via the MCP tool so generate has something to work with.
      const putRule = await client.callTool({
        name: "rulesyncTool",
        arguments: {
          feature: "rule",
          operation: "put",
          targetPathFromCwd: ".rulesync/rules/overview.md",
          frontmatter: { root: true, targets: ["*"], description: "Overview" },
          body: "# Overview",
        },
      });
      expect(putRule.isError).not.toBe(true);

      // First generate: writes the cursor rule file.
      const firstGenerate = await client.callTool({
        name: "rulesyncTool",
        arguments: {
          feature: "generate",
          operation: "run",
          generateOptions: { targets: ["cursor"], features: ["rules"] },
        },
      });
      expect(firstGenerate.isError).not.toBe(true);
      const firstPayload = JSON.parse(resultText(firstGenerate));
      expect(firstPayload.success).toBe(true);
      expect(firstPayload.result.totalCount).toBeGreaterThan(0);
      expect(firstPayload.message).toContain("Generated");

      // The output file must actually exist on disk.
      expect(await fileExists(join(testDir, ".cursor", "rules", "overview.mdc"))).toBe(true);

      // Second generate: nothing changed, so it is a successful no-op.
      const secondGenerate = await client.callTool({
        name: "rulesyncTool",
        arguments: {
          feature: "generate",
          operation: "run",
          generateOptions: { targets: ["cursor"], features: ["rules"] },
        },
      });
      expect(secondGenerate.isError).not.toBe(true);
      const secondPayload = JSON.parse(resultText(secondGenerate));
      expect(secondPayload.success).toBe(true);
      expect(secondPayload.result.totalCount).toBe(0);
      expect(secondPayload.message).toContain("already up to date");
    },
  );

  it(
    "should return an error when permissions put is called without content",
    { timeout: 30_000 },
    async () => {
      const testDir = getTestDir();

      const connection = await connectRulesyncMcpServer(testDir);
      close = connection.close;
      const { client } = connection;

      const putResult = await client.callTool({
        name: "rulesyncTool",
        arguments: {
          feature: "permissions",
          operation: "put",
        },
      });

      expect(putResult.isError).toBe(true);
      const errorText = resultText(putResult);
      expect(errorText).toContain("content is required");
    },
  );

  const listRulesLine = `${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "rulesyncTool", arguments: { feature: "rule", operation: "list" } },
  })}\n`;

  function spawnServer(globalArgs: string[] = []) {
    return spawn(rulesyncCmd, [...rulesyncArgs, ...globalArgs, "mcp"], {
      cwd: getTestDir(),
      stdio: ["pipe", "pipe", "ignore"],
    });
  }

  it.each([{ globalArgs: [] }, { globalArgs: ["--json"] }])(
    "should write only protocol messages to stdout and exit when stdin closes ($globalArgs)",
    { timeout: 30_000 },
    async ({ globalArgs }) => {
      const child = spawnServer(globalArgs);
      const exit = once(child, "close");
      // stdin closes while the call is running; its response must still arrive.
      child.stdin.end(listRulesLine);
      const stdout = await text(child.stdout);

      expect(await exit).toEqual([0, null]);
      const lines = stdout.split("\n");
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0] ?? "")).toMatchObject({ jsonrpc: "2.0", id: 1 });
      expect(lines[1]).toBe("");
    },
  );

  it("should explain invalid arguments in English", { timeout: 30_000 }, async () => {
    const child = spawnServer();
    child.stdin.end(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "rulesyncTool", arguments: {} },
      })}\n`,
    );
    const stdout = await text(child.stdout);

    expect(resultText(JSON.parse(stdout).result)).toContain(
      'is required, expected "list" | "get" | "put" | "delete" | "run" at operation',
    );
  });

  it("should exit cleanly when the client stops reading stdout", { timeout: 30_000 }, async () => {
    const child = spawnServer();
    child.stdin.on("error", () => {
      // The server may be gone before everything is written.
    });
    const exit = once(child, "exit");
    child.stdout.destroy();
    child.stdin.write(listRulesLine);

    expect(await exit).toEqual([0, null]);
  });

  it("should fail on a message over the size limit", { timeout: 30_000 }, async () => {
    const child = spawnServer();
    child.stdin.on("error", () => {
      // The server stops reading at the limit.
    });
    const exit = once(child, "exit");
    child.stdin.write("a".repeat(11 * 1024 * 1024));

    expect(await exit).toEqual([1, null]);
  });
});
