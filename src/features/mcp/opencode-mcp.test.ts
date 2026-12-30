import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_MCP_SCHEMA_URL,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { lowerOpencodeV2Mcp } from "../opencode-config.js";
import { MimocodeMcp } from "./mimocode-mcp.js";
import { isOpencodeTransportServer, OpencodeMcp } from "./opencode-mcp.js";
import { Opencodev1Mcp } from "./opencodev1-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";

describe("OpencodeMcp", () => {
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

  it.each(
    [OpencodeMcp, Opencodev1Mcp, MimocodeMcp].flatMap((Mcp) =>
      [false, true].map((global) => ({ name: Mcp.name, Mcp, global })),
    ),
  )(
    "$name should generate and import sanitized MCP tool keys (global=$global)",
    async ({ Mcp, global }) => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            "my.server": {
              command: "node",
              enabledTools: ["read.file"],
              disabledTools: ["delete.*", "remove_?"],
            },
          },
        }),
      });
      const generated = await Mcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, global });

      expect(generated.getJson().tools).toEqual({
        my_server_read_file: true,
        "my_server_delete_*": false,
        "my_server_remove_?": false,
      });
      const imported = generated.toRulesyncMcp().getJson();
      const importedServer = imported.mcpServers["my.server"];
      expect(importedServer?.enabledTools).toEqual(["read_file"]);
      expect(importedServer?.disabledTools).toEqual(["delete_*", "remove_?"]);
      expect(imported).not.toHaveProperty("opencode");
      expect(imported).not.toHaveProperty("mimocode");
    },
  );

  it.each(
    [OpencodeMcp, Opencodev1Mcp, MimocodeMcp].flatMap((Mcp) =>
      [false, true].flatMap((global) =>
        [false, true].map((denyFirst) => ({ name: Mcp.name, Mcp, global, denyFirst })),
      ),
    ),
  )(
    "$name should keep colliding denies regardless of server order (global=$global, denyFirst=$denyFirst)",
    async ({ Mcp, global, denyFirst }) => {
      const denied = ["a.b", { command: "node", disabledTools: ["x", "delete.*"] }] as const;
      const allowed = [
        "a_b",
        { command: "node", enabledTools: ["x", "delete_*", "read"] },
      ] as const;
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: Object.fromEntries(denyFirst ? [denied, allowed] : [allowed, denied]),
        }),
      });

      const generated = await Mcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, global });

      expect(generated.getJson().tools).toEqual({
        a_b_x: false,
        "a_b_delete_*": false,
        a_b_read: true,
      });
    },
  );

  it("should assign sanitized tool keys to the longest server prefix and accept legacy raw keys", () => {
    const mcp = new OpencodeMcp({
      relativeDirPath: ".",
      relativeFilePath: "opencode.json",
      fileContent: JSON.stringify({
        mcp: {
          my: { type: "local", command: ["node"] },
          "my.server": { type: "local", command: ["node"] },
        },
        tools: {
          my_server_delete: false,
          "my.server_read.file": true,
          orphan_delete: false,
        },
      }),
    });
    const imported = mcp.toRulesyncMcp().getJson();
    expect(imported.mcpServers.my).not.toHaveProperty("disabledTools");
    const ownedServer = imported.mcpServers["my.server"];
    expect(ownedServer?.enabledTools).toEqual(["read.file"]);
    expect(ownedServer?.disabledTools).toEqual(["delete"]);
    expect(imported).toHaveProperty("opencode", {
      mcpServers: { orphan: { disabledTools: ["delete"] } },
    });
  });

  const OPENCODE_FAMILY_CASES = [
    { Mcp: OpencodeMcp, toolKey: "opencode", envelopes: [false, true] },
    { Mcp: Opencodev1Mcp, toolKey: "opencodev1", envelopes: [false, true] },
    { Mcp: MimocodeMcp, toolKey: "mimocode", envelopes: [false] },
  ] as const;

  it.each(
    OPENCODE_FAMILY_CASES.flatMap(({ Mcp, toolKey, envelopes }) =>
      [false, true].flatMap((global) =>
        envelopes.flatMap((envelope) =>
          ["a.b", "a_b"].map((serverName) => ({
            name: Mcp.name,
            Mcp,
            toolKey,
            global,
            envelope,
            serverName,
          })),
        ),
      ),
    ),
  )(
    "$name should ignore bare server prefixes and keep them on generate (global=$global, envelope=$envelope, server=$serverName)",
    async ({ Mcp, toolKey, global, envelope, serverName }) => {
      const servers = { [serverName]: { type: "local", command: ["node"] } };
      const tools = {
        a_b_: false,
        a_b_read: true,
        a_b_delete: false,
        orphan_read: false,
      };
      const fileContent = JSON.stringify({ mcp: envelope ? { servers } : servers, tools });
      const mcp = new Mcp({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        global,
        fileContent,
      });
      const imported = mcp.toRulesyncMcp().getJson();

      expect(imported).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          [serverName]: {
            type: "stdio",
            command: "node",
            enabledTools: ["read"],
            disabledTools: ["delete"],
          },
        },
        [toolKey]: {
          mcpServers: { orphan: { disabledTools: ["read"] } },
        },
      });

      // import -> generate: the bare key is carried over from the file, so a
      // deny it holds for another config layer's server is not lifted.
      const { relativeDirPath, relativeFilePath } = Mcp.getSettablePaths({ global });
      await writeFileContent(join(testDir, relativeDirPath, relativeFilePath), fileContent);
      const regenerated = await Mcp.fromRulesyncMcp({
        outputRoot: testDir,
        global,
        rulesyncMcp: new RulesyncMcp({
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: ".mcp.json",
          fileContent: JSON.stringify(imported),
        }).forTarget({ toolTarget: toolKey, global }),
      });
      expect(regenerated.getJson().tools).toEqual(tools);
    },
  );

  it("should drop a bare raw server prefix that only the raw-prefix check catches", () => {
    // `a.b_` is neither owned (no tool suffix) nor the sanitized bare prefix
    // (`a_b_`); only the raw `<server>_` check in orphanMcpToolFiltersToRulesync
    // keeps it from becoming a phantom server.
    const mcp = new OpencodeMcp({
      relativeDirPath: ".",
      relativeFilePath: "opencode.json",
      fileContent: JSON.stringify({
        mcp: { "a.b": { type: "local", command: ["node"] } },
        tools: { "a.b_": false },
      }),
    });

    expect(mcp.toRulesyncMcp().getJson()).toEqual({
      $schema: RULESYNC_MCP_SCHEMA_URL,
      mcpServers: { "a.b": { type: "stdio", command: "node" } },
    });
  });

  it.each([
    { name: "transport server", a: { command: "node" } },
    { name: "transport-less orphan", a: { disabled: true } },
  ])("should not carry over a bare prefix another listed server owns ($name)", async ({ a }) => {
    // `a_b_` is tool `b_` of server `a`; with that filter removed from the
    // rulesync config, the key must go instead of surviving as a bare
    // prefix of `a.b`.
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ tools: { a_b_: false } }),
    );
    const generated = await OpencodeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { a, "a.b": { command: "node" } },
        }),
      }),
    });

    expect(generated.getJson().tools).toBeUndefined();
  });

  it("should warn when an unreadable existing config holds a bare prefix it cannot keep", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ tools: { a_b_: false, other_read: "yes" } }),
    );
    const logger = { warn: vi.fn() } as unknown as Logger;
    await OpencodeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      logger,
      rulesyncMcp: new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: { "a.b": { command: "node" } } }),
      }),
    });

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"a_b_" is not kept'));
  });

  it("should not warn about an owned bare prefix in an unreadable existing config", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ tools: { a_b_: false, other_read: "yes" } }),
    );
    const logger = { warn: vi.fn() } as unknown as Logger;
    await OpencodeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      logger,
      rulesyncMcp: new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { a: { command: "node" }, "a.b": { command: "node" } },
        }),
      }),
    });

    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("a_b_"));
  });

  it("should not let an existing bare prefix override the generated filter for the same key", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ tools: { a_b_: true, stale_read: false } }),
    );
    const generated = await OpencodeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            "a.b": { command: "node" },
            a: { disabledTools: ["b_"] },
          },
        }),
      }),
    });

    expect(generated.getJson().tools).toEqual({ a_b_: false });
  });

  it("should attribute colliding sanitized server names to the first listed server", () => {
    const mcp = new OpencodeMcp({
      relativeDirPath: ".",
      relativeFilePath: "opencode.json",
      fileContent: JSON.stringify({
        mcp: {
          "a.b": { type: "local", command: ["node"] },
          a_b: { type: "local", command: ["node"] },
        },
        tools: {
          a_b_x: false,
        },
      }),
    });
    const imported = mcp.toRulesyncMcp().getJson();
    expect(imported.mcpServers["a.b"]?.disabledTools).toEqual(["x"]);
    expect(imported.mcpServers.a_b).not.toHaveProperty("disabledTools");
  });

  it("should import orphan tool filters whose server names contain dots or hyphens", () => {
    const mcp = new OpencodeMcp({
      relativeDirPath: ".",
      relativeFilePath: "opencode.json",
      fileContent: JSON.stringify({
        mcp: {},
        tools: {
          "my.server_delete.file": false,
          "ghost-server_read": true,
        },
      }),
    });
    const imported = mcp.toRulesyncMcp().getJson();
    expect(imported).toHaveProperty("opencode", {
      mcpServers: {
        "my.server": { disabledTools: ["delete.file"] },
        "ghost-server": { enabledTools: ["read"] },
      },
    });
  });

  it("should import sanitized tool keys from an mcp.servers envelope", () => {
    const mcp = new OpencodeMcp({
      relativeDirPath: ".",
      relativeFilePath: "opencode.json",
      fileContent: JSON.stringify({
        mcp: {
          servers: {
            "my.server": { type: "local", command: ["node"] },
          },
        },
        tools: {
          my_server_read_file: true,
          "my_server_delete_*": false,
        },
      }),
    });
    const imported = mcp.toRulesyncMcp().getJson();
    const v2Server = imported.mcpServers["my.server"];
    expect(v2Server?.enabledTools).toEqual(["read_file"]);
    expect(v2Server?.disabledTools).toEqual(["delete_*"]);
  });

  it("should replace legacy raw tool keys wholesale on regenerate", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify(
        {
          mcp: {
            "my.server": { type: "local", command: ["node"], enabled: true },
          },
          tools: {
            "my.server_delete.file": false,
          },
        },
        null,
        2,
      ),
    );
    const rulesyncMcp = new RulesyncMcp({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({
        mcpServers: {
          "my.server": {
            command: "node",
            disabledTools: ["delete.file"],
          },
        },
      }),
    });
    const generated = await OpencodeMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
    expect(generated.getJson().tools).toEqual({
      my_server_delete_file: false,
    });
  });

  describe("getSettablePaths", () => {
    it("should return correct paths for local mode", () => {
      const paths = OpencodeMcp.getSettablePaths();

      expect(paths.relativeDirPath).toBe(".");
      expect(paths.relativeFilePath).toBe("opencode.json");
    });

    it("should return correct paths for global mode", () => {
      const paths = OpencodeMcp.getSettablePaths({ global: true });

      expect(paths.relativeDirPath).toBe(join(".config", "opencode"));
      expect(paths.relativeFilePath).toBe("opencode.json");
    });
  });

  describe("isDeletable", () => {
    it("should always return false because opencode.json may contain other settings", () => {
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify({ mcp: {} }),
      });

      expect(opencodeMcp.isDeletable()).toBe(false);
    });

    it("should return false when created via forDeletion with global: true", () => {
      const opencodeMcp = OpencodeMcp.forDeletion({
        relativeDirPath: join(".config", "opencode"),
        relativeFilePath: "opencode.json",
        global: true,
      });

      expect(opencodeMcp.isDeletable()).toBe(false);
    });
  });

  describe("constructor", () => {
    it("should create instance with default parameters", () => {
      const validJsonContent = JSON.stringify({
        mcp: {
          "test-server": {
            type: "local",
            command: ["node", "server.js"],
            environment: {},
            enabled: true,
          },
        },
      });

      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: validJsonContent,
      });

      expect(opencodeMcp).toBeInstanceOf(OpencodeMcp);
      expect(opencodeMcp.getRelativeDirPath()).toBe(".");
      expect(opencodeMcp.getRelativeFilePath()).toBe("opencode.json");
      expect(opencodeMcp.getFileContent()).toBe(validJsonContent);
    });

    it("should create instance with custom outputRoot", () => {
      const validJsonContent = JSON.stringify({
        mcp: {},
      });

      const opencodeMcp = new OpencodeMcp({
        outputRoot: "/custom/path",
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: validJsonContent,
      });

      expect(opencodeMcp.getFilePath()).toBe("/custom/path/opencode.json");
    });

    it("should parse JSON content correctly", () => {
      const jsonData = {
        mcp: {
          "test-server": {
            type: "local",
            command: ["node", "server.js"],
            environment: { NODE_ENV: "development" },
            enabled: true,
          },
        },
      };
      const validJsonContent = JSON.stringify(jsonData);

      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: validJsonContent,
      });

      expect(opencodeMcp.getJson()).toEqual(jsonData);
    });

    it("should handle empty JSON object", () => {
      const emptyJsonContent = JSON.stringify({});

      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: emptyJsonContent,
      });

      expect(opencodeMcp.getJson()).toEqual({});
    });

    it("should validate content by default", () => {
      const validJsonContent = JSON.stringify({
        mcp: {},
      });

      expect(() => {
        const _instance = new OpencodeMcp({
          relativeDirPath: ".",
          relativeFilePath: "opencode.json",
          fileContent: validJsonContent,
        });
      }).not.toThrow();
    });

    it("should skip validation when validate is false", () => {
      const validJsonContent = JSON.stringify({
        mcp: {},
      });

      expect(() => {
        const _instance = new OpencodeMcp({
          relativeDirPath: ".",
          relativeFilePath: "opencode.json",
          fileContent: validJsonContent,
          validate: false,
        });
      }).not.toThrow();
    });
  });

  describe("fromFile", () => {
    it("should refuse a malformed opencode.jsonc instead of importing what was readable", async () => {
      await writeFileContent(join(testDir, "opencode.jsonc"), '{"mcp": {}, "a":');

      await expect(OpencodeMcp.fromFile({ outputRoot: testDir })).rejects.toThrow(
        `at ${join(testDir, "opencode.jsonc")}: `,
      );
    });

    it("should import an opencode.jsonc with a byte order mark, comments and trailing commas", async () => {
      await writeFileContent(
        join(testDir, "opencode.jsonc"),
        '\uFEFF// Mine.\n{ "mcp": { "local": { "type": "local", "command": ["node"], }, }, }\n',
      );

      const imported = await OpencodeMcp.fromFile({ outputRoot: testDir });

      expect(Object.keys(imported.getJson().mcp ?? {})).toEqual(["local"]);
    });

    it("should merge servers from .opencode/opencode.json(c) over the root config", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          mcp: {
            shared: { type: "local", command: ["root"], enabled: true },
            rootOnly: { type: "remote", url: "https://root.example.com" },
          },
        }),
      );
      await writeFileContent(
        join(testDir, ".opencode", "opencode.json"),
        JSON.stringify({ mcp: { shared: { command: ["dot"] } } }),
      );
      await writeFileContent(
        join(testDir, ".opencode", "opencode.jsonc"),
        // A V2 envelope in one file is lowered before the files are merged.
        '{ "mcp": { "servers": { "dotOnly": { "type": "remote", "url": "https://dot.example.com" } } } }',
      );

      const opencodeMcp = await OpencodeMcp.fromFile({ outputRoot: testDir });

      expect(opencodeMcp.getFilePath()).toBe(join(testDir, "opencode.json"));
      expect(opencodeMcp.getJson().mcp).toEqual({
        shared: { type: "local", command: ["dot"], enabled: true },
        rootOnly: { type: "remote", url: "https://root.example.com", enabled: true },
        dotOnly: { type: "remote", url: "https://dot.example.com", enabled: true },
      });
    });

    it("should import servers from .opencode/opencode.json without a root config", async () => {
      await writeFileContent(
        join(testDir, ".opencode", "opencode.json"),
        JSON.stringify({ mcp: { dot: { type: "local", command: ["dot"] } } }),
      );

      const opencodeMcp = await OpencodeMcp.fromFile({ outputRoot: testDir });

      expect(opencodeMcp.getJson().mcp).toEqual({
        dot: { type: "local", command: ["dot"], enabled: true },
      });
    });

    it.each(["", " \n", "// Moved to .opencode/\n"])(
      "should import servers from .opencode/opencode.json beside a blank root config %j",
      async (rootContent) => {
        await writeFileContent(join(testDir, "opencode.json"), rootContent);
        await writeFileContent(
          join(testDir, ".opencode", "opencode.json"),
          JSON.stringify({ mcp: { dot: { type: "local", command: ["dot"] } } }),
        );

        const opencodeMcp = await OpencodeMcp.fromFile({ outputRoot: testDir });

        expect(Object.keys(opencodeMcp.getJson().mcp ?? {})).toEqual(["dot"]);
      },
    );

    it("should not read .opencode/opencode.json in global mode", async () => {
      await writeFileContent(
        join(testDir, ".opencode", "opencode.json"),
        JSON.stringify({ mcp: { dot: { type: "local", command: ["dot"] } } }),
      );

      const opencodeMcp = await OpencodeMcp.fromFile({ outputRoot: testDir, global: true });

      expect(opencodeMcp.getJson().mcp).toEqual({});
    });

    it("should create instance from file with default parameters", async () => {
      const jsonData = {
        mcp: {
          filesystem: {
            type: "local",
            command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", testDir],
            environment: {},
            enabled: true,
          },
        },
      };
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify(jsonData, null, 2));

      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
      });

      expect(opencodeMcp).toBeInstanceOf(OpencodeMcp);
      expect(opencodeMcp.getJson()).toEqual(jsonData);
      expect(opencodeMcp.getFilePath()).toBe(join(testDir, "opencode.json"));
    });

    it("should initialize empty mcp if file does not exist", async () => {
      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
      });

      expect(opencodeMcp).toBeInstanceOf(OpencodeMcp);
      expect(opencodeMcp.getJson()).toEqual({ mcp: {} });
      expect(opencodeMcp.getFilePath()).toBe(join(testDir, "opencode.jsonc"));
    });

    it("should initialize mcp if missing in existing file", async () => {
      const jsonData = {
        customConfig: {
          setting: "value",
        },
      };
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify(jsonData));

      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
      });

      expect(opencodeMcp.getJson()).toEqual({
        customConfig: {
          setting: "value",
        },
        mcp: {},
      });
    });

    it("should create instance from file with custom outputRoot", async () => {
      const customDir = join(testDir, "custom");
      await ensureDir(customDir);

      const jsonData = {
        mcp: {
          git: {
            type: "local",
            command: ["node", "git-server.js"],
            environment: {},
            enabled: true,
          },
        },
      };
      await writeFileContent(join(customDir, "opencode.json"), JSON.stringify(jsonData));

      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: customDir,
      });

      expect(opencodeMcp.getFilePath()).toBe(join(customDir, "opencode.json"));
      expect(opencodeMcp.getJson()).toEqual(jsonData);
    });

    it("should handle validation when validate is true", async () => {
      const jsonData = {
        mcp: {
          "valid-server": {
            type: "local",
            command: ["node", "server.js"],
            environment: {},
            enabled: true,
          },
        },
      };
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify(jsonData));

      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
        validate: true,
      });

      expect(opencodeMcp.getJson()).toEqual(jsonData);
    });

    it("should skip validation when validate is false", async () => {
      const jsonData = {
        mcp: {},
      };
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify(jsonData));

      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
        validate: false,
      });

      expect(opencodeMcp.getJson()).toEqual(jsonData);
    });

    it("should create instance from file in global mode", async () => {
      const globalPath = join(testDir, ".config", "opencode", "opencode.json");

      const jsonData = {
        mcp: {
          filesystem: {
            type: "local",
            command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", testDir],
            environment: {},
            enabled: true,
          },
        },
      };
      await writeFileContent(globalPath, JSON.stringify(jsonData, null, 2));

      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      expect(opencodeMcp).toBeInstanceOf(OpencodeMcp);
      expect(opencodeMcp.getJson()).toEqual(jsonData);
      expect(opencodeMcp.getFilePath()).toBe(globalPath);
    });

    it("should create instance from file in local mode (default)", async () => {
      const jsonData = {
        mcp: {
          git: {
            type: "local",
            command: ["node", "git-server.js"],
            environment: {},
            enabled: true,
          },
        },
      };
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify(jsonData));

      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
        global: false,
      });

      expect(opencodeMcp.getFilePath()).toBe(join(testDir, "opencode.json"));
      expect(opencodeMcp.getJson()).toEqual(jsonData);
    });

    it("should initialize global config file if it does not exist", async () => {
      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      expect(opencodeMcp).toBeInstanceOf(OpencodeMcp);
      expect(opencodeMcp.getJson()).toEqual({ mcp: {} });
      expect(opencodeMcp.getFilePath()).toBe(
        join(testDir, ".config", "opencode", "opencode.jsonc"),
      );
    });

    it("should preserve non-mcp properties in global mode", async () => {
      const existingGlobalConfig = {
        mcp: {
          "old-server": {
            type: "local",
            command: ["node", "old-server.js"],
            environment: {},
            enabled: true,
          },
        },
        userSettings: {
          theme: "dark",
          fontSize: 14,
        },
        version: "1.0.0",
      };
      await writeFileContent(
        join(testDir, ".config", "opencode", "opencode.json"),
        JSON.stringify(existingGlobalConfig, null, 2),
      );

      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      const json = opencodeMcp.getJson();
      expect(json.mcp).toEqual({
        "old-server": {
          type: "local",
          command: ["node", "old-server.js"],
          environment: {},
          enabled: true,
        },
      });
      expect((json as any).userSettings).toEqual({
        theme: "dark",
        fontSize: 14,
      });
      expect((json as any).version).toBe("1.0.0");
    });
  });

  describe("fromRulesyncMcp", () => {
    it("should warn when .opencode/opencode.json overrides a generated server", async () => {
      await writeFileContent(
        join(testDir, ".opencode", "opencode.json"),
        JSON.stringify({ mcp: { servers: { "test-server": { disabled: true } }, other: {} } }),
      );
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({ mcpServers: { "test-server": { command: "node" } } }),
      });
      const logger = { warn: vi.fn() } as unknown as Logger;

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        logger,
      });

      expect(opencodeMcp.getFilePath()).toBe(join(testDir, "opencode.jsonc"));
      expect(logger.warn).toHaveBeenCalledWith(
        'OpenCode merges ".opencode/opencode.json" over the generated "opencode.jsonc", so its values for these generated entries take precedence: "mcp" > "test-server".',
      );
    });

    it("should warn that OpenCode 2.x cannot connect an SSE server, but not OpenCode 1.x", async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            legacy: { type: "sse", url: "https://example.com/sse" },
            modern: { type: "http", url: "https://example.com/mcp" },
          },
        }),
      });
      const v2Logger = { warn: vi.fn() } as unknown as Logger;
      await OpencodeMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, logger: v2Logger });
      expect(v2Logger.warn).toHaveBeenCalledTimes(1);
      expect(v2Logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('server "legacy" uses the SSE transport'),
      );

      const v1Logger = { warn: vi.fn() } as unknown as Logger;
      await Opencodev1Mcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, logger: v1Logger });
      expect(v1Logger.warn).not.toHaveBeenCalled();
    });

    it("should create instance from RulesyncMcp with default parameters", async () => {
      const jsonData = {
        mcpServers: {
          "test-server": {
            command: "node",
            args: ["test-server.js"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(opencodeMcp).toBeInstanceOf(OpencodeMcp);
      // fromRulesyncMcp converts standard MCP format to OpenCode format
      expect(opencodeMcp.getJson()).toEqual({
        mcp: {
          "test-server": {
            type: "local",
            command: ["node", "test-server.js"],
            enabled: true,
          },
        },
      });
      expect(opencodeMcp.getRelativeDirPath()).toBe(".");
      expect(opencodeMcp.getRelativeFilePath()).toBe("opencode.jsonc");
    });

    it("should create instance from RulesyncMcp with custom outputRoot", async () => {
      const jsonData = {
        mcpServers: {
          "custom-server": {
            command: "python",
            args: ["server.py"],
            env: {
              PYTHONPATH: "/custom/path",
            },
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        outputRoot: "/custom/base",
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const customDir = join(testDir, "target");
      await ensureDir(customDir);
      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: customDir,
        rulesyncMcp,
      });

      expect(opencodeMcp.getFilePath()).toBe(join(customDir, "opencode.jsonc"));
      // fromRulesyncMcp converts standard MCP format to OpenCode format
      expect(opencodeMcp.getJson()).toEqual({
        mcp: {
          "custom-server": {
            type: "local",
            command: ["python", "server.py"],
            enabled: true,
            environment: {
              PYTHONPATH: "/custom/path",
            },
          },
        },
      });
    });

    it("should handle validation when validate is true", async () => {
      const jsonData = {
        mcpServers: {
          "validated-server": {
            command: "node",
            args: ["validated-server.js"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        validate: true,
      });

      // fromRulesyncMcp converts standard MCP format to OpenCode format
      expect(opencodeMcp.getJson()).toEqual({
        mcp: {
          "validated-server": {
            type: "local",
            command: ["node", "validated-server.js"],
            enabled: true,
          },
        },
      });
    });

    it("should skip validation when validate is false", async () => {
      const jsonData = {
        mcpServers: {},
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        validate: false,
      });

      expect(opencodeMcp.getJson()).toEqual({});
    });

    it("should handle empty mcpServers object", async () => {
      const jsonData = {
        mcpServers: {},
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(opencodeMcp.getJson()).toEqual({});
    });

    it("should create instance from RulesyncMcp in global mode", async () => {
      const jsonData = {
        mcpServers: {
          "global-server": {
            command: "node",
            args: ["global-server.js"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      expect(opencodeMcp).toBeInstanceOf(OpencodeMcp);
      // fromRulesyncMcp converts standard MCP format to OpenCode format
      expect(opencodeMcp.getJson()).toEqual({
        mcp: {
          "global-server": {
            type: "local",
            command: ["node", "global-server.js"],
            enabled: true,
          },
        },
      });
      expect(opencodeMcp.getRelativeDirPath()).toBe(join(".config", "opencode"));
      expect(opencodeMcp.getRelativeFilePath()).toBe("opencode.jsonc");
    });

    it("should create instance from RulesyncMcp in local mode (default)", async () => {
      const jsonData = {
        mcpServers: {
          "local-server": {
            command: "python",
            args: ["local-server.py"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: false,
      });

      expect(opencodeMcp.getFilePath()).toBe(join(testDir, "opencode.jsonc"));
      // fromRulesyncMcp converts standard MCP format to OpenCode format
      expect(opencodeMcp.getJson()).toEqual({
        mcp: {
          "local-server": {
            type: "local",
            command: ["python", "local-server.py"],
            enabled: true,
          },
        },
      });
      expect(opencodeMcp.getRelativeDirPath()).toBe(".");
      expect(opencodeMcp.getRelativeFilePath()).toBe("opencode.jsonc");
    });

    it("should preserve non-mcp properties when updating global config", async () => {
      const existingGlobalConfig = {
        mcp: {
          "old-server": {
            type: "local",
            command: ["node", "old-server.js"],
            environment: {},
            enabled: true,
          },
        },
        userSettings: {
          theme: "dark",
        },
        version: "1.0.0",
      };
      await writeFileContent(
        join(testDir, ".config", "opencode", "opencode.json"),
        JSON.stringify(existingGlobalConfig, null, 2),
      );

      const newMcpServers = {
        mcpServers: {
          "new-server": {
            command: "python",
            args: ["new-server.py"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: ".rulesync",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(newMcpServers),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const json = opencodeMcp.getJson();
      // fromRulesyncMcp converts standard MCP format to OpenCode format
      expect(json.mcp).toEqual({
        "new-server": {
          type: "local",
          command: ["python", "new-server.py"],
          enabled: true,
        },
      });
      expect((json as any).userSettings).toEqual({
        theme: "dark",
      });
      expect((json as any).version).toBe("1.0.0");
    });

    it("should merge mcp when updating global config", async () => {
      const existingGlobalConfig = {
        mcp: {
          "existing-server": {
            type: "local",
            command: ["node", "existing-server.js"],
            environment: {},
            enabled: true,
          },
        },
        customProperty: "value",
      };
      await writeFileContent(
        join(testDir, ".config", "opencode", "opencode.json"),
        JSON.stringify(existingGlobalConfig, null, 2),
      );

      const newMcpConfig = {
        mcpServers: {
          "new-server": {
            command: "python",
            args: ["new-server.py"],
          },
          "another-server": {
            command: "node",
            args: ["another.js"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: ".rulesync",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(newMcpConfig),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      const json = opencodeMcp.getJson();
      // Should replace mcp entirely, not merge individual servers
      // fromRulesyncMcp converts standard MCP format to OpenCode format
      expect(json.mcp).toEqual({
        "new-server": {
          type: "local",
          command: ["python", "new-server.py"],
          enabled: true,
        },
        "another-server": {
          type: "local",
          command: ["node", "another.js"],
          enabled: true,
        },
      });
      expect((json as any).customProperty).toBe("value");
    });

    it("should convert enabledTools to top-level tools map with server prefix", async () => {
      const jsonData = {
        mcpServers: {
          "my-server": {
            command: "node",
            args: ["server.js"],
            enabledTools: ["search", "list"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(opencodeMcp.getJson()).toEqual({
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server_search": true,
          "my-server_list": true,
        },
      });
    });

    it("should convert disabledTools to top-level tools map with server prefix", async () => {
      const jsonData = {
        mcpServers: {
          "my-server": {
            command: "node",
            args: ["server.js"],
            disabledTools: ["search", "list"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(opencodeMcp.getJson()).toEqual({
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server_search": false,
          "my-server_list": false,
        },
      });
    });

    it("should convert both enabledTools and disabledTools to top-level tools map", async () => {
      const jsonData = {
        mcpServers: {
          "my-server": {
            command: "node",
            args: ["server.js"],
            enabledTools: ["search"],
            disabledTools: ["list"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(opencodeMcp.getJson()).toEqual({
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server_search": true,
          "my-server_list": false,
        },
      });
    });

    it("should convert enabledTools/disabledTools for multiple servers", async () => {
      const jsonData = {
        mcpServers: {
          "server-a": {
            command: "node",
            args: ["a.js"],
            disabledTools: ["search"],
          },
          "server-b": {
            command: "node",
            args: ["b.js"],
            enabledTools: ["list"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(opencodeMcp.getJson()).toEqual({
        mcp: {
          "server-a": {
            type: "local",
            command: ["node", "a.js"],
            enabled: true,
          },
          "server-b": {
            type: "local",
            command: ["node", "b.js"],
            enabled: true,
          },
        },
        tools: {
          "server-a_search": false,
          "server-b_list": true,
        },
      });
    });

    it("should convert enabledTools/disabledTools for remote servers", async () => {
      const jsonData = {
        mcpServers: {
          "remote-server": {
            type: "sse",
            url: "https://example.com/mcp",
            enabledTools: ["fetch"],
            disabledTools: ["search"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(opencodeMcp.getJson()).toEqual({
        mcp: {
          "remote-server": {
            type: "remote",
            url: "https://example.com/mcp",
            enabled: true,
          },
        },
        tools: {
          "remote-server_fetch": true,
          "remote-server_search": false,
        },
      });
    });

    it("should not include tools key when no enabledTools/disabledTools are specified", async () => {
      const jsonData = {
        mcpServers: {
          "test-server": {
            command: "node",
            args: ["server.js"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect(opencodeMcp.getJson()).toEqual({
        mcp: {
          "test-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
      });
      expect(opencodeMcp.getJson().tools).toBeUndefined();
    });

    it("should fully override tools and not preserve existing tools from file", async () => {
      const existingConfig = {
        mcp: {
          "old-server": {
            type: "local",
            command: ["node", "old.js"],
            enabled: true,
          },
        },
        tools: {
          "old-server_search": false,
          unrelated_tool: true,
        },
      };
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify(existingConfig, null, 2),
      );

      const jsonData = {
        mcpServers: {
          "new-server": {
            command: "node",
            args: ["new.js"],
            disabledTools: ["list"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // Should fully override: only new server tools, no preserved unrelated tools
      expect(opencodeMcp.getJson().tools).toEqual({
        "new-server_list": false,
      });
    });

    it("should remove stale tools key when new config has no enabledTools/disabledTools", async () => {
      const existingConfig = {
        mcp: {
          "old-server": {
            type: "local",
            command: ["node", "old.js"],
            enabled: true,
          },
        },
        tools: {
          "old-server_search": false,
          unrelated_tool: true,
        },
      };
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify(existingConfig, null, 2),
      );

      const jsonData = {
        mcpServers: {
          "new-server": {
            command: "node",
            args: ["new.js"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // tools key should be removed entirely when no enabledTools/disabledTools
      expect(opencodeMcp.getJson().tools).toBeUndefined();
    });

    it("should read existing opencode.jsonc file and preserve it", async () => {
      const jsoncContent = `{
  // Existing server configuration
  "mcp": {
    "existingServer": {
      "type": "local",
      "command": ["node", "existing.js"],
      "enabled": true
    }
  }
}`;
      await writeFileContent(join(testDir, "opencode.jsonc"), jsoncContent);

      const jsonData = {
        mcpServers: {
          "new-server": {
            command: "python",
            args: ["new-server.py"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(jsonData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // Should have both the new server from rulesyncMcp and preserve other properties
      const newServer = opencodeMcp.getJson().mcp?.["new-server"];
      expect(newServer).toBeDefined();
      if (newServer?.type === "local") {
        expect(newServer.type).toBe("local");
      }
      // Note: existing server is replaced because we're updating mcp section
      // This is expected behavior as we're regenerating the mcp config
    });

    it("should prefer opencode.jsonc over opencode.json when generating from RulesyncMcp", async () => {
      const jsonContent = {
        mcp: {
          "json-server": {
            type: "local",
            command: ["node", "json.js"],
            enabled: true,
          },
        },
      };
      const jsoncContent = `{
  "mcp": {
    "jsonc-server": {
      "type": "local",
      "command": ["node", "jsonc.js"],
      "enabled": true
    }
  }
}`;
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify(jsonContent));
      await writeFileContent(join(testDir, "opencode.jsonc"), jsoncContent);

      const rulesyncMcpData = {
        mcpServers: {
          "new-server": {
            command: "python",
            args: ["new-server.py"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(rulesyncMcpData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // Should use content from jsonc file
      expect(opencodeMcp.getRelativeFilePath()).toContain("jsonc");
    });

    it("should create opencode.jsonc as preferred format when no existing files", async () => {
      const rulesyncMcpData = {
        mcpServers: {
          "new-server": {
            command: "python",
            args: ["new-server.py"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(rulesyncMcpData),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // When creating new, should prefer jsonc
      expect(opencodeMcp.getRelativeFilePath()).toBe("opencode.jsonc");
    });
  });

  describe("toRulesyncMcp", () => {
    it("should convert to RulesyncMcp with standard format (local -> stdio)", () => {
      const jsonData = {
        mcp: {
          filesystem: {
            type: "local",
            command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
            environment: {},
            enabled: true,
          },
        },
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();

      expect(rulesyncMcp).toBeInstanceOf(RulesyncMcp);
      // Should convert to standard format: type: "stdio", command: string, args: string[]
      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          filesystem: {
            type: "stdio",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
            env: {},
          },
        },
      });
      expect(rulesyncMcp.getRelativeDirPath()).toBe(RULESYNC_RELATIVE_DIR_PATH);
      expect(rulesyncMcp.getRelativeFilePath()).toBe("mcp.jsonc");
    });

    it("should preserve documented-but-unmodeled per-server fields (timeout/oauth) on import", () => {
      const jsonData = {
        mcp: {
          "local-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
            timeout: 120000,
          },
          "remote-server": {
            type: "remote",
            url: "https://mcp.example.com/mcp",
            enabled: true,
            timeout: 60000,
            oauth: { clientId: "abc" },
          },
        },
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
      });

      const servers = JSON.parse(opencodeMcp.toRulesyncMcp().getFileContent()).mcpServers;
      expect(servers["local-server"].timeout).toBe(120000);
      expect(servers["remote-server"].timeout).toBe(60000);
      expect(servers["remote-server"].oauth).toEqual({ clientId: "abc" });
    });

    it("should convert environment to env and preserve outputRoot", () => {
      const jsonData = {
        mcp: {
          "complex-server": {
            type: "local",
            command: ["node", "complex-server.js", "--port", "3000"],
            environment: {
              NODE_ENV: "production",
              DEBUG: "mcp:*",
            },
            enabled: true,
          },
        },
      };
      const opencodeMcp = new OpencodeMcp({
        outputRoot: "/test/dir",
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();

      expect(rulesyncMcp.getOutputRoot()).toBe("/test/dir");
      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "complex-server": {
            type: "stdio",
            command: "node",
            args: ["complex-server.js", "--port", "3000"],
            env: {
              NODE_ENV: "production",
              DEBUG: "mcp:*",
            },
          },
        },
      });
    });

    it("should handle empty mcp object when converting", () => {
      const jsonData = {
        mcp: {},
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {},
      });
    });

    it("should extract only mcp when converting to RulesyncMcp", () => {
      const jsonData = {
        mcp: {
          "test-server": {
            type: "local",
            command: ["node", "server.js"],
            environment: {},
            enabled: true,
          },
        },
        userSettings: {
          theme: "light",
        },
        version: "2.0.0",
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();

      const exportedJson = JSON.parse(rulesyncMcp.getFileContent());
      expect(exportedJson).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "test-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            env: {},
          },
        },
      });
      expect((exportedJson as any).userSettings).toBeUndefined();
      expect((exportedJson as any).version).toBeUndefined();
    });

    it("should convert remote type to http for OpenCode 2.x and sse for OpenCode 1.x", () => {
      const jsonData = {
        mcp: {
          "remote-server": {
            type: "remote",
            url: "https://example.com/mcp",
            headers: {
              Authorization: "Bearer token",
            },
            enabled: true,
          },
        },
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();

      // OpenCode 2.x connects a remote server over Streamable HTTP only.
      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "remote-server": {
            type: "http",
            url: "https://example.com/mcp",
            headers: {
              Authorization: "Bearer token",
            },
          },
        },
      });
    });

    it.each([
      { url: "https://example.com/mcp", v1: "http" },
      { url: "https://example.com/sse", v1: "sse" },
      { url: "https://example.com/SSE/?token=a", v1: "sse" },
      { url: "{env:MCP_BASE}/sse", v1: "sse" },
      { url: "https://example.com/mcp?next=/sse", v1: "http" },
      { url: "https://example.com/sse/mcp", v1: "http" },
      { url: "https://example.com/assets-sse", v1: "http" },
    ])("should import the remote server $url as $v1 from OpenCode 1.x", ({ url, v1 }) => {
      const params = {
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify({ mcp: { srv: { type: "remote", url } } }),
      };
      const importedType = (mcp: OpencodeMcp) =>
        JSON.parse(mcp.toRulesyncMcp().getFileContent()).mcpServers.srv.type;

      // OpenCode 1.x tries Streamable HTTP first and falls back to SSE.
      expect(importedType(new Opencodev1Mcp(params))).toBe(v1);
      // OpenCode 2.x connects a remote server over Streamable HTTP only.
      expect(importedType(new OpencodeMcp(params))).toBe("http");
    });

    it("should convert disabled servers (enabled: false -> disabled: true)", () => {
      const jsonData = {
        mcp: {
          "disabled-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: false,
          },
        },
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "disabled-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            disabled: true,
          },
        },
      });
    });

    it("should preserve cwd when converting", () => {
      const jsonData = {
        mcp: {
          "cwd-server": {
            type: "local",
            command: ["node", "server.js"],
            cwd: "/custom/path",
            enabled: true,
          },
        },
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "cwd-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            cwd: "/custom/path",
          },
        },
      });
    });

    it("should import a server with an empty command array as one with no transport", () => {
      // Rulesync itself used to write this for a server that named no
      // transport, so it sits in real projects. Throwing took the whole
      // `import` run down — every later feature of it — over one entry with
      // nothing to import.
      const jsonData = {
        mcp: {
          "empty-command-server": {
            type: "local",
            command: [],
            enabled: false,
          },
        },
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
        validate: false,
      });

      const imported = JSON.parse(opencodeMcp.toRulesyncMcp().getFileContent());
      // Transport-less, so it lands in the block only OpenCode reads.
      expect(imported.mcpServers).toEqual({});
      expect(imported.opencode.mcpServers["empty-command-server"]).toEqual({ disabled: true });
    });

    it("should convert tools map to enabledTools per server (strip prefix)", () => {
      const jsonData = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server_search": true,
          "my-server_list": true,
        },
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "my-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            enabledTools: ["search", "list"],
          },
        },
      });
    });

    it("should convert tools map to disabledTools per server (strip prefix)", () => {
      const jsonData = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server_search": false,
          "my-server_list": false,
        },
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "my-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            disabledTools: ["search", "list"],
          },
        },
      });
    });

    it("should convert tools map to both enabledTools and disabledTools per server", () => {
      const jsonData = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server_search": true,
          "my-server_list": false,
          "my-server_read": true,
        },
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "my-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            enabledTools: ["search", "read"],
            disabledTools: ["list"],
          },
        },
      });
    });

    it("should only assign tools to the correct server by prefix", () => {
      const jsonData = {
        mcp: {
          "server-a": {
            type: "local",
            command: ["node", "a.js"],
            enabled: true,
          },
          "server-b": {
            type: "local",
            command: ["node", "b.js"],
            enabled: true,
          },
        },
        tools: {
          "server-a_search": false,
          "server-b_list": true,
          unrelated_tool: false,
        },
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "server-a": {
            type: "stdio",
            command: "node",
            args: ["a.js"],
            disabledTools: ["search"],
          },
          "server-b": {
            type: "stdio",
            command: "node",
            args: ["b.js"],
            enabledTools: ["list"],
          },
        },
        // Named by no entry of `mcp`, so it filters a server another config
        // layer defines: it comes back as a transport-less server under the
        // block only OpenCode reads.
        opencode: {
          mcpServers: {
            unrelated: {
              disabledTools: ["tool"],
            },
          },
        },
      });
    });

    it("should handle tools on remote servers", () => {
      const jsonData = {
        mcp: {
          "remote-server": {
            type: "remote",
            url: "https://example.com/mcp",
            enabled: true,
          },
        },
        tools: {
          "remote-server_search": false,
          "remote-server_fetch": true,
        },
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "remote-server": {
            type: "http",
            url: "https://example.com/mcp",
            enabledTools: ["fetch"],
            disabledTools: ["search"],
          },
        },
      });
    });

    it("should not include enabledTools/disabledTools when tools map is empty", () => {
      const jsonData = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {},
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "my-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
          },
        },
      });
    });

    it("should not include enabledTools/disabledTools when no tools key exists", () => {
      const jsonData = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent())).toEqual({
        $schema: RULESYNC_MCP_SCHEMA_URL,
        mcpServers: {
          "my-server": {
            type: "stdio",
            command: "node",
            args: ["server.js"],
          },
        },
      });
    });
  });

  describe("validate", () => {
    it("should return successful validation result", () => {
      const jsonData = {
        mcp: {
          "test-server": {
            type: "local",
            command: ["node", "server.js"],
            environment: {},
            enabled: true,
          },
        },
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
        validate: false, // Skip validation in constructor to test method directly
      });

      const result = opencodeMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should always return success (no validation logic implemented)", () => {
      const jsonData = {
        mcp: {},
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
        validate: false,
      });

      const result = opencodeMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should return success for complex MCP configuration", () => {
      const jsonData = {
        mcp: {
          filesystem: {
            type: "local",
            command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
            environment: {
              NODE_ENV: "development",
            },
            enabled: true,
          },
          git: {
            type: "local",
            command: ["node", "git-server.js"],
            environment: {},
            enabled: true,
          },
          sqlite: {
            type: "local",
            command: ["python", "sqlite-server.py", "--database", "/path/to/db.sqlite"],
            environment: {
              PYTHONPATH: "/custom/path",
              DEBUG: "true",
            },
            enabled: true,
          },
        },
        globalSettings: {
          timeout: 30000,
          retries: 3,
        },
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
        validate: false,
      });

      const result = opencodeMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });

    it("should return success for configuration with tools map", () => {
      const jsonData = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server_search": true,
          "my-server_list": false,
        },
      };
      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(jsonData),
        validate: false,
      });

      const result = opencodeMcp.validate();

      expect(result.success).toBe(true);
      expect(result.error).toBeNull();
    });
  });

  describe("integration", () => {
    it("should handle complete workflow: fromFile -> toRulesyncMcp -> fromRulesyncMcp", async () => {
      const originalJsonData = {
        mcp: {
          "workflow-server": {
            type: "local",
            command: ["node", "workflow-server.js", "--config", "config.json"],
            environment: {
              NODE_ENV: "test",
            },
            enabled: true,
          },
        },
      };
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify(originalJsonData, null, 2),
      );

      // Step 1: Load from file
      const originalOpencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
      });

      // Step 2: Convert to RulesyncMcp (now converts to standard format)
      const rulesyncMcp = originalOpencodeMcp.toRulesyncMcp();

      // Verify RulesyncMcp has standard format
      const rulesyncJson = JSON.parse(rulesyncMcp.getFileContent());
      expect(rulesyncJson.mcpServers["workflow-server"]).toEqual({
        type: "stdio",
        command: "node",
        args: ["workflow-server.js", "--config", "config.json"],
        env: {
          NODE_ENV: "test",
        },
      });

      // Step 3: Create new OpencodeMcp from RulesyncMcp
      const newOpencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // After round-trip, should be back to OpenCode format
      expect(newOpencodeMcp.getJson()).toEqual({
        mcp: {
          "workflow-server": {
            type: "local",
            command: ["node", "workflow-server.js", "--config", "config.json"],
            environment: {
              NODE_ENV: "test",
            },
            enabled: true,
          },
        },
      });
      expect(newOpencodeMcp.getFilePath()).toBe(join(testDir, "opencode.json"));
    });

    it("should maintain data consistency across transformations", async () => {
      const complexJsonData = {
        mcp: {
          "primary-server": {
            type: "local",
            command: ["node", "primary.js", "--mode", "production"],
            environment: {
              NODE_ENV: "production",
              LOG_LEVEL: "info",
              API_KEY: "secret",
            },
            enabled: true,
          },
          "secondary-server": {
            type: "local",
            command: ["python", "secondary.py", "--workers", "4"],
            environment: {
              PYTHONPATH: "/app/lib",
            },
            enabled: true,
          },
        },
        config: {
          timeout: 60000,
          maxRetries: 5,
          logLevel: "debug",
        },
      };

      // Create OpencodeMcp
      const opencodeMcp = new OpencodeMcp({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(complexJsonData),
      });

      // Convert to RulesyncMcp
      const rulesyncMcp = opencodeMcp.toRulesyncMcp();

      // Verify only mcp is in exported data
      const exportedJson = JSON.parse(rulesyncMcp.getFileContent());
      expect(exportedJson.mcpServers).toBeDefined();
      expect((exportedJson as any).config).toBeUndefined();
    });

    it("should handle complete workflow in global mode", async () => {
      const originalJsonData = {
        mcp: {
          "global-workflow-server": {
            type: "local",
            command: ["node", "global-server.js"],
            environment: {},
            enabled: true,
          },
        },
      };
      await writeFileContent(
        join(testDir, ".config", "opencode", "opencode.json"),
        JSON.stringify(originalJsonData, null, 2),
      );

      // Step 1: Load from global config
      const originalOpencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      // Step 2: Convert to RulesyncMcp (now converts to standard format)
      const rulesyncMcp = originalOpencodeMcp.toRulesyncMcp();

      // Verify RulesyncMcp has standard format
      const rulesyncJson = JSON.parse(rulesyncMcp.getFileContent());
      expect(rulesyncJson.mcpServers["global-workflow-server"]).toEqual({
        type: "stdio",
        command: "node",
        args: ["global-server.js"],
        env: {},
      });

      // Step 3: Create new OpencodeMcp from RulesyncMcp in global mode
      const newOpencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        global: true,
      });

      // After round-trip, should be back to OpenCode format
      expect(newOpencodeMcp.getJson()).toEqual({
        mcp: {
          "global-workflow-server": {
            type: "local",
            command: ["node", "global-server.js"],
            environment: {},
            enabled: true,
          },
        },
      });
      expect(newOpencodeMcp.getFilePath()).toBe(
        join(testDir, ".config", "opencode", "opencode.json"),
      );
    });

    it("should round-trip enabledTools/disabledTools through OpenCode format", async () => {
      // Start with OpenCode format: mcp + tools map
      const originalJsonData = {
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server_search": true,
          "my-server_list": false,
        },
      };
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify(originalJsonData, null, 2),
      );

      // Step 1: Load from file
      const originalOpencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
      });

      // Step 2: Convert to RulesyncMcp
      const rulesyncMcp = originalOpencodeMcp.toRulesyncMcp();

      // Verify RulesyncMcp has enabledTools/disabledTools
      const rulesyncJson = JSON.parse(rulesyncMcp.getFileContent());
      expect(rulesyncJson.mcpServers["my-server"]).toEqual({
        type: "stdio",
        command: "node",
        args: ["server.js"],
        enabledTools: ["search"],
        disabledTools: ["list"],
      });

      // Step 3: Convert back to OpenCode format
      const newOpencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // After round-trip, should be back to OpenCode format with tools map
      expect(newOpencodeMcp.getJson()).toEqual({
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server_search": true,
          "my-server_list": false,
        },
      });
    });

    it("should round-trip documented-but-unmodeled per-server fields (timeout/oauth/protocol/codemode) back to OpenCode", async () => {
      // Start with OpenCode format carrying OpenCode-supported extras
      const originalJsonData = {
        mcp: {
          "local-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
            timeout: 120000,
            protocol: "auto",
            codemode: false,
          },
          "remote-server": {
            type: "remote",
            url: "https://mcp.example.com/mcp",
            enabled: true,
            timeout: 60000,
            oauth: { clientId: "abc" },
            protocol: "2026-07-28",
          },
        },
      };
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify(originalJsonData, null, 2),
      );

      const originalOpencodeMcp = await OpencodeMcp.fromFile({ outputRoot: testDir });
      const rulesyncMcp = originalOpencodeMcp.toRulesyncMcp();

      // Convert back to OpenCode format and verify the extras survive the export leg
      const newOpencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      const { mcp } = newOpencodeMcp.getJson();
      expect(mcp?.["local-server"]).toEqual({
        type: "local",
        command: ["node", "server.js"],
        enabled: true,
        timeout: 120000,
        protocol: "auto",
        codemode: false,
      });
      expect(mcp?.["remote-server"]).toEqual({
        type: "remote",
        url: "https://mcp.example.com/mcp",
        enabled: true,
        timeout: 60000,
        oauth: { clientId: "abc" },
        protocol: "2026-07-28",
      });
    });

    it("should round-trip enabledTools/disabledTools from rulesync format", async () => {
      // Start with rulesync format
      const rulesyncData = {
        mcpServers: {
          "server-a": {
            command: "node",
            args: ["a.js"],
            enabledTools: ["search", "read"],
            disabledTools: ["write"],
          },
          "server-b": {
            type: "sse",
            url: "https://example.com/mcp",
            disabledTools: ["delete"],
          },
        },
      };
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(rulesyncData),
      });

      // Step 1: Convert to OpenCode
      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      // Verify OpenCode format has tools map
      expect(opencodeMcp.getJson().tools).toEqual({
        "server-a_search": true,
        "server-a_read": true,
        "server-a_write": false,
        "server-b_delete": false,
      });

      // Step 2: Convert back to rulesync
      const backToRulesync = opencodeMcp.toRulesyncMcp();
      const backJson = JSON.parse(backToRulesync.getFileContent());

      expect(backJson.mcpServers["server-a"].enabledTools).toEqual(["search", "read"]);
      expect(backJson.mcpServers["server-a"].disabledTools).toEqual(["write"]);
      expect(backJson.mcpServers["server-b"].disabledTools).toEqual(["delete"]);
    });
  });

  describe("error handling", () => {
    it("should handle missing files by returning default empty mcp", async () => {
      // When both jsonc and json are missing, should return default mcp
      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
      });

      expect(opencodeMcp.getJson().mcp).toEqual({});
    });

    it("should handle missing files in global mode by returning default empty mcp", async () => {
      // When global files don't exist, should return default mcp
      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      expect(opencodeMcp.getJson().mcp).toEqual({});
    });

    it("should handle null mcp in existing file", async () => {
      const jsonData = {
        mcp: null,
      };
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify(jsonData));

      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
      });

      expect(opencodeMcp.getJson().mcp).toEqual({});
    });

    it("should handle undefined mcp in existing file", async () => {
      const jsonData = {
        otherProperty: "value",
      };
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify(jsonData));

      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
      });

      expect(opencodeMcp.getJson().mcp).toEqual({});
      expect((opencodeMcp.getJson() as any).otherProperty).toBe("value");
    });

    it("should read an empty file as an empty config", async () => {
      await writeFileContent(join(testDir, "opencode.json"), "");

      const imported = await OpencodeMcp.fromFile({ outputRoot: testDir });

      expect(imported.getJson()).toEqual({ mcp: {} });
    });

    it("should read a file with only whitespace as an empty config", async () => {
      await writeFileContent(join(testDir, "opencode.json"), "   \n\t  ");

      const imported = await OpencodeMcp.fromFile({ outputRoot: testDir });

      expect(imported.getJson()).toEqual({ mcp: {} });
    });

    it("should read opencode.jsonc file with comments", async () => {
      const jsoncContent = `{
  // This is a comment
  "mcp": {
    "exampleServer": {
      "type": "local",
      "command": ["npx", "example"],
      "enabled": true
    }
  }
}`;
      await writeFileContent(join(testDir, "opencode.jsonc"), jsoncContent);

      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
      });

      const exampleServer = opencodeMcp.getJson().mcp?.exampleServer;
      expect(exampleServer).toBeDefined();
      if (exampleServer?.type === "local") {
        expect(exampleServer.type).toBe("local");
        expect((exampleServer as any).command).toEqual(["npx", "example"]);
      }
    });

    it("should prefer opencode.jsonc over opencode.json when both exist", async () => {
      const jsonContent = {
        mcp: {
          fromJson: {
            type: "local",
            command: ["json"],
            enabled: true,
          },
        },
      };
      const jsoncContent = `{
  "mcp": {
    "fromJsonc": {
      "type": "local",
      "command": ["jsonc"],
      "enabled": true
    }
  }
}`;
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify(jsonContent));
      await writeFileContent(join(testDir, "opencode.jsonc"), jsoncContent);

      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
      });

      expect(opencodeMcp.getJson().mcp?.fromJsonc).toBeDefined();
      expect(opencodeMcp.getJson().mcp?.fromJson).toBeUndefined();
    });

    it("should fall back to opencode.json when opencode.jsonc does not exist", async () => {
      const jsonContent = {
        mcp: {
          fromJson: {
            type: "local",
            command: ["json"],
            enabled: true,
          },
        },
      };
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify(jsonContent));

      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
      });

      expect(opencodeMcp.getJson().mcp?.fromJson).toBeDefined();
    });

    it("should read opencode.jsonc in global mode", async () => {
      const jsoncContent = `{
  "mcp": {
    "globalServer": {
      "type": "local",
      "command": ["npx", "global"],
      "enabled": true
    }
  }
}`;
      await writeFileContent(join(testDir, ".config", "opencode", "opencode.jsonc"), jsoncContent);

      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      expect(opencodeMcp.getJson().mcp?.globalServer).toBeDefined();
    });

    it("should prefer opencode.jsonc over opencode.json in global mode", async () => {
      const jsonContent = {
        mcp: {
          fromJson: {
            type: "local",
            command: ["json"],
            enabled: true,
          },
        },
      };
      const jsoncContent = `{
  "mcp": {
    "fromJsonc": {
      "type": "local",
      "command": ["jsonc"],
      "enabled": true
    }
  }
}`;
      await writeFileContent(
        join(testDir, ".config", "opencode", "opencode.json"),
        JSON.stringify(jsonContent),
      );
      await writeFileContent(join(testDir, ".config", "opencode", "opencode.jsonc"), jsoncContent);

      const opencodeMcp = await OpencodeMcp.fromFile({
        outputRoot: testDir,
        global: true,
      });

      expect(opencodeMcp.getJson().mcp?.fromJsonc).toBeDefined();
      expect(opencodeMcp.getJson().mcp?.fromJson).toBeUndefined();
    });
  });

  describe("env variable format conversion", () => {
    it("should convert OpenCode env format {env:VAR} to canonical ${VAR} when importing (toRulesyncMcp)", () => {
      const opencodeConfig = {
        mcp: {
          "test-server": {
            type: "local",
            command: ["node", "server.js"],
            environment: {
              API_KEY: "{env:MY_API_KEY}",
              DEBUG: "true",
            },
            enabled: true,
          },
        },
      };

      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(opencodeConfig),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();
      const exported = JSON.parse(rulesyncMcp.getFileContent());

      expect(exported.mcpServers["test-server"].env.API_KEY).toBe("${MY_API_KEY}");
      expect(exported.mcpServers["test-server"].env.DEBUG).toBe("true");
    });

    it("should convert canonical env format ${VAR} to OpenCode {env:VAR} when exporting (fromRulesyncMcp)", async () => {
      const rulesyncConfig = {
        mcpServers: {
          "test-server": {
            command: "node",
            args: ["server.js"],
            env: {
              API_KEY: "${MY_API_KEY}",
              DEBUG: "true",
            },
          },
        },
      };

      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(rulesyncConfig),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        rulesyncMcp,
        validate: false,
      });
      const exported = opencodeMcp.getJson();

      const server = exported.mcp?.["test-server"];
      expect(server).toBeDefined();
      expect(server?.type).toBe("local");
      if (server && isOpencodeTransportServer(server) && server.type === "local") {
        expect(server.environment?.API_KEY).toBe("{env:MY_API_KEY}");
        expect(server.environment?.DEBUG).toBe("true");
      }
    });

    it("should preserve env variable values through round-trip conversion", async () => {
      const originalConfig = {
        mcpServers: {
          "test-server": {
            command: "node",
            args: ["server.js"],
            env: {
              API_KEY: "${MY_API_KEY}",
              HOST: "${HOST}",
              LITERAL: "static-value",
            },
          },
        },
      };

      // Start with canonical format in RulesyncMcp
      const rulesyncMcp1 = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(originalConfig),
      });

      // Convert to OpenCode format
      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        rulesyncMcp: rulesyncMcp1,
        validate: false,
      });

      // Convert back to canonical format
      const rulesyncMcp2 = opencodeMcp.toRulesyncMcp();
      const finalConfig = JSON.parse(rulesyncMcp2.getFileContent());

      expect(finalConfig.mcpServers["test-server"].env).toEqual(
        originalConfig.mcpServers["test-server"].env,
      );
    });

    it("should convert env vars in headers for remote servers when exporting (fromRulesyncMcp)", async () => {
      const rulesyncConfig = {
        mcpServers: {
          "remote-server": {
            type: "sse",
            url: "https://example.com/api/mcp",
            headers: {
              Authorization: "Bearer ${API_KEY}",
            },
          },
        },
      };

      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(rulesyncConfig),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        rulesyncMcp,
        validate: false,
      });
      const exported = opencodeMcp.getJson();

      const server = exported.mcp?.["remote-server"];
      expect(server).toBeDefined();
      expect(server?.type).toBe("remote");
      if (server && isOpencodeTransportServer(server) && server.type === "remote") {
        expect(server.headers?.Authorization).toBe("Bearer {env:API_KEY}");
      }
    });

    it("should convert env vars in headers for remote servers when importing (toRulesyncMcp)", () => {
      const opencodeConfig = {
        mcp: {
          "remote-server": {
            type: "remote",
            url: "https://example.com/api/mcp",
            headers: {
              Authorization: "Bearer {env:API_KEY}",
            },
            enabled: true,
          },
        },
      };

      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(opencodeConfig),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();
      const exported = JSON.parse(rulesyncMcp.getFileContent());

      expect(exported.mcpServers["remote-server"].headers.Authorization).toBe("Bearer ${API_KEY}");
    });

    it("should not convert Cursor format ${env:VAR} during OpenCode import", () => {
      const opencodeConfig = {
        mcp: {
          "test-server": {
            type: "local",
            command: ["node", "server.js"],
            environment: {
              CURSOR_STYLE: "${env:MY_KEY}",
              OPENCODE_STYLE: "{env:MY_KEY}",
            },
            enabled: true,
          },
        },
      };

      const opencodeMcp = new OpencodeMcp({
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify(opencodeConfig),
      });

      const rulesyncMcp = opencodeMcp.toRulesyncMcp();
      const exported = JSON.parse(rulesyncMcp.getFileContent());

      expect(exported.mcpServers["test-server"].env.CURSOR_STYLE).toBe("${env:MY_KEY}");
      expect(exported.mcpServers["test-server"].env.OPENCODE_STYLE).toBe("${MY_KEY}");
    });

    it("should preserve header env variable values through round-trip conversion", async () => {
      const originalConfig = {
        mcpServers: {
          "remote-server": {
            type: "sse",
            url: "https://example.com/api/mcp",
            headers: {
              Authorization: "Bearer ${API_KEY}",
              "X-Custom": "static-value",
            },
          },
        },
      };

      // Start with canonical format in RulesyncMcp
      const rulesyncMcp1 = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify(originalConfig),
      });

      // Convert to OpenCode format
      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        rulesyncMcp: rulesyncMcp1,
        validate: false,
      });

      // Verify intermediate OpenCode format
      const opencodeJson = opencodeMcp.getJson();
      const server = opencodeJson.mcp?.["remote-server"];
      expect(server?.type).toBe("remote");
      if (server && isOpencodeTransportServer(server) && server.type === "remote") {
        expect(server.headers?.Authorization).toBe("Bearer {env:API_KEY}");
        expect(server.headers?.["X-Custom"]).toBe("static-value");
      }

      // Convert back to canonical format
      const rulesyncMcp2 = opencodeMcp.toRulesyncMcp();
      const finalConfig = JSON.parse(rulesyncMcp2.getFileContent());

      expect(finalConfig.mcpServers["remote-server"].headers).toEqual(
        originalConfig.mcpServers["remote-server"].headers,
      );
    });
  });

  describe("fromInstructions", () => {
    it("should preserve an existing mcp/tools/$schema block when merging instructions", async () => {
      const existingConfig = {
        $schema: "https://opencode.ai/config.json",
        mcp: {
          "my-server": {
            type: "local",
            command: ["node", "server.js"],
            enabled: true,
          },
        },
        tools: {
          "my-server*": true,
        },
      };
      await writeFileContent(
        join(testDir, "opencode.jsonc"),
        JSON.stringify(existingConfig, null, 2),
      );

      const opencodeMcp = await OpencodeMcp.fromInstructions({
        outputRoot: testDir,
        instructions: [".opencode/memories/overview.md"],
      });
      if (opencodeMcp === null) throw new Error("expected a registrar result");

      const json = opencodeMcp.getJson();
      expect(json.mcp).toEqual(existingConfig.mcp);
      expect((json as any).tools).toEqual(existingConfig.tools);
      expect((json as any).$schema).toBe("https://opencode.ai/config.json");
      expect((json as any).instructions).toEqual([".opencode/memories/overview.md"]);
      expect(opencodeMcp.getRelativeFilePath()).toBe("opencode.jsonc");
    });

    it("should own the managed memories entries and preserve user entries verbatim", async () => {
      const existingConfig = {
        instructions: [
          // Managed dir: rebuilt from the current generate, so the entry for
          // the since-deleted a.md must not accumulate forever.
          ".opencode/memories/b.md",
          ".opencode/memories/a.md",
          // User entries outside the managed dir pass through verbatim.
          "docs/style.md",
        ],
      };
      await writeFileContent(
        join(testDir, "opencode.jsonc"),
        JSON.stringify(existingConfig, null, 2),
      );

      const opencodeMcp = await OpencodeMcp.fromInstructions({
        outputRoot: testDir,
        instructions: [".opencode/memories/b.md", ".opencode/memories/c.md"],
      });
      if (opencodeMcp === null) throw new Error("expected a registrar result");

      expect((opencodeMcp.getJson() as any).instructions).toEqual([
        ".opencode/memories/b.md",
        ".opencode/memories/c.md",
        "docs/style.md",
      ]);
    });

    it("should clear stale managed entries when the last rule is deleted", async () => {
      await writeFileContent(
        join(testDir, "opencode.jsonc"),
        JSON.stringify({
          instructions: [".opencode/memories/stale.md", "docs/style.md"],
          mcp: {},
        }),
      );

      const opencodeMcp = await OpencodeMcp.fromInstructions({
        outputRoot: testDir,
        instructions: [],
      });
      if (opencodeMcp === null) throw new Error("expected a registrar result");

      const json = opencodeMcp.getJson() as Record<string, unknown>;
      // The managed entry is owned and rebuilt (to nothing); the user entry
      // survives; an all-user list keeps the key, and mcp is untouched.
      expect(json.instructions).toEqual(["docs/style.md"]);
      expect(json.mcp).toEqual({});
    });

    it("should replace the legacy global spellings as managed entries", async () => {
      await ensureDir(join(testDir, ".config", "opencode"));
      await writeFileContent(
        join(testDir, ".config", "opencode", "opencode.json"),
        JSON.stringify({
          instructions: [
            ".config/opencode/memories/old.md",
            "memories/stale.md",
            "~/.config/opencode/memories/gone.md",
            "docs/user.md",
          ],
        }),
      );

      const opencodeMcp = await OpencodeMcp.fromInstructions({
        outputRoot: testDir,
        instructions: [".config/opencode/memories/style.md"],
        global: true,
      });
      if (opencodeMcp === null) throw new Error("expected a registrar result");

      const json = opencodeMcp.getJson() as Record<string, unknown>;
      expect(json.instructions).toEqual(["docs/user.md", "~/.config/opencode/memories/style.md"]);
    });

    it("should register global instructions as home-rooted paths", async () => {
      const opencodeMcp = await OpencodeMcp.fromInstructions({
        outputRoot: testDir,
        instructions: [".config/opencode/memories/overview.md"],
        global: true,
      });
      if (opencodeMcp === null) throw new Error("expected a registrar result");

      expect(opencodeMcp.getRelativeDirPath()).toBe(join(".config", "opencode"));
      const parsed = JSON.parse(opencodeMcp.getFileContent());
      // Inside a project OpenCode searches a relative entry from the workspace
      // up to the project root, so a global rule must be spelled from home.
      expect(parsed.instructions).toEqual(["~/.config/opencode/memories/overview.md"]);
    });

    it("should register OpenCode 1.x global instructions as home-rooted paths too", async () => {
      await ensureDir(join(testDir, ".config", "opencode"));
      await writeFileContent(
        join(testDir, ".config", "opencode", "opencode.json"),
        JSON.stringify({ instructions: ["memories/stale.md", "docs/user.md"] }),
      );

      const mcp = await Opencodev1Mcp.fromInstructions({
        outputRoot: testDir,
        instructions: [".config/opencode/memories/overview.md"],
        global: true,
      });
      if (mcp === null) throw new Error("expected a registrar result");

      expect((mcp.getJson() as Record<string, unknown>).instructions).toEqual([
        "docs/user.md",
        "~/.config/opencode/memories/overview.md",
      ]);
    });

    it("should fall back to opencode.json when only that file exists", async () => {
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ mcp: {} }, null, 2));

      const opencodeMcp = await OpencodeMcp.fromInstructions({
        outputRoot: testDir,
        instructions: [".opencode/memories/overview.md"],
      });
      if (opencodeMcp === null) throw new Error("expected a registrar result");

      expect(opencodeMcp.getRelativeFilePath()).toBe("opencode.json");
      expect((opencodeMcp.getJson() as any).instructions).toEqual([
        ".opencode/memories/overview.md",
      ]);
    });

    it("should create opencode.jsonc with instructions when no config exists", async () => {
      const opencodeMcp = await OpencodeMcp.fromInstructions({
        outputRoot: testDir,
        instructions: [".opencode/memories/overview.md"],
      });
      if (opencodeMcp === null) throw new Error("expected a registrar result");

      expect(opencodeMcp.getRelativeFilePath()).toBe("opencode.jsonc");
      expect((opencodeMcp.getJson() as any).instructions).toEqual([
        ".opencode/memories/overview.md",
      ]);
    });
  });

  describe("servers OpenCode cannot express", () => {
    it("should skip a server with no reachable transport instead of writing an empty command (OpenCode V1)", async () => {
      // `{type: "local", command: []}` is a server OpenCode cannot start, and
      // this adapter throws reading it back — so the file one generate wrote
      // would break the next import. `toggled` is the shape a `{"enabled":
      // false}` toggle imports as, and goes back out as one.
      const mockLogger = { warn: vi.fn() } as unknown as Logger;
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            toggled: { disabled: true, enabledTools: ["read"] },
            headless: { type: "stdio" },
            noUrl: { type: "http" },
            // `args[0]` must not become element 0 of OpenCode's `command` array.
            argsOnly: { type: "stdio", args: ["-y", "server"] },
            fine: { command: "npx", args: ["-y", "server"] },
          },
        }),
      });

      const opencodeMcp = await Opencodev1Mcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        logger: mockLogger,
      });
      const json = opencodeMcp.getJson() as any;

      expect(Object.keys(json.mcp)).toEqual(["toggled", "fine"]);
      // A transport-less server carrying an explicit disabled state is written
      // as the bare toggle OpenCode's own schema accepts, so the server it
      // switches off is not silently switched back on.
      expect(json.mcp.toggled).toEqual({ enabled: false });
      // The filters of a skipped server stay: the map reaches servers `mcp`
      // does not list, so they are not this entry's to take away.
      expect(json.tools).toEqual({ toggled_read: true });
      for (const name of ["headless", "noUrl", "argsOnly"]) {
        expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining(`skipping "${name}"`));
      }
    });

    it("should write a server carrying only httpUrl as remote", async () => {
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { gemini: { httpUrl: "https://example.com/mcp" } },
        }),
      });

      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
      });

      expect((opencodeMcp.getJson() as any).mcp.gemini).toEqual({
        type: "remote",
        url: "https://example.com/mcp",
        enabled: true,
      });
    });
  });
  describe("legacy {enabled}-only entries", () => {
    it("writes a toggle back so a disabled server is not switched on again (OpenCode V1)", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          mcp: {
            "builtin-server": { enabled: false },
            "local-one": { type: "local", command: ["bun", "x", "srv"] },
          },
        }),
      );

      // What importing the file above produces, after `forTarget` merges the
      // tool-scoped `opencode.mcpServers` block into the shared map: the
      // toggle keeps only its state.
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: {
            "builtin-server": { disabled: true },
            "local-one": { type: "stdio", command: "bun", args: ["x", "srv"] },
          },
        }),
      });

      const json = (
        await Opencodev1Mcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp })
      ).getJson() as { mcp?: Record<string, unknown> };

      expect(json.mcp?.["builtin-server"]).toEqual({ enabled: false });
      expect(json.mcp?.["local-one"]).toMatchObject({ type: "local" });
    });

    it("keeps the toggle already on disk when the canonical server states no disabled (OpenCode V1)", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ mcp: { "builtin-server": { enabled: false } } }),
      );

      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { "builtin-server": { enabledTools: ["read"] } },
        }),
      });

      const json = (
        await Opencodev1Mcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp })
      ).getJson() as { mcp?: Record<string, unknown> };

      // Writing `enabled: true` for a server that never asked to be enabled
      // would undo what the user turned off in another config layer.
      expect(json.mcp?.["builtin-server"]).toEqual({ enabled: false });
    });

    it("does not read a transport entry carrying oauth as a toggle", () => {
      expect(
        () =>
          new OpencodeMcp({
            outputRoot: testDir,
            relativeDirPath: ".",
            relativeFilePath: "opencode.json",
            fileContent: JSON.stringify({
              mcp: { broken: { enabled: true, oauth: { clientId: "x" } } },
            }),
          }),
      ).toThrow();
    });

    it("does not read a transport entry carrying codemode as a toggle", () => {
      // `codemode` is a passthrough key, not part of either transport schema's
      // `.def.shape`, so it has to be listed as a transport key explicitly or
      // `{"enabled": true, "codemode": false}` would be read as a toggle.
      expect(
        () =>
          new OpencodeMcp({
            outputRoot: testDir,
            relativeDirPath: ".",
            relativeFilePath: "opencode.json",
            fileContent: JSON.stringify({
              mcp: { broken: { enabled: true, codemode: false } },
            }),
          }),
      ).toThrow();
    });

    it("imports a bare toggle without aborting the servers beside it", async () => {
      const opencodeMcp = new OpencodeMcp({
        outputRoot: testDir,
        relativeDirPath: ".",
        relativeFilePath: "opencode.json",
        fileContent: JSON.stringify({
          mcp: {
            "builtin-server": { enabled: false },
            "local-one": { type: "local", command: ["bun", "x", "srv"] },
          },
        }),
      });

      const imported = JSON.parse(opencodeMcp.toRulesyncMcp().getFileContent());

      // The toggle names a server another config layer defines, so it carries
      // no transport and lands in the block only OpenCode reads, with just its
      // state crossing over.
      expect(imported.opencode.mcpServers["builtin-server"]).toEqual({ disabled: true });
      // The valid server beside it used to be lost with the whole import.
      expect(imported.mcpServers["local-one"]).toMatchObject({ type: "stdio", command: "bun" });
    });

    it("still rejects a malformed transport entry that happens to carry enabled", () => {
      expect(
        () =>
          new OpencodeMcp({
            outputRoot: testDir,
            relativeDirPath: ".",
            relativeFilePath: "opencode.json",
            fileContent: JSON.stringify({
              mcp: { broken: { type: "remote", enabled: true } },
            }),
          }),
      ).toThrow();
    });
  });
  it("keeps the comments of an existing opencode.jsonc when regenerating", async () => {
    const commented = [
      "{",
      "  // Why this project pins its own server list.",
      '  "mcp": { "stale": { "type": "local", "command": ["node", "old.js"] } }',
      "}",
    ].join("\n");
    await writeFileContent(join(testDir, "opencode.jsonc"), commented);
    const rulesyncMcp = new RulesyncMcp({
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({ mcpServers: { fresh: { command: "node" } } }),
    });

    const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

    expect(opencodeMcp.getFileContent()).toContain("// Why this project pins its own server list.");
    expect(Object.keys(opencodeMcp.getJson().mcp ?? {})).toEqual(["fresh"]);
    expect(opencodeMcp.validate().success).toBe(true);
  });

  describe("OpenCode V2 mcp spellings", () => {
    it("should merge the mcp.servers envelope into the flat map, a flat entry winning", () => {
      expect(
        lowerOpencodeV2Mcp({
          flat: { type: "local", command: ["a"] },
          servers: {
            flat: { type: "local", command: ["shadowed"] },
            nested: { type: "remote", url: "https://example.com/mcp" },
          },
        }),
      ).toEqual({
        flat: { type: "local", command: ["a"] },
        nested: { type: "remote", url: "https://example.com/mcp", enabled: true },
      });
    });

    it("should keep a server literally named servers or timeout", () => {
      const mcp = {
        servers: { type: "local", command: ["s"] },
        timeout: { type: "remote", url: "https://example.com/mcp" },
      };
      expect(lowerOpencodeV2Mcp(mcp)).toEqual(mcp);
    });

    it("should skip the global mcp.timeout object", () => {
      expect(
        lowerOpencodeV2Mcp({
          timeout: { catalog: 5000, execution: 5000 },
          servers: { a: { type: "local", command: ["a"] } },
        }),
      ).toEqual({ a: { type: "local", command: ["a"], enabled: true } });
    });

    it("should lower disabled, timeout objects and snake_case oauth keys like OpenCode V1", () => {
      expect(
        lowerOpencodeV2Mcp({
          servers: {
            off: { type: "local", command: ["a"], disabled: true, timeout: {} },
            same: {
              type: "remote",
              url: "https://example.com/mcp",
              timeout: { catalog: 9000, execution: 9000 },
              oauth: { client_id: "id", callback_port: 1234, scope: "read" },
              codemode: true,
            },
            startup: {
              type: "local",
              command: ["b"],
              timeout: { startup: 1000, catalog: 9000, execution: 9000 },
            },
            differs: { type: "local", command: ["c"], timeout: { catalog: 1, execution: 2 } },
            toggle: { enabled: false },
          },
        }),
      ).toEqual({
        off: { type: "local", command: ["a"], enabled: false },
        same: {
          type: "remote",
          url: "https://example.com/mcp",
          enabled: true,
          timeout: 9000,
          oauth: { clientId: "id", callbackPort: 1234, scope: "read" },
          codemode: true,
        },
        startup: { type: "local", command: ["b"], enabled: true },
        differs: { type: "local", command: ["c"], enabled: true },
        toggle: { enabled: false },
      });
    });

    it("should lower a V2-spelled flat entry and let an explicit enabled win over disabled", () => {
      expect(
        lowerOpencodeV2Mcp({
          a: { type: "local", command: ["a"], disabled: true },
          b: { type: "local", command: ["b"], enabled: true, disabled: true },
          c: { type: "local", command: ["c"], timeout: 3000 },
        }),
      ).toEqual({
        a: { type: "local", command: ["a"], enabled: false },
        b: { type: "local", command: ["b"], enabled: true },
        c: { type: "local", command: ["c"], timeout: 3000 },
      });
    });

    it("should not set the prototype from a server named __proto__", () => {
      const lowered = lowerOpencodeV2Mcp(
        JSON.parse('{"servers":{"__proto__":{"type":"local","command":["x"]}}}'),
      ) as Record<string, unknown>;
      expect(Object.getPrototypeOf(lowered)).toBe(Object.prototype);
      expect(Object.hasOwn(lowered, "__proto__")).toBe(true);
    });

    it("should import a V2-shaped opencode.json", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          mcp: {
            timeout: { catalog: 5000, execution: 5000 },
            servers: {
              fs: {
                type: "local",
                command: ["npx", "fs-server"],
                environment: { TOKEN: "{env:TOKEN}" },
                disabled: true,
                timeout: { catalog: 8000, execution: 8000 },
              },
              docs: { type: "remote", url: "https://example.com/mcp" },
            },
          },
          tools: { fs_write: false },
        }),
      );

      const opencodeMcp = await OpencodeMcp.fromFile({ outputRoot: testDir });
      const servers = JSON.parse(opencodeMcp.toRulesyncMcp().getFileContent()).mcpServers;

      expect(servers).toEqual({
        fs: {
          type: "stdio",
          command: "npx",
          args: ["fs-server"],
          env: { TOKEN: "${TOKEN}" },
          disabled: true,
          timeout: 8000,
          disabledTools: ["write"],
        },
        docs: { type: "http", url: "https://example.com/mcp" },
      });
    });

    it("should report each dropped V2 timeout", () => {
      const onDropped = vi.fn();
      lowerOpencodeV2Mcp(
        {
          timeout: { catalog: 5000, execution: 5000 },
          flat: { type: "local", command: ["a"], timeout: { startup: 1000 } },
          kept: { type: "local", command: ["k"], timeout: { catalog: 1, execution: 1 } },
          servers: {
            differs: { type: "local", command: ["c"], timeout: { catalog: 1, execution: 2 } },
            empty: { type: "local", command: ["e"], timeout: {} },
          },
        },
        onDropped,
      );
      expect(onDropped.mock.calls.map(([path]) => path)).toEqual([
        "mcp.timeout",
        "mcp.flat.timeout",
        "mcp.servers.differs.timeout",
      ]);
      onDropped.mockClear();
      lowerOpencodeV2Mcp({ timeout: {}, a: { type: "local", command: ["a"] } }, onDropped);
      expect(onDropped).not.toHaveBeenCalled();
    });

    it("should not rename snake_case-looking oauth keys inherited from Object.prototype", () => {
      const lowered = lowerOpencodeV2Mcp({
        servers: {
          r: {
            type: "remote",
            url: "https://example.com/mcp",
            oauth: { client_id: "id", constructor: "x", toString: "y" },
          },
        },
      }) as Record<string, Record<string, unknown>>;
      expect(lowered.r?.oauth).toEqual({ clientId: "id", constructor: "x", toString: "y" });
    });

    it("should warn on import about the V2 timeouts it drops", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          mcp: {
            timeout: { catalog: 5000, execution: 5000 },
            servers: {
              fs: { type: "local", command: ["fs"], timeout: { startup: 1000, catalog: 2000 } },
            },
          },
        }),
      );
      const mockLogger = { warn: vi.fn() } as unknown as Logger;

      await OpencodeMcp.fromFile({ outputRoot: testDir, logger: mockLogger });

      expect(mockLogger.warn).toHaveBeenCalledTimes(2);
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('"mcp.timeout"'));
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"mcp.servers.fs.timeout"'),
      );
    });

    it("should keep a toggle under the mcp.servers envelope on generate (OpenCode V1)", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ mcp: { servers: { shared: { enabled: false } } } }),
      );
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: { shared: {} } }),
      });

      const opencodeMcp = await Opencodev1Mcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(opencodeMcp.getJson().mcp).toEqual({ shared: { enabled: false } });
    });

    it("should register instructions in a V2-shaped opencode.json, leaving its mcp as is", async () => {
      const mcp = { servers: { fs: { type: "local", command: ["fs"], disabled: true } } };
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ mcp }));

      const opencodeMcp = await OpencodeMcp.fromInstructions({
        outputRoot: testDir,
        instructions: [".opencode/memories/style.md"],
      });

      expect(opencodeMcp?.validate().success).toBe(true);
      expect(JSON.parse(opencodeMcp?.getFileContent() ?? "{}")).toEqual({
        mcp,
        instructions: [".opencode/memories/style.md"],
      });
    });

    it("should round-trip a V2-shaped opencode.json to the flat V1 shape, warning about what is lost (OpenCode V1)", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          mcp: {
            timeout: { startup: 45000 },
            servers: {
              x: {
                type: "remote",
                url: "https://example.com/mcp",
                oauth: { client_id: "a" },
                timeout: { catalog: 9000, execution: 9000 },
              },
              fs: { type: "local", command: ["npx", "fs"], disabled: true },
            },
          },
        }),
      );
      const mockLogger = { warn: vi.fn() } as unknown as Logger;

      const imported = await Opencodev1Mcp.fromFile({ outputRoot: testDir });
      const generated = await Opencodev1Mcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: imported.toRulesyncMcp(),
        logger: mockLogger,
      });

      expect(JSON.parse(generated.getFileContent())).toEqual({
        mcp: {
          x: {
            type: "remote",
            url: "https://example.com/mcp",
            oauth: { clientId: "a" },
            timeout: 9000,
            enabled: true,
          },
          fs: { type: "local", command: ["npx", "fs"], enabled: false },
        },
      });
      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"mcp.servers" and "mcp.timeout" are not kept'),
      );
    });

    it("should not warn on generate about an empty global mcp.timeout or a flat mcp", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ mcp: { timeout: {}, a: { type: "local", command: ["a"] } } }),
      );
      const mockLogger = { warn: vi.fn() } as unknown as Logger;
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: { a: { type: "stdio", command: "a" } } }),
      });

      await OpencodeMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, logger: mockLogger });

      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it("should not warn on import about an empty global mcp.timeout", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ mcp: { timeout: {}, servers: { a: { type: "local", command: ["a"] } } } }),
      );
      const mockLogger = { warn: vi.fn() } as unknown as Logger;

      const opencodeMcp = await OpencodeMcp.fromFile({ outputRoot: testDir, logger: mockLogger });

      expect(Object.keys(opencodeMcp.getJson().mcp ?? {})).toEqual(["a"]);
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it("should reject a non-object mcp.servers envelope entry", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ mcp: { servers: { a: "not a server" } } }),
      );

      await expect(OpencodeMcp.fromFile({ outputRoot: testDir })).rejects.toThrow(/^mcp\.a: /);
    });

    it("should pass oauth: false through", () => {
      expect(
        lowerOpencodeV2Mcp({
          servers: { r: { type: "remote", url: "https://example.com/mcp", oauth: false } },
        }),
      ).toEqual({
        r: { type: "remote", url: "https://example.com/mcp", oauth: false, enabled: true },
      });
    });

    it("should drop and report auth_server_metadata_url, which OpenCode V1 has no spelling for", () => {
      const onDropped = vi.fn();
      expect(
        lowerOpencodeV2Mcp(
          {
            servers: {
              r: {
                type: "remote",
                url: "https://example.com/mcp",
                oauth: {
                  client_id: "id",
                  auth_server_metadata_url: "https://example.com/.well-known/oauth",
                },
              },
            },
          },
          onDropped,
        ),
      ).toEqual({
        r: {
          type: "remote",
          url: "https://example.com/mcp",
          oauth: { clientId: "id" },
          enabled: true,
        },
      });
      expect(onDropped.mock.calls).toEqual([
        ["mcp.servers.r.oauth.auth_server_metadata_url", "unsupported"],
      ]);
    });

    it("should report an envelope entry shadowed by a different flat entry", () => {
      const onDropped = vi.fn();
      expect(
        lowerOpencodeV2Mcp(
          {
            same: { type: "local", command: ["s"] },
            differs: { type: "local", command: ["a"] },
            servers: {
              same: { type: "local", command: ["s"] },
              differs: { type: "local", command: ["b"] },
            },
          },
          onDropped,
        ),
      ).toEqual({
        same: { type: "local", command: ["s"] },
        differs: { type: "local", command: ["a"] },
      });
      expect(onDropped.mock.calls).toEqual([["mcp.servers.differs", "conflict"]]);
    });

    it.each([
      ["a C0 escape", "evil\u001b[31m", "\u001b"],
      ["a C1 control", "evil\u009b31m", "\u009b"],
      ["a bidi override", "evil\u202egnp.exe", "\u202e"],
    ])(
      "should warn on import about a shadowed envelope entry, stripping %s from its name",
      async (_label, name, character) => {
        await writeFileContent(
          join(testDir, "opencode.json"),
          JSON.stringify({
            mcp: {
              [name]: { type: "local", command: ["a"] },
              servers: { [name]: { type: "local", command: ["b"] } },
            },
          }),
        );
        const mockLogger = { warn: vi.fn() } as unknown as Logger;

        await OpencodeMcp.fromFile({ outputRoot: testDir, logger: mockLogger });

        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        const message = vi.mocked(mockLogger.warn).mock.calls[0]?.[0] ?? "";
        expect(message).toContain('"mcp.servers.evil');
        expect(message).toContain("conflicts with a V1 value");
        expect(message).not.toContain(character);
      },
    );

    it("should quote the server name and dropped keys of a toggle written for a transport-less server (OpenCode V1)", async () => {
      const mockLogger = { warn: vi.fn() } as unknown as Logger;
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { "off\u202e\u009b": { disabled: true, timeout: 5 } },
        }),
      });

      await Opencodev1Mcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, logger: mockLogger });

      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      const message = vi.mocked(mockLogger.warn).mock.calls[0]?.[0] ?? "";
      expect(message).toContain('"off"');
      expect(message).toContain('"timeout" is dropped');
      expect(message).not.toMatch(/[\u009b\u202e]/);
    });

    it("should lower only local and remote entries, leaving the rest for the schema", () => {
      const mcp = {
        servers: {
          untyped: { disabled: true },
          enabledString: { type: "local", command: ["a"], enabled: "false" },
          disabledString: { type: "local", command: ["b"], disabled: "true" },
        },
      };
      expect(lowerOpencodeV2Mcp(mcp)).toEqual(mcp.servers);
    });

    it.each([
      ["an untyped disabled entry", { a: { disabled: true } }],
      ["a non-boolean enabled", { a: { type: "local", command: ["a"], enabled: "false" } }],
      ["a non-boolean disabled", { a: { type: "local", command: ["a"], disabled: "true" } }],
    ])("should reject %s on import", async (_label, servers) => {
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ mcp: { servers } }));

      await expect(OpencodeMcp.fromFile({ outputRoot: testDir })).rejects.toThrow(/^mcp\.a: /);
    });

    it("should still accept a toggle carrying both enabled and disabled", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ mcp: { servers: { shared: { enabled: false, disabled: true } } } }),
      );

      const opencodeMcp = await OpencodeMcp.fromFile({ outputRoot: testDir });

      expect(opencodeMcp.getJson().mcp).toEqual({ shared: { enabled: false, disabled: true } });
    });

    it("should report a disabled that contradicts the server's own enabled", () => {
      const onDropped = vi.fn();
      expect(
        lowerOpencodeV2Mcp(
          {
            a: { type: "local", command: ["a"], enabled: true, disabled: true },
            b: { type: "local", command: ["b"], enabled: true, disabled: false },
          },
          onDropped,
        ),
      ).toEqual({
        a: { type: "local", command: ["a"], enabled: true },
        b: { type: "local", command: ["b"], enabled: true },
      });
      expect(onDropped.mock.calls).toEqual([["mcp.a.disabled", "conflict"]]);
    });

    it("should drop and report a per-server timeout object whose values are not positive integers", () => {
      const onDropped = vi.fn();
      expect(
        lowerOpencodeV2Mcp(
          {
            servers: {
              zero: { type: "local", command: ["z"], timeout: { catalog: 0, execution: 0 } },
              fraction: {
                type: "local",
                command: ["f"],
                timeout: { catalog: 1.5, execution: 1.5 },
              },
            },
          },
          onDropped,
        ),
      ).toEqual({
        zero: { type: "local", command: ["z"], enabled: true },
        fraction: { type: "local", command: ["f"], enabled: true },
      });
      expect(onDropped.mock.calls).toEqual([
        ["mcp.servers.zero.timeout", "unsupported"],
        ["mcp.servers.fraction.timeout", "unsupported"],
      ]);
    });

    it("should not warn on generate about an empty mcp.servers envelope", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ mcp: { servers: {} } }),
      );
      const mockLogger = { warn: vi.fn() } as unknown as Logger;
      const rulesyncMcp = new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: { a: { type: "stdio", command: "a" } } }),
      });

      await OpencodeMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp, logger: mockLogger });

      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it("should read a global mcp.timeout with a non-positive-integer value as a server", () => {
      for (const timeout of [{ startup: "30s" }, { catalog: 0 }, { execution: 1.5 }]) {
        expect(lowerOpencodeV2Mcp({ timeout })).toEqual({ timeout });
      }
      expect(lowerOpencodeV2Mcp({ timeout: { startup: 30000 } })).toEqual({});
    });
  });
});

