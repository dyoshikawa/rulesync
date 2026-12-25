import { writeFileSync } from "node:fs";
import { lstat, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_MCP_SCHEMA_URL } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ALLOW_UNLOCKED_WRITES_ENV, withAdvisoryLock } from "../../utils/advisory-lock.js";
import {
  fileExists,
  readFileContent,
  writeFileContent,
  writeFileContentAtomic,
} from "../../utils/file.js";
import { fallbackLogger } from "../../utils/logger.js";
import { McpProcessor } from "./mcp-processor.js";
import { MusecodeMcp } from "./musecode-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import { ToolMcp } from "./tool-mcp.js";

describe("MusecodeMcp", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const testSetup = await setupTestDirectory();
    testDir = testSetup.testDir;
    cleanup = testSetup.cleanup;
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  const settingsPath = () => join(testDir, ".config", "muse", "settings.json");

  const buildRulesyncMcp = (mcpServers: Record<string, unknown>): RulesyncMcp =>
    new RulesyncMcp({
      outputRoot: testDir,
      relativeDirPath: ".rulesync",
      relativeFilePath: ".mcp.json",
      fileContent: JSON.stringify({ mcpServers }),
    });

  describe("getSettablePaths", () => {
    it("should point to .config/muse/settings.json at both scopes", () => {
      const expected = {
        relativeDirPath: join(".config", "muse"),
        relativeFilePath: "settings.json",
      };
      expect(MusecodeMcp.getSettablePaths({ global: true })).toEqual(expected);
      expect(MusecodeMcp.getSettablePaths()).toEqual(expected);
    });
  });

  describe("isDeletable", () => {
    it("should never be deletable (the user's primary settings file)", () => {
      const mcp = new MusecodeMcp({
        outputRoot: testDir,
        relativeDirPath: join(".config", "muse"),
        relativeFilePath: "settings.json",
        fileContent: "{}",
        global: true,
      });
      expect(mcp.isDeletable()).toBe(false);
    });
  });

  describe("fromRulesyncMcp", () => {
    it("should throw in non-global mode", async () => {
      await expect(
        MusecodeMcp.fromRulesyncMcp({
          outputRoot: testDir,
          rulesyncMcp: buildRulesyncMcp({}),
          global: false,
        }),
      ).rejects.toThrow(/global-only/);
    });

    it("should convert stdio servers to Muse Code's native shape", async () => {
      const mcp = await MusecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          fs: { command: "fs-server", args: ["--root", "."], env: { TOKEN: "x" } },
        }),
        global: true,
      });

      expect(mcp.getJson().mcp_servers).toEqual({
        fs: {
          transport: "stdio",
          command: "fs-server",
          args: ["--root", "."],
          env: { TOKEN: "x" },
        },
      });
    });

    it("should convert remote servers to streamable_http with url/headers", async () => {
      const mcp = await MusecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          remote: {
            type: "http",
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer x" },
          },
        }),
        global: true,
      });

      expect(mcp.getJson().mcp_servers).toEqual({
        remote: {
          transport: "streamable_http",
          url: "https://example.com/mcp",
          headers: { Authorization: "Bearer x" },
        },
      });
    });

    it("should map disabled: true to enabled: false and skip transport-less servers", async () => {
      const mcp = await MusecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          off: { command: "srv", disabled: true },
          broken: { disabledTools: ["x"] },
        }),
        global: true,
      });

      expect(mcp.getJson().mcp_servers).toEqual({
        off: { transport: "stdio", command: "srv", args: [], enabled: false },
      });
    });

    it("should warn-and-skip a stdio server that carries only args instead of promoting args[0]", async () => {
      const logger = createMockLogger();
      const mcp = await MusecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          "args-only": { type: "stdio", args: ["-y", "git-mcp"] },
          kept: { command: "keeper" },
        }),
        global: true,
        logger,
      });

      expect(mcp.getJson().mcp_servers).toEqual({
        kept: { transport: "stdio", command: "keeper", args: [] },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'skipping "args-only" because it declares a stdio transport without a command',
        ),
      );
    });

    it("should warn-and-skip sse and ws servers instead of rewriting them to streamable_http", async () => {
      const logger = createMockLogger();
      const mcp = await MusecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          legacy: { type: "sse", url: "https://example.com/sse" },
          socket: { type: "ws", url: "wss://example.com/ws" },
          "bare-ws-url": { url: "ws://example.com/ws" },
          kept: { type: "http", url: "https://example.com/mcp" },
        }),
        global: true,
        logger,
      });

      // Only the streamable-HTTP-capable server survives; sse/ws servers would
      // not connect over Muse Code's streamable_http transport.
      expect(mcp.getJson().mcp_servers).toEqual({
        kept: { transport: "streamable_http", url: "https://example.com/mcp" },
      });
      for (const [serverName, transport] of [
        ["legacy", "sse"],
        ["socket", "ws"],
        ["bare-ws-url", "ws"],
      ] as const) {
        expect(
          logger.warn.mock.calls.some(
            ([message]) =>
              typeof message === "string" &&
              message.includes(`"${serverName}"`) &&
              message.includes(`"${transport}"`),
          ),
        ).toBe(true);
      }
    });

    it("should write musecodeMode out under Muse Code's own mode key", async () => {
      const mcp = await MusecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          // Both documented values, including the one that matches Muse Code's
          // default: an authored `required` is written rather than dropped as
          // redundant, so a generate does not silently rewrite the file.
          flaky: { command: "flaky-server", musecodeMode: "optional" },
          core: { command: "core-server", musecodeMode: "required" },
          plain: { command: "plain-server" },
        }),
        global: true,
      });

      expect(mcp.getJson().mcp_servers).toEqual({
        flaky: { transport: "stdio", command: "flaky-server", args: [], mode: "optional" },
        core: { transport: "stdio", command: "core-server", args: [], mode: "required" },
        plain: { transport: "stdio", command: "plain-server", args: [] },
      });
    });

    it("should bootstrap schema_version: 1 when creating the file", async () => {
      const mcp = await MusecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({ fs: { command: "fs" } }),
        global: true,
      });

      expect(mcp.getJson().schema_version).toBe(1);
    });

    it("should preserve an existing schema_version and other settings keys", async () => {
      await writeFileContent(
        settingsPath(),
        JSON.stringify(
          {
            schema_version: 2,
            model: "muse-large",
            mcp_servers: { old: { transport: "stdio", command: "old" } },
          },
          null,
          2,
        ),
      );

      const mcp = await MusecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({ fs: { command: "fs" } }),
        global: true,
      });

      const json = mcp.getJson();
      expect(json.schema_version).toBe(2);
      expect(json.model).toBe("muse-large");
      // mcp_servers is replaced with the rulesync servers (old one removed).
      expect(json.mcp_servers).toEqual({
        fs: { transport: "stdio", command: "fs", args: [] },
      });
    });
  });

  describe("fromFile", () => {
    it("should throw in non-global mode", async () => {
      await expect(MusecodeMcp.fromFile({ outputRoot: testDir, global: false })).rejects.toThrow(
        /global-only/,
      );
    });

    it("should read existing settings and surface mcp_servers", async () => {
      await writeFileContent(
        settingsPath(),
        JSON.stringify({
          schema_version: 1,
          mcp_servers: { fs: { transport: "stdio", command: "fs" } },
        }),
      );

      const mcp = await MusecodeMcp.fromFile({ outputRoot: testDir, global: true });
      expect(mcp.getJson().mcp_servers).toEqual({ fs: { transport: "stdio", command: "fs" } });
    });

    it("should default to an empty document when file is missing", async () => {
      const mcp = await MusecodeMcp.fromFile({ outputRoot: testDir, global: true });
      expect(mcp.getJson()).toEqual({});
    });
  });

  describe("toRulesyncMcp", () => {
    it("should convert back to canonical servers without leaking settings keys", () => {
      const mcp = new MusecodeMcp({
        outputRoot: testDir,
        relativeDirPath: join(".config", "muse"),
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          schema_version: 1,
          model: "muse-large",
          mcp_servers: {
            fs: { transport: "stdio", command: "fs", args: ["--x"], env: { A: "1" } },
            remote: {
              transport: "streamable_http",
              url: "https://example.com/mcp",
              enabled: false,
              framing: "ndjson",
            },
          },
        }),
        global: true,
      });

      const rulesyncMcp = mcp.toRulesyncMcp();
      const json = JSON.parse(rulesyncMcp.getFileContent());
      expect(json.$schema).toBe(RULESYNC_MCP_SCHEMA_URL);
      expect(json.mcpServers).toEqual({
        fs: { command: "fs", args: ["--x"], env: { A: "1" } },
        // `transport` is dropped, `enabled: false` maps to `disabled: true`,
        // unknown keys (`framing`) pass through.
        remote: { url: "https://example.com/mcp", disabled: true, framing: "ndjson" },
      });
      expect(json.schema_version).toBeUndefined();
      expect(json.model).toBeUndefined();
    });
  });

  describe("mode round-trip", () => {
    const importSettings = (mcpServers: Record<string, unknown>): MusecodeMcp =>
      new MusecodeMcp({
        outputRoot: testDir,
        relativeDirPath: join(".config", "muse"),
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({ schema_version: 1, mcp_servers: mcpServers }),
        global: true,
      });

    it("should lift a documented mode into musecodeMode on import", () => {
      const rulesyncMcp = importSettings({
        flaky: { transport: "stdio", command: "flaky-server", mode: "optional" },
        core: { transport: "stdio", command: "core-server", mode: "required" },
      }).toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent()).mcpServers).toEqual({
        flaky: { command: "flaky-server", musecodeMode: "optional" },
        core: { command: "core-server", musecodeMode: "required" },
      });
    });

    it("should drop a rulesync-side musecodeMode found in the settings file", () => {
      // Muse Code never writes `musecodeMode`, so one in settings.json is noise.
      // Passing it through would put an unchecked value into `.rulesync/mcp.json`
      // under a key typed as exactly two values, and the next parse would reject
      // the whole file rather than just this entry.
      const rulesyncMcp = importSettings({
        junk: { transport: "stdio", command: "junk-server", musecodeMode: 5 },
        both: {
          transport: "stdio",
          command: "both-server",
          mode: "optional",
          musecodeMode: "GARBAGE",
        },
      }).toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent()).mcpServers).toEqual({
        junk: { command: "junk-server" },
        both: { command: "both-server", musecodeMode: "optional" },
      });
    });

    it("should drop an undocumented mode with a warning instead of passing it through", () => {
      // Keeping it would copy a Muse Code key into every OTHER target's config,
      // since `McpServerSchema` is loose — while Muse Code's own generate would
      // still not emit it. Dropping loses nothing the next generate kept.
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});

      const rulesyncMcp = importSettings({
        odd: { transport: "stdio", command: "odd-server", mode: "lazy" },
      }).toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent()).mcpServers).toEqual({
        odd: { command: "odd-server" },
      });
      // Both halves quoted by the serializer, since both come off disk.
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('"lazy"'));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('"odd"'));
      warnSpy.mockRestore();
    });

    it("should carry mode alongside a remote transport and a disabled server", () => {
      // `mode` is appended after the transport branch, so the remote path and
      // the `enabled: false` path both have to keep it.
      const settings = {
        remote: {
          transport: "streamable_http",
          url: "https://example.com/mcp",
          mode: "optional",
        },
        off: { transport: "stdio", command: "off-server", enabled: false, mode: "required" },
      };

      const rulesyncMcp = importSettings(settings).toRulesyncMcp();
      expect(JSON.parse(rulesyncMcp.getFileContent()).mcpServers).toEqual({
        remote: { url: "https://example.com/mcp", musecodeMode: "optional" },
        off: { command: "off-server", disabled: true, musecodeMode: "required" },
      });
    });

    it("should keep musecodeMode through the pipeline generate actually runs", async () => {
      // The re-merge reads `getJson().mcpServers` off whatever instance the
      // processor hands over, which is a rebuilt one: `forTarget()` folds the
      // tool-scoped `musecode` block into the shared map and `stripMcpServerFields`
      // rebuilds it again. Both steps are the only way the re-merge can break, and
      // constructing a RulesyncMcp directly (as the tests above do) skips them.
      const source = new RulesyncMcp({
        outputRoot: testDir,
        relativeDirPath: ".rulesync",
        relativeFilePath: ".mcp.json",
        fileContent: JSON.stringify({
          mcpServers: { shared: { command: "shared-server", musecodeMode: "optional" } },
          musecode: {
            mcpServers: { scoped: { command: "scoped-server", musecodeMode: "required" } },
          },
        }),
      });

      const mcp = await MusecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        // musecode's meta sets both supportsEnabledTools and supportsDisabledTools
        // to false, so these are the fields `mcp-processor.ts` strips for it.
        rulesyncMcp: source
          .forTarget({ toolTarget: "musecode" })
          .stripMcpServerFields(["enabledTools", "disabledTools"]),
        global: true,
      });

      expect(mcp.getJson().mcp_servers).toEqual({
        shared: { transport: "stdio", command: "shared-server", args: [], mode: "optional" },
        scoped: { transport: "stdio", command: "scoped-server", args: [], mode: "required" },
      });
    });

    it("should survive an import followed by a generate", async () => {
      // The regression #2769 reported: before `musecodeMode` existed, `mode`
      // came back as an unknown key and the next generate dropped it silently.
      const imported = importSettings({
        flaky: { transport: "stdio", command: "flaky-server", args: ["--x"], mode: "optional" },
      }).toRulesyncMcp();

      const regenerated = await MusecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: imported,
        global: true,
      });

      expect(regenerated.getJson().mcp_servers).toEqual({
        flaky: { transport: "stdio", command: "flaky-server", args: ["--x"], mode: "optional" },
      });
    });
  });

  describe("cwd and timeouts", () => {
    const importSettings = (settings: Record<string, unknown>): MusecodeMcp =>
      new MusecodeMcp({
        outputRoot: testDir,
        relativeDirPath: join(".config", "muse"),
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({ schema_version: 1, ...settings }),
        global: true,
      });

    it("should write cwd for stdio servers and map ms timeouts to whole seconds", async () => {
      const mcp = await MusecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          fs: { command: "fs", cwd: "/srv/fs", timeout: 30000, networkTimeout: 1500 },
          remote: { type: "http", url: "https://example.com/mcp", timeout: 900000, cwd: "/x" },
        }),
        global: true,
      });

      expect(mcp.getJson().mcp_servers).toEqual({
        fs: {
          transport: "stdio",
          command: "fs",
          args: [],
          cwd: "/srv/fs",
          tool_timeout_sec: 30,
          // Rounded up rather than down: never a shorter budget than authored.
          startup_timeout_sec: 2,
        },
        // `cwd` is a stdio setting, so a remote server does not carry it.
        remote: {
          transport: "streamable_http",
          url: "https://example.com/mcp",
          tool_timeout_sec: 900,
        },
      });
    });

    it("should not write a zero, negative or empty value", async () => {
      const mcp = await MusecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({
          fs: { command: "fs", cwd: "", timeout: 0, networkTimeout: -1 },
        }),
        global: true,
      });

      expect(mcp.getJson().mcp_servers).toEqual({
        fs: { transport: "stdio", command: "fs", args: [] },
      });
    });

    it("should map *_timeout_sec back to canonical milliseconds on import and keep cwd", () => {
      const rulesyncMcp = importSettings({
        mcp_servers: {
          fs: {
            transport: "stdio",
            command: "fs",
            cwd: "/srv/fs",
            tool_timeout_sec: 30,
            startup_timeout_sec: 1.1,
          },
        },
      }).toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent()).mcpServers).toEqual({
        fs: { command: "fs", cwd: "/srv/fs", timeout: 30000, networkTimeout: 1100 },
      });
    });

    it("should drop an unusable *_timeout_sec with a warning instead of passing it through", () => {
      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});

      const rulesyncMcp = importSettings({
        mcp_servers: {
          fs: { transport: "stdio", command: "fs", tool_timeout_sec: "30", startup_timeout_sec: 0 },
        },
      }).toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent()).mcpServers).toEqual({
        fs: { command: "fs" },
      });
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy.mock.calls[0]?.[0]).toContain("tool_timeout_sec");
      expect(warnSpy.mock.calls[1]?.[0]).toContain("startup_timeout_sec");
    });
  });

  describe("mcpServers alias", () => {
    const importSettings = (settings: Record<string, unknown>): MusecodeMcp =>
      new MusecodeMcp({
        outputRoot: testDir,
        relativeDirPath: join(".config", "muse"),
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({ schema_version: 1, ...settings }),
        global: true,
      });

    it("should import servers from a file that uses only mcpServers", () => {
      const rulesyncMcp = importSettings({
        mcpServers: { fs: { transport: "stdio", command: "fs" } },
      }).toRulesyncMcp();

      expect(JSON.parse(rulesyncMcp.getFileContent()).mcpServers).toEqual({
        fs: { command: "fs" },
      });
    });

    it("should keep writing mcpServers into a file that already uses it, never adding mcp_servers", async () => {
      await writeFileContent(
        settingsPath(),
        JSON.stringify({ schema_version: 1, mcpServers: { old: { command: "old" } } }),
      );

      const mcp = await MusecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({ fs: { command: "fs" } }),
        global: true,
      });

      const json = mcp.getJson();
      expect(json.mcpServers).toEqual({ fs: { transport: "stdio", command: "fs", args: [] } });
      expect(Object.hasOwn(json, "mcp_servers")).toBe(false);
    });

    it("should use mcp_servers and warn when a file carries both keys", async () => {
      const both = {
        schema_version: 1,
        mcp_servers: { a: { transport: "stdio", command: "a" } },
        mcpServers: { b: { transport: "stdio", command: "b" } },
      };
      await writeFileContent(settingsPath(), JSON.stringify(both));
      const logger = createMockLogger();

      const mcp = await MusecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({ fs: { command: "fs" } }),
        global: true,
        logger,
      });

      expect(mcp.getJson().mcp_servers).toEqual({
        fs: { transport: "stdio", command: "fs", args: [] },
      });
      expect(mcp.getJson().mcpServers).toEqual(both.mcpServers);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("both `mcp_servers`"));

      const warnSpy = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});
      const rulesyncMcp = importSettings(both).toRulesyncMcp();
      expect(JSON.parse(rulesyncMcp.getFileContent()).mcpServers).toEqual({
        a: { command: "a" },
      });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("both `mcp_servers`"));
    });
  });

  describe("generation writes a merged file", () => {
    it("should not clobber other keys when written to disk", async () => {
      await writeFileContent(
        settingsPath(),
        JSON.stringify({ schema_version: 1, someOtherKey: 42 }, null, 2),
      );

      const mcp = await MusecodeMcp.fromRulesyncMcp({
        outputRoot: testDir,
        rulesyncMcp: buildRulesyncMcp({ fs: { command: "fs" } }),
        global: true,
      });

      await writeFileContent(settingsPath(), mcp.getFileContent());
      const written = JSON.parse(await readFileContent(settingsPath()));
      expect(written.schema_version).toBe(1);
      expect(written.someOtherKey).toBe(42);
      expect(written.mcp_servers).toEqual({ fs: { transport: "stdio", command: "fs", args: [] } });
    });

    it("should be an instance of ToolMcp", () => {
      const mcp = new MusecodeMcp({
        outputRoot: testDir,
        relativeDirPath: join(".config", "muse"),
        relativeFilePath: "settings.json",
        fileContent: "{}",
        global: true,
      });
      expect(mcp).toBeInstanceOf(ToolMcp);
    });
  });

  describe("advisory lock transaction", () => {
    const lockPath = () => join(testDir, ".config", "muse", ".settings.json.lock");
    const skipOnWindows = it.skipIf(process.platform === "win32");
    const prepareWrite = async (opts?: {
      settings?: Record<string, unknown>;
      outputRoot?: string;
      dryRun?: boolean;
      logger?: ReturnType<typeof createMockLogger>;
    }) => {
      if (opts?.settings !== undefined) {
        await writeFileContent(settingsPath(), JSON.stringify(opts.settings));
      }
      const processor = new McpProcessor({
        outputRoot: opts?.outputRoot ?? testDir,
        toolTarget: "musecode",
        global: true,
        dryRun: opts?.dryRun ?? false,
        logger: opts?.logger ?? createMockLogger(),
      });
      const toolFiles = await processor.convertRulesyncFilesToToolFiles([
        buildRulesyncMcp({ example: { command: "echo" } }),
      ]);
      return { processor, toolFiles };
    };

    it("should return sibling .settings.json.lock only in global mode", async () => {
      const mk = (global: boolean) =>
        new MusecodeMcp({
          outputRoot: testDir,
          relativeDirPath: join(".config", "muse"),
          relativeFilePath: "settings.json",
          fileContent: "{}",
          global,
        });
      expect(await mk(true).getAdvisoryLockPath()).toBe(lockPath());
      expect(await mk(false).getAdvisoryLockPath()).toBeUndefined();
    });

    skipOnWindows(
      "should lock beside the resolved write destination for existing and dangling symlinked settings.json",
      async () => {
        const dotfiles = join(testDir, "dotfiles");
        await mkdir(dotfiles, { recursive: true });
        await mkdir(join(testDir, ".config", "muse"), { recursive: true });
        const realTarget = join(dotfiles, "muse-custom.json");
        await writeFileContent(
          realTarget,
          JSON.stringify({ schema_version: 1, contributor_mode_enabled: false }),
        );
        await symlink(realTarget, settingsPath());

        const resolvedLock = join(await realpath(dotfiles), ".muse-custom.json.lock");
        const { processor, toolFiles } = await prepareWrite();
        expect(await toolFiles[0]?.getAdvisoryLockPath?.()).toBe(resolvedLock);

        let writeFinished = false;
        let writePromise: Promise<unknown> | undefined;
        try {
          await withAdvisoryLock({
            lockPath: resolvedLock,
            action: async () => {
              writePromise = processor.writeAiFiles(toolFiles).then((res) => {
                writeFinished = true;
                return res;
              });
              writePromise.catch(() => {});
              await new Promise((r) => setTimeout(r, 200));
              expect(writeFinished).toBe(false);
              await writeFileContentAtomic(
                realTarget,
                JSON.stringify({ schema_version: 1, contributor_mode_enabled: true }),
              );
            },
          });
          await writePromise;
          expect(writeFinished).toBe(true);
          expect((await lstat(settingsPath())).isSymbolicLink()).toBe(true);
          expect(await fileExists(lockPath())).toBe(false);
          expect(JSON.parse(await readFileContent(realTarget))).toEqual({
            schema_version: 1,
            contributor_mode_enabled: true,
            mcp_servers: { example: { transport: "stdio", command: "echo", args: [] } },
          });
        } finally {
          await writePromise?.catch(() => {});
        }
      },
    );

    skipOnWindows(
      "should lock beside the resolved target and create it atomically for a dangling settings.json symlink",
      async () => {
        const dotfiles = join(testDir, "dotfiles");
        await mkdir(join(testDir, ".config", "muse"), { recursive: true });
        const danglingTarget = join(dotfiles, "muse-dangling.json");
        await symlink(danglingTarget, settingsPath());

        const { processor, toolFiles } = await prepareWrite();
        expect((await processor.writeAiFiles(toolFiles)).count).toBe(1);
        expect((await lstat(settingsPath())).isSymbolicLink()).toBe(true);
        expect(await fileExists(join(dotfiles, ".muse-dangling.json.lock"))).toBe(true);
        expect(await fileExists(lockPath())).toBe(false);
        expect(JSON.parse(await readFileContent(danglingTarget))).toEqual({
          schema_version: 1,
          mcp_servers: { example: { transport: "stdio", command: "echo", args: [] } },
        });
      },
    );

    skipOnWindows(
      "should wait for a cooperating .settings.json.lock holder and preserve its committed update",
      async () => {
        const { processor, toolFiles } = await prepareWrite({
          settings: { schema_version: 1, contributor_mode_enabled: false },
        });
        let writeFinished = false;
        let writePromise: Promise<unknown> | undefined;
        try {
          await withAdvisoryLock({
            lockPath: lockPath(),
            action: async () => {
              writePromise = processor.writeAiFiles(toolFiles).then((res) => {
                writeFinished = true;
                return res;
              });
              writePromise.catch(() => {});
              await new Promise((r) => setTimeout(r, 200));
              expect(writeFinished).toBe(false);
              expect(JSON.parse(await readFileContent(settingsPath()))).toEqual({
                schema_version: 1,
                contributor_mode_enabled: false,
              });
              await writeFileContentAtomic(
                settingsPath(),
                JSON.stringify({ schema_version: 1, contributor_mode_enabled: true }),
              );
            },
          });
          await writePromise;
          expect(writeFinished).toBe(true);
          expect(JSON.parse(await readFileContent(settingsPath()))).toEqual({
            schema_version: 1,
            contributor_mode_enabled: true,
            mcp_servers: { example: { transport: "stdio", command: "echo", args: [] } },
          });
        } finally {
          await writePromise?.catch(() => {});
        }
      },
    );

    skipOnWindows(
      "should re-read and preserve concurrent updates made between fromRulesyncMcp and writeAiFiles",
      async () => {
        const { processor, toolFiles } = await prepareWrite({
          settings: { schema_version: 1, contributor_mode_enabled: false },
        });
        await writeFileContentAtomic(
          settingsPath(),
          JSON.stringify({
            schema_version: 2,
            contributor_mode_enabled: true,
            mcpServers: { old: { transport: "stdio", command: "old", args: [] } },
          }),
        );
        await processor.writeAiFiles(toolFiles);
        expect(JSON.parse(await readFileContent(settingsPath()))).toEqual({
          schema_version: 2,
          contributor_mode_enabled: true,
          mcpServers: { example: { transport: "stdio", command: "echo", args: [] } },
        });
      },
    );

    describe("when no advisory lock can be held", () => {
      // An empty PATH leaves no flock / perl / python3 helper to run; Windows
      // has no flock(2) at all. Either way the lock is unavailable unless the
      // unlocked opt-out is set, which these tests control explicitly.
      const makeLockUnavailable = async () => {
        const emptyBin = join(testDir, "empty-bin");
        await mkdir(emptyBin, { recursive: true });
        vi.stubEnv("PATH", emptyBin);
        vi.stubEnv(ALLOW_UNLOCKED_WRITES_ENV, "");
      };

      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it("should not need the lock when settings.json is already up to date", async () => {
        vi.stubEnv(ALLOW_UNLOCKED_WRITES_ENV, "1");
        const first = await prepareWrite({ settings: { schema_version: 1 } });
        expect((await first.processor.writeAiFiles(first.toolFiles)).count).toBe(1);
        const written = await readFileContent(settingsPath());

        await makeLockUnavailable();
        const logger = createMockLogger();
        const { processor, toolFiles } = await prepareWrite({ logger });
        const result = await processor.writeAiFiles(toolFiles);
        expect(result.count).toBe(0);
        expect(result.refusedPaths).toBeUndefined();
        expect(logger.warn).not.toHaveBeenCalled();
        expect(await readFileContent(settingsPath())).toBe(written);
      });

      it("should leave settings.json as it is and report it when a write is needed", async () => {
        await makeLockUnavailable();
        const logger = createMockLogger();
        const { processor, toolFiles } = await prepareWrite({
          settings: { schema_version: 1 },
          logger,
        });
        const result = await processor.writeAiFiles(toolFiles);
        expect(result.count).toBe(0);
        expect(result.refusedPaths).toEqual([join(".config", "muse", "settings.json")]);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringMatching(/Did not write .*settings\.json: .*Cannot acquire advisory lock/),
        );
        expect(JSON.parse(await readFileContent(settingsPath()))).toEqual({ schema_version: 1 });
      });

      it.skipIf(process.platform !== "linux")(
        "should refuse only settings.json when the flock helper starts and then fails",
        async () => {
          const bin = join(testDir, "failing-bin");
          await mkdir(bin, { recursive: true });
          await writeFile(join(bin, "flock"), "#!/bin/sh\nexit 66\n", { mode: 0o755 });
          vi.stubEnv("PATH", bin);
          vi.stubEnv(ALLOW_UNLOCKED_WRITES_ENV, "");
          const logger = createMockLogger();
          const { processor, toolFiles } = await prepareWrite({
            settings: { schema_version: 1 },
            logger,
          });

          const result = await processor.writeAiFiles(toolFiles);

          expect(result.count).toBe(0);
          expect(result.refusedPaths).toEqual([join(".config", "muse", "settings.json")]);
          expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("exit code 66"));
          expect(JSON.parse(await readFileContent(settingsPath()))).toEqual({ schema_version: 1 });
        },
      );

      it("should create a settings.json that does not exist yet, without the lock", async () => {
        await makeLockUnavailable();
        const logger = createMockLogger();
        const { processor, toolFiles } = await prepareWrite({ logger });
        const result = await processor.writeAiFiles(toolFiles);
        expect(result.count).toBe(1);
        expect(result.refusedPaths).toBeUndefined();
        expect(logger.warn).not.toHaveBeenCalled();
        expect(logger.info).toHaveBeenCalledWith(
          expect.stringMatching(/^Created .*settings\.json without its advisory lock/),
        );
        expect(JSON.parse(await readFileContent(settingsPath()))).toEqual({
          schema_version: 1,
          mcp_servers: { example: { transport: "stdio", command: "echo", args: [] } },
        });
        if (process.platform !== "win32") {
          expect((await lstat(settingsPath())).mode & 0o777).toBe(0o600);
        }
        // The second write would replace it, so it needs the lock.
        const second = await prepareWrite({ settings: { schema_version: 1 } });
        expect((await second.processor.writeAiFiles(second.toolFiles)).refusedPaths).toHaveLength(
          1,
        );
      });

      it("should not overwrite a settings.json that appears while it is being created", async () => {
        await makeLockUnavailable();
        const logger = createMockLogger();
        const { processor, toolFiles } = await prepareWrite({ logger });
        const file = toolFiles[0]!;
        const compose = file.composeWrittenContent.bind(file);
        const theirs = JSON.stringify({ schema_version: 1, theirs: true });
        let calls = 0;
        vi.spyOn(file, "composeWrittenContent").mockImplementation((params) => {
          // The second pass is the one about to create the file.
          if (++calls === 2) writeFileSync(settingsPath(), theirs);
          return compose(params);
        });
        const result = await processor.writeAiFiles(toolFiles);
        expect(calls).toBe(2);
        expect(result.count).toBe(0);
        expect(result.refusedPaths).toEqual([join(".config", "muse", "settings.json")]);
        expect(await readFileContent(settingsPath())).toBe(theirs);
      });

      skipOnWindows("should not create the target of a dangling settings.json link", async () => {
        await makeLockUnavailable();
        const target = join(testDir, "dotfiles", "muse.json");
        await mkdir(join(testDir, ".config", "muse"), { recursive: true });
        await symlink(target, settingsPath());
        const { processor, toolFiles } = await prepareWrite();
        expect((await processor.writeAiFiles(toolFiles)).refusedPaths).toHaveLength(1);
        expect(await fileExists(target)).toBe(false);
      });
    });

    skipOnWindows.each([{ optOut: "" }, { optOut: "1" }])(
      "should create settings.json readable by its owner only (unlocked opt-out: '$optOut')",
      async ({ optOut }) => {
        if (optOut !== "") {
          const emptyBin = join(testDir, "empty-bin");
          await mkdir(emptyBin, { recursive: true });
          vi.stubEnv("PATH", emptyBin);
          vi.stubEnv(ALLOW_UNLOCKED_WRITES_ENV, optOut);
        }
        try {
          const { processor, toolFiles } = await prepareWrite();
          expect((await processor.writeAiFiles(toolFiles)).count).toBe(1);
          expect((await lstat(settingsPath())).mode & 0o777).toBe(0o600);
        } finally {
          vi.unstubAllEnvs();
        }
      },
    );

    skipOnWindows("should remove the temp files a killed run left behind", async () => {
      const { processor, toolFiles } = await prepareWrite({ settings: { schema_version: 1 } });
      const museDir = join(testDir, ".config", "muse");
      const stale = ".settings.json.rulesync-123-0123456789ab.tmp";
      const others = [
        ".settings.json.rulesync-notes.tmp",
        ".auth.json.rulesync-123-0123456789ab.tmp",
      ];
      for (const name of [stale, ...others]) await writeFileContent(join(museDir, name), "{}");
      expect((await processor.writeAiFiles(toolFiles)).count).toBe(1);
      expect(await fileExists(join(museDir, stale))).toBe(false);
      for (const name of others) expect(await fileExists(join(museDir, name))).toBe(true);
    });

    skipOnWindows("should hold the lock for a write that is needed", async () => {
      const { processor, toolFiles } = await prepareWrite({ settings: { schema_version: 1 } });
      expect(await fileExists(lockPath())).toBe(false);
      expect((await processor.writeAiFiles(toolFiles)).count).toBe(1);
      expect(await fileExists(lockPath())).toBe(true);
      expect(JSON.parse(await readFileContent(settingsPath()))).toEqual({
        schema_version: 1,
        mcp_servers: { example: { transport: "stdio", command: "echo", args: [] } },
      });
    });

    skipOnWindows(
      "should warn about a symlinked .settings.json.lock only when a write happens",
      async () => {
        const first = await prepareWrite({ settings: { schema_version: 1 } });
        expect((await first.processor.writeAiFiles(first.toolFiles)).count).toBe(1);
        const dotfiles = join(testDir, "dotfiles");
        await mkdir(dotfiles, { recursive: true });
        await rm(lockPath());
        await symlink(join(dotfiles, "muse.lock"), lockPath());
        const linkWarning = expect.stringContaining("is a symbolic link to");

        const upToDateLogger = createMockLogger();
        const upToDate = await prepareWrite({ logger: upToDateLogger });
        expect((await upToDate.processor.writeAiFiles(upToDate.toolFiles)).count).toBe(0);
        expect(upToDateLogger.warn).not.toHaveBeenCalledWith(linkWarning);

        const writingLogger = createMockLogger();
        const writing = await prepareWrite({
          settings: { schema_version: 1 },
          logger: writingLogger,
        });
        expect((await writing.processor.writeAiFiles(writing.toolFiles)).count).toBe(1);
        expect(writingLogger.warn).toHaveBeenCalledWith(linkWarning);
      },
    );

    skipOnWindows(
      "should leave .settings.json.lock free when the settings file cannot be parsed",
      async () => {
        const { processor, toolFiles } = await prepareWrite({ settings: { schema_version: 1 } });
        await writeFileContent(settingsPath(), "{ not valid json");
        await expect(processor.writeAiFiles(toolFiles)).rejects.toThrow(
          /Failed to parse shared config/,
        );
        expect(
          await withAdvisoryLock({
            lockPath: lockPath(),
            timeoutMs: 1_000,
            action: async () => true,
          }),
        ).toBe(true);
      },
    );

    skipOnWindows("should not acquire or create .settings.json.lock in dryRun mode", async () => {
      const { processor, toolFiles } = await prepareWrite({
        settings: { schema_version: 1 },
        dryRun: true,
      });
      expect((await processor.writeAiFiles(toolFiles)).count).toBe(1);
      expect(await fileExists(lockPath())).toBe(false);
    });

    skipOnWindows(
      "should refuse to lock or write when .settings.json.lock symlinks outside outputRoot",
      async () => {
        const root = join(testDir, "home");
        const outside = join(testDir, "outside");
        await mkdir(join(root, ".config", "muse"), { recursive: true });
        await mkdir(outside, { recursive: true });
        const escapedLock = join(outside, "escaped.lock");
        await symlink(escapedLock, join(root, ".config", "muse", ".settings.json.lock"));

        const logger = createMockLogger();
        const { processor, toolFiles } = await prepareWrite({ outputRoot: root, logger });
        expect((await processor.writeAiFiles(toolFiles)).count).toBe(0);
        expect(await fileExists(join(root, ".config", "muse", "settings.json"))).toBe(false);
        expect(await fileExists(escapedLock)).toBe(false);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("through a symbolic link"),
        );
      },
    );

    skipOnWindows(
      "should refuse to lock or write when the resolved sibling lock of a symlinked settings.json escapes outputRoot",
      async () => {
        const root = join(testDir, "home");
        const dotfiles = join(root, "dotfiles");
        const outside = join(testDir, "outside");
        await mkdir(join(root, ".config", "muse"), { recursive: true });
        await mkdir(dotfiles, { recursive: true });
        await mkdir(outside, { recursive: true });
        const realTarget = join(dotfiles, "muse-custom.json");
        await writeFileContent(realTarget, JSON.stringify({ schema_version: 1 }));
        await symlink(realTarget, join(root, ".config", "muse", "settings.json"));
        const escapedLock = join(outside, "escaped.lock");
        await symlink(escapedLock, join(dotfiles, ".muse-custom.json.lock"));

        const logger = createMockLogger();
        const { processor, toolFiles } = await prepareWrite({ outputRoot: root, logger });
        expect((await processor.writeAiFiles(toolFiles)).count).toBe(0);
        expect(await fileExists(escapedLock)).toBe(false);
        expect(JSON.parse(await readFileContent(realTarget))).toEqual({ schema_version: 1 });
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("through a symbolic link"),
        );
      },
    );
  });
});
