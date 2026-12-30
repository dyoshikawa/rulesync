import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Config, type ConfigParams } from "../config/config.js";
import { KiloMcp } from "../features/mcp/kilo-mcp.js";
import { MimocodeMcp } from "../features/mcp/mimocode-mcp.js";
import { OpencodeMcp } from "../features/mcp/opencode-mcp.js";
import { Opencodev1Mcp } from "../features/mcp/opencodev1-mcp.js";
import { OpencodeModels } from "../features/models/opencode-models.js";
import { Opencodev1Models } from "../features/models/opencodev1-models.js";
import { KiloPermissions } from "../features/permissions/kilo-permissions.js";
import { MimocodePermissions } from "../features/permissions/mimocode-permissions.js";
import { OpencodePermissions } from "../features/permissions/opencode-permissions.js";
import { Opencodev1Permissions } from "../features/permissions/opencodev1-permissions.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import {
  fileExists,
  readFileContent,
  readFileContentOrNull,
  writeFileContent,
} from "../utils/file.js";
import { parseJsonc } from "../utils/jsonc.js";
import { convertFromTool } from "./convert.js";
import { generate } from "./generate.js";
import { importFromTool } from "./import.js";

type Target = "kilo" | "opencode" | "opencodev1" | "mimocode";

const CONFIGS: readonly { target: Target; json: string; globalJson: string }[] = [
  { target: "kilo", json: "kilo.json", globalJson: join(".config", "kilo", "kilo.json") },
  {
    target: "opencode",
    json: "opencode.json",
    globalJson: join(".config", "opencode", "opencode.json"),
  },
  {
    target: "opencodev1",
    json: "opencode.json",
    globalJson: join(".config", "opencode", "opencode.json"),
  },
  {
    target: "mimocode",
    json: join(".mimocode", "mimocode.json"),
    globalJson: join(".config", "mimocode", "mimocode.json"),
  },
];

const READERS = [
  { name: "Kilo MCP", reader: KiloMcp, path: "kilo.json" },
  { name: "Kilo permissions", reader: KiloPermissions, path: "kilo.json" },
  { name: "OpenCode MCP", reader: OpencodeMcp, path: "opencode.json" },
  { name: "OpenCode permissions", reader: OpencodePermissions, path: "opencode.json" },
  { name: "OpenCode models", reader: OpencodeModels, path: "opencode.json" },
  { name: "OpenCode V1 MCP", reader: Opencodev1Mcp, path: "opencode.json" },
  { name: "OpenCode V1 permissions", reader: Opencodev1Permissions, path: "opencode.json" },
  { name: "OpenCode V1 models", reader: Opencodev1Models, path: "opencode.json" },
  { name: "MiMo Code MCP", reader: MimocodeMcp, path: join(".mimocode", "mimocode.json") },
  {
    name: "MiMo Code permissions",
    reader: MimocodePermissions,
    path: join(".mimocode", "mimocode.json"),
  },
] as const;

const MALFORMED =
  '{ "mcp": { "a": { "type": "local", "command": ["a"] } }, "permission": { "bash": "deny" }, "x';

