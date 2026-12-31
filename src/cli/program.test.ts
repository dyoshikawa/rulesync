import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createProgram } from "./program.js";

const generateCommandMock = vi.hoisted(() => vi.fn());

vi.mock("./commands/generate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./commands/generate.js")>();
  return { ...actual, generateCommand: generateCommandMock };
});

/** Every module of this repository `entry` loads before a command runs. */
function staticImportsOf(entry: string): Set<string> {
  const loaded = new Set<string>();
  const pending = [entry];
  for (let filePath = pending.pop(); filePath !== undefined; filePath = pending.pop()) {
    if (loaded.has(filePath)) continue;
    loaded.add(filePath);
    const source = readFileSync(filePath, "utf-8");
    for (const [, specifier] of source.matchAll(
      /^(?:import|export) (?!type )(?:[^;"]*? from )?"(\.[^"]+)"/gm,
    )) {
      pending.push(join(dirname(filePath), specifier!.replace(/\.js$/, ".ts")));
    }
  }
  return loaded;
}

describe("createProgram", () => {
  it("should load what a command needs only when the command runs", () => {
    const srcDir = join(import.meta.dirname, "..");
    const loaded = [...staticImportsOf(join(import.meta.dirname, "program.ts"))].map((filePath) =>
      filePath.slice(srcDir.length + 1).replaceAll("\\", "/"),
    );

    expect(loaded).toContain("utils/logger.ts");
    expect(
      loaded.filter((filePath) =>
        /^(?:cli\/commands|config|features|generated|lib)\//.test(filePath),
      ),
    ).toEqual([]);
  });

  it("should keep the code cache of the npm package out of the standalone executables", () => {
    const entriesWithCache = ["index.ts", "npm.ts"].filter((entry) =>
      [
        ...staticImportsOf(join(import.meta.dirname, entry)),
        ...staticImportsOf(join(import.meta.dirname, "program.ts")),
      ].includes(join(import.meta.dirname, "code-cache.ts")),
    );

    expect(entriesWithCache).toEqual(["npm.ts"]);
  });

  beforeEach(() => {
    generateCommandMock.mockReset();
    generateCommandMock.mockResolvedValue(undefined);
  });

  it.each(["generate", "import", "convert", "fetch", "gitignore"])(
    "should mark ignore as deprecated in %s feature help",
    (commandName) => {
      const command = createProgram().commands.find(
        (candidate) => candidate.name() === commandName,
      );

      expect(command?.helpInformation()).toContain("ignore is deprecated, use permissions");
    },
  );

  it("should mark the ignore scaffold as deprecated in add help", () => {
    const command = createProgram().commands.find((candidate) => candidate.name() === "add");

    expect(command?.description()).toContain("ignore is deprecated; use permissions");
  });

  describe("generate", () => {
    it("should forward --config to generateCommand as configPath", async () => {
      await createProgram().parseAsync(
        ["generate", "--config", "configs/alternate.jsonc", "--dry-run"],
        { from: "user" },
      );

      expect(generateCommandMock).toHaveBeenCalledTimes(1);
      const options = generateCommandMock.mock.calls[0]?.[1];
      expect(options).toMatchObject({ configPath: "configs/alternate.jsonc", dryRun: true });
      expect(options).not.toHaveProperty("config");
    });

    it("should forward the -c alias to generateCommand as configPath", async () => {
      await createProgram().parseAsync(["generate", "-c", "rulesync.ci.jsonc"], { from: "user" });

      expect(generateCommandMock.mock.calls[0]?.[1]).toMatchObject({
        configPath: "rulesync.ci.jsonc",
      });
    });

    it("should leave configPath undefined when --config is not given", async () => {
      await createProgram().parseAsync(["generate"], { from: "user" });

      expect(generateCommandMock.mock.calls[0]?.[1]).toMatchObject({ configPath: undefined });
    });
  });
});