describe("OpencodeMcp retraction (issue #2562)", () => {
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

  it("retracts mcp when no server is left, keeping unrelated keys", async () => {
    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify({ other: 1, mcp: { old: { type: "local", command: ["old"] } } }),
    );
    const mcp = await OpencodeMcp.fromRulesyncMcp({
      outputRoot: testDir,
      rulesyncMcp: new RulesyncMcp({
        relativeDirPath: ".rulesync",
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers: {} }),
      }),
    });

    expect(JSON.parse(mcp.getFileContent())).toEqual({ other: 1 });
  });

  describe('configShape "v2"', () => {
    const v2Options = { configShape: "v2" };
    const makeRulesyncMcp = (mcpServers: Record<string, unknown>) =>
      new RulesyncMcp({
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "mcp.json",
        fileContent: JSON.stringify({ mcpServers }),
      });

    it("should write servers under mcp.servers with disabled only when disabled", async () => {
      const opencodeMcp = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp({
          fs: { type: "stdio", command: "npx", args: ["fs"], env: { A: "${A}" } },
          off: { type: "stdio", command: "off", disabled: true },
          web: {
            type: "http",
            url: "https://example.com/mcp",
            timeout: 5000,
            oauth: { clientId: "id", callbackPort: 8080 },
            protocol: "auto",
            codemode: false,
          },
        }),
        featureOptions: v2Options,
      });

      expect(opencodeMcp.validate().success).toBe(true);
      expect(JSON.parse(opencodeMcp.getFileContent())).toEqual({
        mcp: {
          servers: {
            fs: { type: "local", command: ["npx", "fs"], environment: { A: "{env:A}" } },
            off: { type: "local", command: ["off"], disabled: true },
            web: {
              type: "remote",
              url: "https://example.com/mcp",
              timeout: { catalog: 5000, execution: 5000 },
              oauth: { client_id: "id", callback_port: 8080 },
              protocol: "auto",
              codemode: false,
            },
          },
        },
      });
    });

    it("should round-trip the per-server pool key (OpenCode 2.2.6+) in the V2 shape", async () => {
      const config = {
        mcp: {
          servers: {
            cf: { type: "remote", url: "https://example.com/mcp", pool: true },
            fs: { type: "local", command: ["npx", "fs"], pool: false },
          },
        },
      };
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify(config));

      const imported = await OpencodeMcp.fromFile({ outputRoot: testDir });
      const rulesyncMcp = imported.toRulesyncMcp();
      expect(JSON.parse(rulesyncMcp.getFileContent()).mcpServers.cf).toMatchObject({
        type: "http",
        url: "https://example.com/mcp",
        pool: true,
      });

      const generated = await OpencodeMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(generated.validate().success).toBe(true);
      expect(JSON.parse(generated.getFileContent())).toEqual(config);
    });

    it("should not add pool to any target when the canonical server does not carry it", async () => {
      const rulesyncMcp = makeRulesyncMcp({
        web: { type: "http", url: "https://example.com/mcp", protocol: "auto" },
      });

      const v2 = await OpencodeMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
      const v1 = await Opencodev1Mcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(JSON.parse(v2.getFileContent()).mcp.servers.web).not.toHaveProperty("pool");
      expect(JSON.parse(v1.getFileContent()).mcp.web).not.toHaveProperty("pool");
    });

    it("should write the V1 flat map for OpenCode V1 by default and for OpenCode with configShape v1", async () => {
      const rulesyncMcp = makeRulesyncMcp({ fs: { type: "stdio", command: "fs" } });
      const expected = { mcp: { fs: { type: "local", command: ["fs"], enabled: true } } };

      const v1Default = await Opencodev1Mcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });
      const withV1 = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp,
        featureOptions: { configShape: "v1" },
      });
      const v2Default = await OpencodeMcp.fromRulesyncMcp({ outputRoot: testDir, rulesyncMcp });

      expect(JSON.parse(v1Default.getFileContent())).toEqual(expected);
      expect(JSON.parse(withV1.getFileContent())).toEqual(expected);
      expect(JSON.parse(v2Default.getFileContent())).toEqual({
        mcp: { servers: { fs: { type: "local", command: ["fs"] } } },
      });
    });

    it("should round-trip a V2-shaped opencode.json without changing its shape or warning", async () => {
      const config = {
        mcp: {
          timeout: { startup: 45000 },
          servers: {
            x: {
              type: "remote",
              url: "https://example.com/mcp",
              oauth: { client_id: "a", auth_server_metadata_url: "https://auth.example.com" },
              timeout: { startup: 1000, catalog: 9000 },
              protocol: "2026-07-28",
              codemode: false,
            },
            y: {
              type: "remote",
              url: "https://example.com/y",
              timeout: { catalog: 7000, execution: 7000 },
            },
            fs: { type: "local", command: ["npx", "fs"], disabled: true },
          },
        },
      };
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify(config));
      const mockLogger = { warn: vi.fn() } as unknown as Logger;

      const imported = await OpencodeMcp.fromFile({ outputRoot: testDir });
      const generated = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: imported.toRulesyncMcp(),
        logger: mockLogger,
        featureOptions: v2Options,
      });

      expect(JSON.parse(generated.getFileContent())).toEqual(config);
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it("should move flat V1 entries of an existing file under mcp.servers", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({ mcp: { fs: { type: "local", command: ["fs"], enabled: false } } }),
      );
      const mockLogger = { warn: vi.fn() } as unknown as Logger;

      const imported = await OpencodeMcp.fromFile({ outputRoot: testDir });
      const generated = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: imported.toRulesyncMcp(),
        logger: mockLogger,
        featureOptions: v2Options,
      });

      expect(JSON.parse(generated.getFileContent())).toEqual({
        mcp: { servers: { fs: { type: "local", command: ["fs"], disabled: true } } },
      });
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it("should skip a transport-less server with a warning, as V2 has no toggle entry", async () => {
      const mockLogger = { warn: vi.fn() } as unknown as Logger;

      const generated = await OpencodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: makeRulesyncMcp({
          shared: { disabled: true },
          fs: { type: "stdio", command: "fs" },
        }),
        logger: mockLogger,
        featureOptions: v2Options,
      });

      expect(JSON.parse(generated.getFileContent())).toEqual({
        mcp: { servers: { fs: { type: "local", command: ["fs"] } } },
      });
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining("no toggle-only entry"));
    });

    it("should reject an unknown configShape", async () => {
      await expect(
        OpencodeMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: makeRulesyncMcp({}),
          featureOptions: { configShape: "v3" },
        }),
      ).rejects.toThrow('`configShape` must be either "v1" or "v2"');
    });
  });
});
