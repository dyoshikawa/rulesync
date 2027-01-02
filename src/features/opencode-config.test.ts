import { link, rm, symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { MIMOCODE_LAYOUT } from "../constants/mimocode-paths.js";
import { OPENCODEV1_LAYOUT } from "../constants/opencode-paths.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { writeFileContent } from "../utils/file.js";
import {
  asOpencodeEntries,
  getOpencodeAgentEntries,
  getOpencodeCommandEntries,
  getOpencodeConfigDir,
  getOpencodeMcpServerEntry,
  getOpencodeSkillPaths,
  getOpencodeV2GlobalMcpTimeout,
  lowerOpencodeV2Mcp,
  mergeOpencodeConfigValues,
  mergeOpencodeEntryLayers,
  raiseOpencodeServerToV2,
  readOpencodeConfig,
  readOpencodeConfigLayers,
  readOpencodeDotDirConfigLayers,
  resolveOpencodeFileTemplate,
  warnOpencodeDotDirOverrides,
  warnUnreadOpencodeJson,
} from "./opencode-config.js";

const { getHomeDirectoryMock } = vi.hoisted(() => {
  return {
    getHomeDirectoryMock: vi.fn(),
  };
});
vi.mock("../utils/file.js", async () => {
  const actual = await vi.importActual<typeof import("../utils/file.js")>("../utils/file.js");
  return {
    ...actual,
    getHomeDirectory: getHomeDirectoryMock,
  };
});

describe("opencode-config", () => {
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

  describe("readOpencodeConfig", () => {
    it("parses opencode.json", async () => {
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ mcp: { a: 1 } }));
      expect(await readOpencodeConfig({ outputRoot: testDir })).toEqual({ mcp: { a: 1 } });
    });

    it("prefers opencode.jsonc and tolerates comments", async () => {
      await writeFileContent(join(testDir, "opencode.jsonc"), '{\n  // a comment\n  "x": 1\n}');
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ x: 2 }));
      expect(await readOpencodeConfig({ outputRoot: testDir })).toEqual({ x: 1 });
    });

    it("returns an empty object when no config exists", async () => {
      expect(await readOpencodeConfig({ outputRoot: testDir })).toEqual({});
    });

    it("returns an empty object when the config is not an object", async () => {
      await writeFileContent(join(testDir, "opencode.json"), "[1, 2, 3]");
      expect(await readOpencodeConfig({ outputRoot: testDir })).toEqual({});
    });
  });

  describe("warnUnreadOpencodeJson", () => {
    const warn = async (
      params: Partial<Parameters<typeof warnUnreadOpencodeJson>[0]> = {},
    ): Promise<string[]> => {
      const logger = createMockLogger();
      await warnUnreadOpencodeJson({
        tool: "opencode",
        features: ["mcp", "permissions"],
        outputRoot: testDir,
        global: false,
        logger,
        ...params,
      });
      return vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
    };
    const json = JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      agent: { review: { mode: "subagent" } },
      command: {},
      mcp: { docs: { type: "remote", url: "https://example.com" } },
      permission: { bash: { "rm *": "deny" } },
    });

    it("names the keys of opencode.json that the import leaves out", async () => {
      await writeFileContent(join(testDir, "opencode.json"), json);
      await writeFileContent(join(testDir, "opencode.jsonc"), '{ "permission": {} }');

      expect(await warn()).toEqual([
        '"opencode.json" is not imported, because Rulesync reads the "opencode.jsonc" beside it, ' +
          'while the tool loads both. These keys are left out: "mcp", "permission". Merge them ' +
          'into "opencode.jsonc" if Rulesync should read them.',
      ]);
      expect(await warn({ features: ["rules", "skills", "commands"] })).toEqual([]);
      expect(await warn({ tool: "opencodev1", features: ["subagents"] })).toHaveLength(1);
      expect(await warn({ tool: "kilo" })).toEqual([]);
    });

    it("looks in the global directory and in MiMo Code's own", async () => {
      for (const file of [".config/opencode/opencode", ".mimocode/mimocode"]) {
        await writeFileContent(join(testDir, `${file}.json`), json);
        await writeFileContent(join(testDir, `${file}.jsonc`), '{ "model": "a/b" }');
      }

      expect((await warn({ global: true }))[0]).toContain('".config/opencode/opencode.json"');
      expect((await warn({ tool: "mimocode" }))[0]).toContain('".mimocode/mimocode.json"');
    });

    it.each([
      ["only opencode.json", json, null],
      ["an opencode.jsonc with nothing but a comment", json, "// mine\n"],
      ["an opencode.json without settings that are imported", '{ "theme": "x" }', '{ "mcp": {} }'],
      ["a blank opencode.json", "", '{ "mcp": {} }'],
    ])("says nothing for %s", async (_name, jsonContent, jsoncContent) => {
      await writeFileContent(join(testDir, "opencode.json"), jsonContent);
      if (jsoncContent !== null) {
        await writeFileContent(join(testDir, "opencode.jsonc"), jsoncContent);
      }

      expect(await warn()).toEqual([]);
    });

    it.each([
      { operation: "import", kind: "symbolic" },
      { operation: "convert", kind: "symbolic" },
      { operation: "import", kind: "hard" },
    ] as const)(
      "does not warn when a $kind link gives one file both config names on $operation",
      async ({ operation, kind }) => {
        await writeFileContent(join(testDir, "opencode.jsonc"), json);
        if (kind === "hard") {
          await link(join(testDir, "opencode.jsonc"), join(testDir, "opencode.json"));
        } else {
          await symlink("opencode.jsonc", join(testDir, "opencode.json"));
        }

        expect(await warn({ operation })).toEqual([]);
      },
    );

    it("still warns for separate files with identical settings", async () => {
      await writeFileContent(join(testDir, "opencode.json"), json);
      await writeFileContent(join(testDir, "opencode.jsonc"), json);

      expect(await warn()).toEqual([
        expect.stringContaining('These keys are left out: "mcp", "permission".'),
      ]);
    });

    it("says so when opencode.json cannot be parsed or read", async () => {
      await writeFileContent(join(testDir, "opencode.jsonc"), '{ "mcp": {} }');
      await writeFileContent(join(testDir, "opencode.json"), '{ "a": ], "permission": {} }');
      const unchecked =
        '"opencode.json" is not imported, because Rulesync reads the "opencode.jsonc"';

      expect(await warn()).toEqual([expect.stringContaining(unchecked)]);
      expect((await warn())[0]).toContain("could not be checked for settings that are left out");
      expect(await warn({ features: ["rules"] })).toEqual([]);

      await rm(join(testDir, "opencode.json"));
      await writeFileContent(join(testDir, "opencode.json", "file"), "");
      expect(await warn()).toEqual([expect.stringContaining(unchecked)]);
    });

    it("leaves an opencode.jsonc that cannot be read to the import itself", async () => {
      await writeFileContent(join(testDir, "opencode.json"), json);
      await writeFileContent(join(testDir, "opencode.jsonc", "file"), "");

      expect(await warn()).toEqual([]);
    });

    it("reads neither file for features that do not import them", async () => {
      // Reading a directory in place of the file would be logged.
      await writeFileContent(join(testDir, "opencode.jsonc", "file"), "");
      const logger = createMockLogger();

      await warn({ features: ["rules", "hooks"], logger });
      expect(logger.debug).not.toHaveBeenCalled();
      await warn({ features: ["rules", "mcp"], logger });
      expect(logger.debug).toHaveBeenCalledOnce();
    });

    it("names only the keys that the import of the tool reads", async () => {
      const everyKey = JSON.stringify({
        model: "a/b",
        provider: { a: { models: { m: { name: "M" } } } },
        providers: { a: { models: { m: { name: "M" } } } },
        command: { a: { template: "t" } },
        commands: { a: { template: "t" } },
        agent: { a: { description: "d" } },
        agents: { a: { description: "d" } },
        skills: ["./team"],
        permission: { bash: "ask" },
        permissions: [{ action: "ask" }],
      });
      for (const file of ["opencode", ".config/opencode/opencode", ".mimocode/mimocode"]) {
        await writeFileContent(join(testDir, `${file}.json`), everyKey);
        await writeFileContent(join(testDir, `${file}.jsonc`), '{ "mcp": {} }');
      }
      const features = ["models", "commands", "subagents", "skills", "permissions"] as const;
      const named = async (tool: "opencode" | "opencodev1" | "mimocode"): Promise<string> =>
        (await warn({ tool, features }))[0]?.match(/left out: (.*?)\. Merge/)?.[1] ?? "";

      const shared = '"model", "provider", "providers", "command", "commands", "agent", "agents"';
      expect(await named("opencode")).toBe(`${shared}, "skills", "permission", "permissions"`);
      expect(await named("opencodev1")).toBe(`${shared}, "skills", "permission"`);
      expect(await named("mimocode")).toBe('"command", "agent", "permission"');
    });

    it("names the skill paths of MiMo Code in a project only", async () => {
      const { configDir, globalDir } = MIMOCODE_LAYOUT;
      for (const dir of [configDir, globalDir]) {
        await writeFileContent(
          join(testDir, dir, "mimocode.json"),
          '{"skills":{"paths":["team"]}}',
        );
        await writeFileContent(join(testDir, dir, "mimocode.jsonc"), '{ "mcp": {} }');
      }

      expect(await warn({ tool: "mimocode", features: ["skills"] })).toHaveLength(1);
      expect(await warn({ tool: "mimocode", features: ["skills"], global: true })).toEqual([]);
    });

    it("reads neither file for MiMo Code features or scopes that never read the config", async () => {
      const { configDir, globalDir } = MIMOCODE_LAYOUT;
      for (const dir of [configDir, globalDir]) {
        await writeFileContent(join(testDir, dir, "mimocode.json"), "{ malformed");
        await writeFileContent(join(testDir, dir, "mimocode.jsonc"), '{ "mcp": {} }');
      }

      expect(await warn({ tool: "mimocode", features: ["models"] })).toEqual([]);
      expect(await warn({ tool: "mimocode", features: ["skills"], global: true })).toEqual([]);
      expect(await warn({ tool: "mimocode", features: ["skills"] })).toEqual([
        expect.stringContaining("could not be checked"),
      ]);
    });

    it("names maps whose entries are only names, which the import reads", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          mcp: { s: {} },
          provider: { openrouter: { models: { "z-ai/glm-5": {} } } },
          command: { c: {} },
          agent: { reviewer: {} },
        }),
      );
      await writeFileContent(join(testDir, "opencode.jsonc"), '{ "model": "a/b" }');

      expect(await warn({ features: ["mcp", "models", "commands", "subagents"] })).toEqual([
        expect.stringContaining('left out: "mcp", "provider", "command", "agent".'),
      ]);
    });

    it("treats null, maps without entries and permissions without an action as empty", async () => {
      await writeFileContent(
        join(testDir, "opencode.json"),
        JSON.stringify({
          mcp: { servers: {} },
          permission: null,
          permissions: [null, {}],
          command: {},
          provider: { openai: null },
        }),
      );
      await writeFileContent(join(testDir, "opencode.jsonc"), '{ "model": "a/b" }');

      expect(
        await warn({
          features: ["mcp", "models", "commands", "permissions"],
        }),
      ).toEqual([]);
    });

    it("uses convert wording when called for convert", async () => {
      await writeFileContent(join(testDir, "opencode.json"), json);
      await writeFileContent(join(testDir, "opencode.jsonc"), '{ "model": "a/b" }');

      expect(await warn({ features: ["permissions"], operation: "convert" })).toEqual([
        '"opencode.json" is not converted, because Rulesync reads the "opencode.jsonc" beside it, ' +
          'while the tool loads both. These keys are left out: "permission". Merge them ' +
          'into "opencode.jsonc" if Rulesync should read them.',
      ]);
    });
  });

  describe("readOpencodeDotDirConfigLayers", () => {
    it("reads .opencode/opencode.json, then .opencode/opencode.jsonc", async () => {
      await writeFileContent(join(testDir, ".opencode", "opencode.jsonc"), '{ "x": 2 // c\n}');
      await writeFileContent(join(testDir, ".opencode", "opencode.json"), JSON.stringify({ x: 1 }));
      expect(await readOpencodeDotDirConfigLayers({ outputRoot: testDir })).toEqual([
        {
          relativeFilePath: join(".opencode", "opencode.json"),
          configDir: join(testDir, ".opencode"),
          config: { x: 1 },
        },
        {
          relativeFilePath: join(".opencode", "opencode.jsonc"),
          configDir: join(testDir, ".opencode"),
          config: { x: 2 },
        },
      ]);
    });

    it("returns no layers in global mode or for a layout without the location", async () => {
      await writeFileContent(join(testDir, ".opencode", "opencode.json"), JSON.stringify({ x: 1 }));
      expect(await readOpencodeDotDirConfigLayers({ outputRoot: testDir, global: true })).toEqual(
        [],
      );
      expect(
        await readOpencodeDotDirConfigLayers({ outputRoot: testDir, layout: MIMOCODE_LAYOUT }),
      ).toEqual([]);
    });
  });

  describe("malformed files", () => {
    const malformed = '{ "command": { "a": { "template": "t" } }, "x';

    it.each([
      join(".opencode", "opencode.json"),
      join(".opencode", "opencode.jsonc"),
      "opencode.json",
    ])("refuses a malformed %s and names it", async (path) => {
      await writeFileContent(join(testDir, path), malformed);
      await expect(readOpencodeConfigLayers({ outputRoot: testDir })).rejects.toThrow(
        join(testDir, path),
      );
    });

    it("reads what it can of an overlay when asked to tolerate errors", async () => {
      await writeFileContent(join(testDir, ".opencode", "opencode.json"), malformed);
      const layers = await readOpencodeDotDirConfigLayers({
        outputRoot: testDir,
        jsoncParseErrors: "tolerate",
      });
      expect(layers[0]?.config).toMatchObject({ command: { a: { template: "t" } } });
    });
  });

  describe("readOpencodeConfigLayers", () => {
    it("returns the root config first, then the .opencode files", async () => {
      await writeFileContent(join(testDir, "opencode.json"), JSON.stringify({ x: 0 }));
      await writeFileContent(join(testDir, ".opencode", "opencode.json"), JSON.stringify({ x: 1 }));
      const layers = await readOpencodeConfigLayers({ outputRoot: testDir });
      expect(layers.map(({ config, configDir }) => ({ config, configDir }))).toEqual([
        { config: { x: 0 }, configDir: testDir },
        { config: { x: 1 }, configDir: join(testDir, ".opencode") },
      ]);
    });
  });

  describe("mergeOpencodeConfigValues", () => {
    it("merges objects deeply and lets other values replace", () => {
      expect(
        mergeOpencodeConfigValues(
          { mcp: { a: { type: "local", command: ["a"] } }, list: [1], keep: true },
          { mcp: { a: { enabled: false }, b: { type: "remote" } }, list: [2] },
        ),
      ).toEqual({
        mcp: { a: { type: "local", command: ["a"], enabled: false }, b: { type: "remote" } },
        list: [2],
        keep: true,
      });
      expect(
        mergeOpencodeConfigValues({ permission: { bash: "ask" } }, { permission: "allow" }),
      ).toEqual({ permission: "allow" });
    });

    it("keeps a __proto__ key as an own entry", () => {
      const merged = mergeOpencodeConfigValues({}, JSON.parse('{"__proto__": {"polluted": 1}}'));
      expect(Object.hasOwn(merged as object, "__proto__")).toBe(true);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });
  });

  describe("mergeOpencodeEntryLayers", () => {
    it("merges entries across layers, later layers winning", () => {
      expect(
        mergeOpencodeEntryLayers([
          { a: { template: "root", agent: "build" } },
          null,
          { a: { template: "dot" }, b: { template: "b" } },
        ]),
      ).toEqual({ a: { template: "dot", agent: "build" }, b: { template: "b" } });
    });

    it("returns null when no layer has entries", () => {
      expect(mergeOpencodeEntryLayers([null, null])).toBeNull();
    });
  });

  describe("warnOpencodeDotDirOverrides", () => {
    const overlay = (config: Record<string, unknown>) => ({
      relativeFilePath: join(".opencode", "opencode.json"),
      configDir: join(testDir, ".opencode"),
      config,
    });

    it("warns about generated entries the .opencode file also sets", () => {
      const logger = { warn: vi.fn() };
      warnOpencodeDotDirOverrides({
        generated: { mcp: { a: {}, b: {} }, permission: "allow", tools: undefined },
        overlays: [overlay({ mcp: { b: {}, c: {} }, permission: { bash: "ask" }, tools: {} })],
        rootFileName: "opencode.json",
        logger: logger as never,
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0]?.[0]).toBe(
        'OpenCode merges ".opencode/opencode.json" over the generated "opencode.json", so its values for these generated entries take precedence: "mcp" > "b", "permission".',
      );
    });

    it("does not warn when nothing overlaps", () => {
      const logger = { warn: vi.fn() };
      warnOpencodeDotDirOverrides({
        generated: { mcp: { a: {} } },
        overlays: [overlay({ mcp: { c: {} }, instructions: ["x.md"] })],
        rootFileName: "opencode.json",
        logger: logger as never,
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe("asOpencodeEntries", () => {
    it("returns the record for plain objects", () => {
      expect(asOpencodeEntries({ a: { template: "x" } })).toEqual({ a: { template: "x" } });
    });

    it("returns null for non-objects, arrays, and null", () => {
      expect(asOpencodeEntries(null)).toBeNull();
      expect(asOpencodeEntries([1, 2])).toBeNull();
      expect(asOpencodeEntries("str")).toBeNull();
      expect(asOpencodeEntries(undefined)).toBeNull();
    });
  });

  describe("getOpencodeAgentEntries", () => {
    it("lowers V2 agents entries into the V1 agent shape for OpenCode V1", () => {
      expect(
        getOpencodeAgentEntries({
          config: {
            agents: {
              reviewer: {
                description: "Reviews code",
                mode: "subagent",
                system: "You review.",
                disabled: true,
                hidden: true,
                color: "#ff0000",
                steps: 5,
                model: "anthropic/claude-sonnet#high",
                request: { headers: { "x-a": "1" }, body: { reasoning: true } },
                permissions: [{ action: "edit", resource: "*", effect: "deny" }],
              },
              planner: { model: { providerID: "openai", model: "gpt-5", variant: "low" } },
            },
          },
          layout: OPENCODEV1_LAYOUT,
        }),
      ).toEqual({
        reviewer: {
          description: "Reviews code",
          mode: "subagent",
          prompt: "You review.",
          disable: true,
          hidden: true,
          color: "#ff0000",
          steps: 5,
          model: "anthropic/claude-sonnet",
          variant: "high",
          options: { reasoning: true },
        },
        planner: { model: "openai/gpt-5", variant: "low" },
      });
    });

    it("keeps the V2 permissions of agents entries for OpenCode V2", () => {
      expect(
        getOpencodeAgentEntries({
          config: {
            agents: {
              reviewer: {
                description: "Reviews code",
                mode: "subagent",
                system: "You review.",
                disabled: true,
                hidden: true,
                color: "#ff0000",
                steps: 5,
                model: "anthropic/claude-sonnet#high",
                request: { headers: { "x-a": "1" }, body: { reasoning: true } },
                permissions: [{ action: "edit", resource: "*", effect: "deny" }],
              },
              planner: { model: { providerID: "openai", model: "gpt-5", variant: "low" } },
            },
          },
        }),
      ).toEqual({
        reviewer: {
          description: "Reviews code",
          mode: "subagent",
          prompt: "You review.",
          disable: true,
          hidden: true,
          color: "#ff0000",
          steps: 5,
          model: "anthropic/claude-sonnet",
          variant: "high",
          options: { reasoning: true },
          permissions: [{ action: "edit", resource: "*", effect: "deny" }],
        },
        planner: { model: "openai/gpt-5", variant: "low" },
      });
    });

    it("keeps the V1 agent entry when both spellings define the same name", () => {
      expect(
        getOpencodeAgentEntries({
          config: {
            agent: { reviewer: { prompt: "V1" } },
            agents: { reviewer: { system: "V2" }, helper: { system: "Help" } },
          },
        }),
      ).toEqual({ reviewer: { prompt: "V1" }, helper: { prompt: "Help" } });
    });

    it("ignores V2 agents when the V1 agent key is not an object", () => {
      expect(
        getOpencodeAgentEntries({ config: { agent: "oops", agents: { a: { system: "x" } } } }),
      ).toBeNull();
    });

    it("ignores V2 agents for a layout that does not read V2 spellings", () => {
      expect(
        getOpencodeAgentEntries({
          config: { agents: { a: { system: "x" } } },
          layout: MIMOCODE_LAYOUT,
        }),
      ).toBeNull();
    });
  });

  describe("getOpencodeCommandEntries", () => {
    it("merges V2 commands entries, lowering the model and skipping entries without a template", () => {
      expect(
        getOpencodeCommandEntries({
          config: {
            command: { ship: { template: "V1 ship" } },
            commands: {
              ship: { template: "V2 ship" },
              review: { template: "Review", model: "openai/gpt-5#high", subagent: true },
              broken: { description: "no template" },
            },
          },
        }),
      ).toEqual({
        ship: { template: "V1 ship" },
        review: { template: "Review", model: "openai/gpt-5", variant: "high", subagent: true },
      });
    });

    it("lowers an object model selection and ignores V2 commands when command is not an object", () => {
      expect(
        getOpencodeCommandEntries({
          config: {
            commands: { a: { template: "x", model: { providerID: "openai", model: "gpt-5" } } },
          },
        }),
      ).toEqual({ a: { template: "x", model: "openai/gpt-5" } });
      expect(
        getOpencodeCommandEntries({
          config: { commands: { a: { template: "x", model: "o/m#" } } },
        }),
      ).toEqual({ a: { template: "x", model: "o/m" } });
      expect(
        getOpencodeCommandEntries({ config: { command: [], commands: { a: { template: "x" } } } }),
      ).toBeNull();
    });

    it("keeps a V2 entry named __proto__ as an own entry", () => {
      const entries = getOpencodeCommandEntries({
        config: JSON.parse('{"commands":{"__proto__":{"template":"x"}}}'),
      });
      expect(Object.getPrototypeOf(entries)).toBe(Object.prototype);
      expect(Object.keys(entries ?? {})).toEqual(["__proto__"]);
    });

    it("ignores V2 commands for a layout that does not read V2 spellings", () => {
      expect(
        getOpencodeCommandEntries({
          config: { commands: { a: { template: "x" } } },
          layout: MIMOCODE_LAYOUT,
        }),
      ).toBeNull();
    });
  });

  describe("getOpencodeSkillPaths", () => {
    it("reads skills.paths", () => {
      expect(getOpencodeSkillPaths({ config: { skills: { paths: ["a", 1] } } })).toEqual(["a", 1]);
      expect(getOpencodeSkillPaths({ config: {} })).toEqual([]);
    });

    it("reads the non-URL entries of a flat V2 skills array", () => {
      expect(
        getOpencodeSkillPaths({
          config: {
            skills: ["team/skills", "https://example.com/.well-known/skills/", "HTTP://x"],
          },
        }),
      ).toEqual(["team/skills"]);
    });

    it("ignores a flat skills array with a non-string entry or for a layout without V2 spellings", () => {
      expect(getOpencodeSkillPaths({ config: { skills: ["a", 1] } })).toEqual([]);
      expect(getOpencodeSkillPaths({ config: { skills: ["a"] }, layout: MIMOCODE_LAYOUT })).toEqual(
        [],
      );
    });
  });

  describe("getOpencodeConfigDir", () => {
    it("uses the project root in project mode and ~/.config/opencode in global mode", () => {
      expect(getOpencodeConfigDir({ outputRoot: testDir })).toBe(testDir);
      expect(getOpencodeConfigDir({ outputRoot: testDir, global: true })).toBe(
        join(testDir, ".config", "opencode"),
      );
    });
  });

  describe("resolveOpencodeFileTemplate", () => {
    it("resolves a whole-value {file:./path} reference relative to configDir", async () => {
      await writeFileContent(join(testDir, "prompts", "p.txt"), "file body");
      expect(
        await resolveOpencodeFileTemplate({
          value: "{file:./prompts/p.txt}",
          configDir: testDir,
        }),
      ).toBe("file body");
    });

    it("returns the value unchanged when it is not a file reference", async () => {
      expect(await resolveOpencodeFileTemplate({ value: "plain prompt", configDir: testDir })).toBe(
        "plain prompt",
      );
    });

    it("preserves the literal value when the referenced file is unreadable", async () => {
      expect(
        await resolveOpencodeFileTemplate({ value: "{file:./nope.txt}", configDir: testDir }),
      ).toBe("{file:./nope.txt}");
    });

    it("preserves the literal value when the reference leaves containmentRoot", async () => {
      await writeFileContent(join(testDir, "secret.txt"), "SECRET");
      const projectDir = join(testDir, "project");
      await writeFileContent(join(projectDir, "keep.txt"), "");
      expect(
        await resolveOpencodeFileTemplate({
          value: "{file:../secret.txt}",
          configDir: projectDir,
          containmentRoot: projectDir,
        }),
      ).toBe("{file:../secret.txt}");
      expect(
        await resolveOpencodeFileTemplate({ value: "{file:../secret.txt}", configDir: projectDir }),
      ).toBe("SECRET");
    });

    it("resolves an absolute reference as written", async () => {
      const promptPath = join(testDir, "prompts", "abs.txt");
      await writeFileContent(promptPath, "absolute body");
      expect(
        await resolveOpencodeFileTemplate({
          value: `{file:${promptPath}}`,
          configDir: join(testDir, "elsewhere"),
        }),
      ).toBe("absolute body");
    });

    it("resolves a ~/ reference from the home directory", async () => {
      const homeDir = join(testDir, "home");
      await writeFileContent(join(homeDir, "prompts", "home.txt"), "home body");
      getHomeDirectoryMock.mockReturnValue(homeDir);
      expect(
        await resolveOpencodeFileTemplate({
          value: "{file:~/prompts/home.txt}",
          configDir: join(testDir, "elsewhere"),
        }),
      ).toBe("home body");
    });

    it("keeps an absolute or ~/ reference inside containmentRoot and refuses one outside it", async () => {
      const projectDir = join(testDir, "project");
      const homeDir = join(testDir, "home");
      await writeFileContent(join(projectDir, "inside.txt"), "INSIDE");
      await writeFileContent(join(homeDir, "secret.txt"), "SECRET");
      getHomeDirectoryMock.mockReturnValue(homeDir);
      expect(
        await resolveOpencodeFileTemplate({
          value: `{file:${join(projectDir, "inside.txt")}}`,
          configDir: projectDir,
          containmentRoot: projectDir,
        }),
      ).toBe("INSIDE");
      expect(
        await resolveOpencodeFileTemplate({
          value: "{file:~/secret.txt}",
          configDir: projectDir,
          containmentRoot: projectDir,
        }),
      ).toBe("{file:~/secret.txt}");
      expect(
        await resolveOpencodeFileTemplate({
          value: `{file:${join(homeDir, "secret.txt")}}`,
          configDir: projectDir,
          containmentRoot: projectDir,
        }),
      ).toBe(`{file:${join(homeDir, "secret.txt")}}`);
    });

    it("keeps an absolute reference to a link inside containmentRoot that points outside it literal", async () => {
      const projectDir = join(testDir, "project");
      const outsidePath = join(testDir, "outside", "secret.txt");
      const linkPath = join(projectDir, "link.txt");
      await writeFileContent(outsidePath, "SECRET");
      await writeFileContent(join(projectDir, "keep.txt"), "");
      await symlink(outsidePath, linkPath);
      expect(
        await resolveOpencodeFileTemplate({
          value: `{file:${linkPath}}`,
          configDir: projectDir,
          containmentRoot: projectDir,
        }),
      ).toBe(`{file:${linkPath}}`);
    });
  });

  describe("raiseOpencodeServerToV2", () => {
    it("should be inverted by lowerOpencodeV2Mcp", () => {
      const v1 = {
        type: "remote",
        url: "https://example.com/mcp",
        enabled: false,
        timeout: 5000,
        oauth: { clientId: "id", clientSecret: "s", callbackPort: 8080, redirectUri: "r" },
        protocol: "auto",
        codemode: false,
      };

      const raised = raiseOpencodeServerToV2(v1, undefined);

      expect(raised).toEqual({
        type: "remote",
        url: "https://example.com/mcp",
        disabled: true,
        timeout: { catalog: 5000, execution: 5000 },
        oauth: { client_id: "id", client_secret: "s", callback_port: 8080, redirect_uri: "r" },
        protocol: "auto",
        codemode: false,
      });
      expect(lowerOpencodeV2Mcp({ servers: { x: raised } })).toEqual({ x: v1 });
    });

    it("should not write disabled for an enabled server", () => {
      expect(
        raiseOpencodeServerToV2({ type: "local", command: ["a"], enabled: true }, undefined),
      ).toEqual({ type: "local", command: ["a"] });
    });

    it("should pass oauth false and an object timeout through", () => {
      const timeout = { startup: 1000 };

      expect(
        raiseOpencodeServerToV2(
          { type: "remote", url: "https://example.com", oauth: false, timeout },
          undefined,
        ),
      ).toEqual({ type: "remote", url: "https://example.com", oauth: false, timeout });
    });

    it("should keep the existing timeout and oauth objects when they lower to the canonical values", () => {
      const existing = {
        timeout: { startup: 1000, catalog: 9000 },
        oauth: { client_id: "a", auth_server_metadata_url: "https://auth.example.com" },
      };

      expect(
        raiseOpencodeServerToV2(
          { type: "remote", url: "https://example.com", oauth: { clientId: "a" } },
          existing,
        ),
      ).toEqual({ type: "remote", url: "https://example.com", ...existing });
    });

    it("should keep the existing startup timeout when the canonical timeout changes", () => {
      expect(
        raiseOpencodeServerToV2(
          { type: "local", command: ["a"], timeout: 3000 },
          { timeout: { startup: 1000, catalog: 9000 } },
        ),
      ).toEqual({
        type: "local",
        command: ["a"],
        timeout: { startup: 1000, catalog: 3000, execution: 3000 },
      });
    });
  });

  describe("getOpencodeMcpServerEntry", () => {
    it("should prefer the mcp.servers entry over a flat entry of the same name", () => {
      const mcp = {
        a: { type: "local", command: ["flat"] },
        b: { type: "local", command: ["b"] },
        servers: { a: { type: "local", command: ["v2"] } },
      };

      expect(getOpencodeMcpServerEntry(mcp, "a")).toEqual({ type: "local", command: ["v2"] });
      expect(getOpencodeMcpServerEntry(mcp, "b")).toEqual({ type: "local", command: ["b"] });
      expect(getOpencodeMcpServerEntry(mcp, "missing")).toBeUndefined();
      expect(getOpencodeMcpServerEntry(undefined, "a")).toBeUndefined();
    });

    it("should read only own entries, so a server named __proto__ or constructor is safe", () => {
      const mcp = JSON.parse(
        '{"servers": {"__proto__": {"type": "local", "command": ["p"]}}}',
      ) as unknown;

      expect(getOpencodeMcpServerEntry(mcp, "__proto__")).toEqual({
        type: "local",
        command: ["p"],
      });
      expect(getOpencodeMcpServerEntry(mcp, "constructor")).toBeUndefined();
      expect(getOpencodeMcpServerEntry({}, "toString")).toBeUndefined();
    });
  });

  describe("getOpencodeV2GlobalMcpTimeout", () => {
    it("should return a non-empty global timeout object only", () => {
      expect(getOpencodeV2GlobalMcpTimeout({ timeout: { startup: 45000 } })).toEqual({
        startup: 45000,
      });
      expect(getOpencodeV2GlobalMcpTimeout({ timeout: {} })).toBeUndefined();
      expect(
        getOpencodeV2GlobalMcpTimeout({ timeout: { type: "local", command: ["t"] } }),
      ).toBeUndefined();
      expect(getOpencodeV2GlobalMcpTimeout(undefined)).toBeUndefined();
    });
  });
});