describe("Kilo Code and OpenCode config files", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    await writeFileContent(
      join(testDir, ".rulesync", "mcp.jsonc"),
      JSON.stringify({ mcpServers: { local: { command: "node" } } }),
    );
    await writeFileContent(
      join(testDir, ".rulesync", "permissions.jsonc"),
      JSON.stringify({ permission: { bash: { "rm *": "deny" } } }),
    );
    await writeFileContent(
      join(testDir, ".rulesync", "rules", "overview.md"),
      "---\nroot: true\n---\nOverview\n",
    );
    await writeFileContent(
      join(testDir, ".rulesync", "rules", "extra.md"),
      "---\nroot: false\n---\nExtra\n",
    );
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  const createConfig = (params: Partial<ConfigParams>): Config =>
    new Config({
      outputRoots: [testDir],
      inputRoots: [join(testDir, ".rulesync")],
      targets: ["kilo"],
      features: ["mcp", "permissions", "rules"],
      verbose: false,
      delete: false,
      ...params,
    });

  const cases = CONFIGS.flatMap(({ target, json, globalJson }) => [
    { target, global: false, path: json },
    { target, global: true, path: globalJson },
  ]);

  it.each(
    cases.flatMap((entry) =>
      ['{ "model": "x/y" }', "", "// Mine.\n"].map((c) => ({ ...entry, c })),
    ),
  )(
    "$target (global: $global) writes every feature into the only existing file $path holding $c, and settles",
    async ({ target, global, path, c }) => {
      const filePath = join(testDir, path);
      await writeFileContent(filePath, c);
      const logger = createMockLogger();

      await generate({ config: createConfig({ targets: [target], global }), logger });

      expect(await fileExists(`${filePath}c`)).toBe(false);
      const content = await readFileContent(filePath);
      expect(content).toContain("node");
      expect(content).toContain("rm *");
      expect(content.includes("Mine.")).toBe(c.includes("Mine."));
      if (!(target === "kilo" && global)) {
        expect(parseJsonc(content)).toMatchObject({
          instructions: [expect.stringContaining("extra.md")],
        });
      }
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("not preserved"));

      const check = await generate({
        config: createConfig({ targets: [target], global, check: true }),
        logger: createMockLogger(),
      });
      expect(check.hasDiff).toBe(false);
    },
  );

  it.each(cases)(
    "$target (global: $global) keeps writing the .jsonc file when $path exists too",
    async ({ target, global, path }) => {
      const filePath = join(testDir, path);
      await writeFileContent(filePath, '{ "model": "a/b" }');
      await writeFileContent(`${filePath}c`, '{ "model": "c/d" }');

      await generate({
        config: createConfig({ targets: [target], global }),
        logger: createMockLogger(),
      });

      expect(await readFileContent(filePath)).toBe('{ "model": "a/b" }');
      const content = await readFileContent(`${filePath}c`);
      expect(content).toContain("node");
      expect(content).toContain("rm *");
    },
  );

  it.each(
    CONFIGS.flatMap(({ target, json }) =>
      (["mcp", "permissions", "rules"] as const).map((feature) => ({ target, feature, json })),
    ),
  )(
    "$target $feature refuses to overwrite a malformed $json",
    async ({ target, feature, json }) => {
      await writeFileContent(join(testDir, json), MALFORMED);

      await expect(
        generate({
          config: createConfig({ targets: [target], features: [feature] }),
          logger: createMockLogger(),
        }),
      ).rejects.toThrow(join(testDir, json));

      expect(await readFileContentOrNull(join(testDir, json))).toBe(MALFORMED);
    },
  );

  it.each(READERS)("$name import refuses a malformed $path and names it", async (entry) => {
    const filePath = join(testDir, entry.path);
    await writeFileContent(filePath, MALFORMED);

    await expect(entry.reader.fromFile({ outputRoot: testDir })).rejects.toThrow(filePath);
  });

  it.each(
    READERS.flatMap((entry) =>
      ["", " \n\t", "// Nothing yet.\n", "/* a */ // b"].map((content) => ({ ...entry, content })),
    ),
  )("$name import reads $path holding $content as empty", async ({ reader, path, content }) => {
    await writeFileContent(join(testDir, path), content);

    const file = await reader.fromFile({ outputRoot: testDir });

    const json = parseJsonc(file.getFileContent()) as Record<string, unknown>;
    expect(Object.values(json).flatMap((value) => Object.keys(value ?? {}))).toEqual([]);
  });

  it.each(CONFIGS)(
    "$target rules leave a comment-only $json alone when there is nothing to register",
    async ({ target, json }) => {
      await writeFileContent(
        join(testDir, ".rulesync", "rules", "extra.md"),
        "---\nroot: false\ntargets: [claudecode]\n---\nExtra\n",
      );
      await writeFileContent(join(testDir, json), "// Mine.\n");

      await generate({
        config: createConfig({ targets: [target], features: ["rules"] }),
        logger: createMockLogger(),
      });

      expect(await readFileContent(join(testDir, json))).toBe("// Mine.\n");
    },
  );

  it.each([
    { target: "opencode", dir: ".opencode", path: "opencode.json" },
    { target: "opencode", dir: ".opencode", path: join(".opencode", "opencode.json") },
    { target: "opencodev1", dir: ".opencode", path: "opencode.json" },
    { target: "mimocode", dir: ".mimocode", path: join(".mimocode", "mimocode.json") },
  ] as const)(
    "$target import logs a malformed $path and still imports the Markdown files",
    async ({ target, dir, path }) => {
      await writeFileContent(
        join(testDir, path),
        '{ "command": { "inline": { "template": "t" } }, "agent": { "inline": { "prompt": "p" } }, "x',
      );
      await writeFileContent(join(testDir, dir, "commands", "c.md"), "---\n---\nCommand\n");
      await writeFileContent(
        join(testDir, dir, "agents", "a.md"),
        "---\ndescription: d\nmode: subagent\n---\nAgent\n",
      );
      await writeFileContent(
        join(testDir, dir, "skills", "s", "SKILL.md"),
        "---\nname: s\ndescription: d\n---\nSkill\n",
      );
      const logger = createMockLogger();

      await importFromTool({
        config: createConfig({ targets: [target], features: ["commands", "subagents", "skills"] }),
        tool: target,
        logger,
      });

      for (const file of [
        ["commands", "c.md"],
        ["subagents", "a.md"],
        ["skills", "s", "SKILL.md"],
      ]) {
        expect(await fileExists(join(testDir, ".rulesync", ...file))).toBe(true);
      }
      for (const feature of ["commands", "subagents"]) {
        expect(await fileExists(join(testDir, ".rulesync", feature, "inline.md"))).toBe(false);
      }
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(join(testDir, path)));
    },
  );

  it("imports the servers and rules that kilo.json and kilo.jsonc hold between them", async () => {
    await writeFileContent(
      join(testDir, "kilo.json"),
      '{ "mcp": { "split": { "type": "local", "command": ["split"] } } }',
    );
    await writeFileContent(join(testDir, "kilo.jsonc"), '{ "permission": { "bash": "deny" } }');

    const mcp = await KiloMcp.fromFile({ outputRoot: testDir });
    const permissions = await KiloPermissions.fromFile({ outputRoot: testDir });

    expect(Object.keys(mcp.getJson().mcp ?? {})).toEqual(["split"]);
    expect(permissions.getJson().permission).toEqual({ bash: "deny" });
  });

  describe("Kilo tool-level rules of a configured MCP server", () => {
    const importKilo = async (features: ConfigParams["features"]): Promise<string[]> => {
      await writeFileContent(
        join(testDir, "kilo.jsonc"),
        JSON.stringify({
          mcp: { x: { type: "local", command: ["x"] } },
          permission: { x_danger: "deny", x_ask: "ask", other_tool: "deny" },
        }),
      );
      const logger = createMockLogger();
      await importFromTool({
        config: createConfig({ targets: ["kilo"], features }),
        tool: "kilo",
        logger,
      });
      return vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
    };

    it("warns when the import leaves them out because mcp is not imported", async () => {
      expect(await importKilo(["permissions"])).toEqual([
        expect.stringContaining('only the mcp feature imports those: "x_danger": "deny". Import'),
      ]);
    });

    it("warns in a conversion too, unless the mcp feature carries them", async () => {
      await importKilo(["permissions"]);
      const warningsOf = async (features: ConfigParams["features"]): Promise<string[]> => {
        const logger = createMockLogger();
        const config = createConfig({ targets: ["kilo"], features });
        await convertFromTool({ config, fromTool: "kilo", toTools: ["opencode"], logger });
        return vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
      };

      const leftOut = expect.stringContaining("only the mcp feature imports those");
      expect(await warningsOf(["permissions"])).toContainEqual(leftOut);
      expect(await warningsOf(["mcp", "permissions"])).not.toContainEqual(leftOut);
    });

    it("says nothing when the mcp feature carries them", async () => {
      expect(await importKilo(["mcp", "permissions"])).toEqual([]);
      const mcp = await readFileContent(join(testDir, ".rulesync", "mcp.jsonc"));
      expect(mcp).toContain('"danger"');
    });
  });

  describe("Kilo settings in .kilo/ beside a root config", () => {
    const importKilo = async (params: Partial<ConfigParams> = {}): Promise<string[]> => {
      const logger = createMockLogger();
      await importFromTool({
        config: createConfig({ features: ["mcp", "permissions"], ...params }),
        tool: "kilo",
        logger,
      });
      return vi.mocked(logger.warn).mock.calls.map(([message]) => String(message));
    };
    const settings = JSON.stringify({
      model: "a/b",
      mcp: { docs: { type: "remote", url: "https://example.com" } },
      tools: {},
      permission: "deny",
      sandbox: { enabled: true },
    });

    beforeEach(async () => {
      await writeFileContent(join(testDir, "kilo.jsonc"), '{ "permission": { "lsp": "deny" } }');
    });

    it("names the keys that are left out, once per run, and does not merge them", async () => {
      await writeFileContent(join(testDir, ".kilo", "kilo.json"), settings);

      expect(await importKilo()).toEqual([
        '".kilo/kilo.json" is not imported, because Rulesync reads the Kilo config at the project ' +
          'root, while Kilo merges both. These keys are left out: "mcp", "permission", "sandbox". ' +
          "Merge them into the root config if Rulesync should read them.",
      ]);
      const mcp = await readFileContent(join(testDir, ".rulesync", "mcp.jsonc"));
      expect(mcp).not.toContain("docs");
      expect((await importKilo({ features: ["mcp"] }))[0]).toContain('out: "mcp", "permission". ');
    });

    it("says so when the file cannot be parsed, and still imports the root config", async () => {
      await writeFileContent(join(testDir, ".kilo", "kilo.jsonc"), MALFORMED);

      expect(await importKilo()).toEqual([
        expect.stringContaining("could not be checked for settings that are left out"),
      ]);
      const permissions = await readFileContent(join(testDir, ".rulesync", "permissions.jsonc"));
      expect(permissions).toContain('"lsp"');
    });

    it("says nothing when .kilo/ is the config read or states nothing that is imported", async () => {
      await writeFileContent(join(testDir, ".kilo", "kilo.json"), '{ "model": "a/b", "mcp": {} }');
      expect(await importKilo()).toEqual([]);

      await writeFileContent(join(testDir, ".kilo", "kilo.json"), settings);
      await writeFileContent(join(testDir, "kilo.jsonc"), "// Nothing yet.\n");
      expect(await importKilo()).not.toContainEqual(expect.stringContaining("left out"));
    });

    it.skipIf(process.platform === "win32")(
      "reads nothing through a link that leads out of the project",
      async () => {
        const project = join(testDir, "project");
        await writeFileContent(join(testDir, "outside.json"), settings);
        await writeFileContent(join(project, "kilo.jsonc"), '{ "permission": {} }');
        await writeFileContent(join(project, ".kilo", "keep"), "");
        await symlink(join(testDir, "outside.json"), join(project, ".kilo", "kilo.json"));

        const warnings = await importKilo({ outputRoots: [project] });

        expect(warnings).toContainEqual(expect.stringContaining("through a symbolic link"));
        expect(warnings).not.toContainEqual(expect.stringContaining("left out"));
      },
    );
  });
});
