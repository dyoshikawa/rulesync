import { join } from "node:path";

import * as smolToml from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Config, type ConfigParams } from "../config/config.js";
import {
  RULESYNC_AIIGNORE_RELATIVE_FILE_PATH,
  RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
} from "../constants/rulesync-paths.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { readFileContent, writeFileContent } from "../utils/file.js";
import { generate } from "./generate.js";

function makeConfig(
  testDir: string,
  targets: ConfigParams["targets"],
  overrides: Partial<ConfigParams> = {},
): Config {
  return new Config({
    outputRoots: [testDir],
    inputRoots: [join(testDir, ".rulesync")],
    targets,
    ...(Array.isArray(targets) ? { features: ["ignore", "permissions"] } : {}),
    verbose: false,
    delete: false,
    global: false,
    simulateCommands: false,
    simulateSubagents: false,
    simulateSkills: false,
    ...overrides,
  });
}

function totalChanges(result: Awaited<ReturnType<typeof generate>>): number {
  return (
    result.ignoreCount +
    result.permissionsCount +
    result.rulesCount +
    result.mcpCount +
    result.commandsCount +
    result.subagentsCount +
    result.skillsCount +
    result.hooksCount +
    result.modelsCount +
    result.checksCount +
    result.workflowsCount
  );
}

describe("ignore + permissions Read denies converge under --check", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup();
  });

  it("keeps unnamed ignore Read denies for claudecode and settles under --check", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {
          read: { ".env": "deny", "src/**": "allow" },
          bash: { "rm *": "deny" },
        },
      }),
    );
    await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), ".env\n*.pem\n");

    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["claudecode"]), logger: genLogger });

    const settings = JSON.parse(
      await readFileContent(join(testDir, ".claude", "settings.json")),
    ) as { permissions: { allow?: string[]; deny?: string[] } };
    expect(settings.permissions.allow).toEqual(["Read(src/**)"]);
    expect(settings.permissions.deny).toEqual(["Bash(rm *)", "Read(*.pem)", "Read(.env)"]);
    expect(genLogger.warn).not.toHaveBeenCalled();

    const checkLogger = createMockLogger();
    const check = await generate({
      config: makeConfig(testDir, ["claudecode"], { check: true }),
      logger: checkLogger,
    });
    expect(totalChanges(check)).toBe(0);
    expect(check.hasDiff).toBe(false);
    expect(checkLogger.warn).not.toHaveBeenCalled();
  });

  it("keeps unnamed ignore read_file denies for reasonix and settles under --check", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {
          read: { ".env": "deny", "src/**": "allow" },
          bash: { "rm *": "deny" },
        },
      }),
    );
    await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), ".env\n*.pem\n");

    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["reasonix"]), logger: genLogger });

    const parsed = smolToml.parse(await readFileContent(join(testDir, "reasonix.toml"))) as {
      permissions: { allow?: string[]; deny?: string[] };
    };
    expect(parsed.permissions.allow).toEqual(["read_file(src/**)"]);
    expect(parsed.permissions.deny).toEqual(["Bash(rm *)", "read_file(*.pem)", "read_file(.env)"]);
    expect(genLogger.warn).not.toHaveBeenCalled();

    const checkLogger = createMockLogger();
    const check = await generate({
      config: makeConfig(testDir, ["reasonix"], { check: true }),
      logger: checkLogger,
    });
    expect(totalChanges(check)).toBe(0);
    expect(check.hasDiff).toBe(false);
    expect(checkLogger.warn).not.toHaveBeenCalled();
  });

  it("lets permissions allow win on overlapping pattern, warns once per duplicate, and settles under --check", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {
          read: { ".env": "allow", "src/**": "allow" },
          bash: { "rm *": "deny" },
        },
      }),
    );
    await writeFileContent(
      join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH),
      ".env\n.env\n*.pem\n",
    );

    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["claudecode", "reasonix"]), logger: genLogger });

    const settings = JSON.parse(
      await readFileContent(join(testDir, ".claude", "settings.json")),
    ) as { permissions: { allow?: string[]; deny?: string[] } };
    expect(settings.permissions.allow).toEqual(["Read(.env)", "Read(src/**)"]);
    expect(settings.permissions.deny).toEqual(["Bash(rm *)", "Read(*.pem)"]);

    const parsed = smolToml.parse(await readFileContent(join(testDir, "reasonix.toml"))) as {
      permissions: { allow?: string[]; deny?: string[] };
    };
    expect(parsed.permissions.allow).toEqual(["read_file(.env)", "read_file(src/**)"]);
    expect(parsed.permissions.deny).toEqual(["Bash(rm *)", "read_file(*.pem)"]);

    expect(genLogger.warn).toHaveBeenCalledWith(
      `Claude Code ignore: skipping "Read(.env)" because permissions rules for this file take precedence.`,
    );
    expect(genLogger.warn).toHaveBeenCalledWith(
      `Reasonix ignore: skipping "read_file(.env)" because permissions rules for this file take precedence.`,
    );

    const checkLogger = createMockLogger();
    const check = await generate({
      config: makeConfig(testDir, ["claudecode", "reasonix"], { check: true }),
      logger: checkLogger,
    });
    expect(totalChanges(check)).toBe(0);
    expect(check.hasDiff).toBe(false);
  });

  it("removes stale Read entries when deleted from .aiignore and settles under --check", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {
          read: { ".env": "deny", "src/**": "allow" },
          bash: { "rm *": "deny" },
        },
      }),
    );
    await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), ".env\n*.pem\n");
    await generate({
      config: makeConfig(testDir, ["claudecode", "reasonix"]),
      logger: createMockLogger(),
    });

    await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), ".env\n");
    await generate({
      config: makeConfig(testDir, ["claudecode", "reasonix"]),
      logger: createMockLogger(),
    });

    const settings = JSON.parse(
      await readFileContent(join(testDir, ".claude", "settings.json")),
    ) as { permissions: { deny?: string[] } };
    expect(settings.permissions.deny).toEqual(["Bash(rm *)", "Read(.env)"]);

    const parsed = smolToml.parse(await readFileContent(join(testDir, "reasonix.toml"))) as {
      permissions: { deny?: string[] };
    };
    expect(parsed.permissions.deny).toEqual(["Bash(rm *)", "read_file(.env)"]);

    const check = await generate({
      config: makeConfig(testDir, ["claudecode", "reasonix"], { check: true }),
      logger: createMockLogger(),
    });
    expect(totalChanges(check)).toBe(0);
    expect(check.hasDiff).toBe(false);
  });

  it("handles claudecode glob aliases rewritten to Read(...) and settles under --check", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {
          glob: { "*.pem": "allow" },
        },
      }),
    );
    await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), ".env\n*.pem\n");

    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["claudecode"]), logger: genLogger });

    const settings = JSON.parse(
      await readFileContent(join(testDir, ".claude", "settings.json")),
    ) as { permissions: { allow?: string[]; deny?: string[] } };
    expect(settings.permissions.allow).toEqual(["Read(*.pem)"]);
    expect(settings.permissions.deny).toEqual(["Read(.env)"]);
    expect(genLogger.warn).toHaveBeenCalledWith(
      `Claude Code ignore: skipping "Read(*.pem)" because permissions rules for this file take precedence.`,
    );

    const check = await generate({
      config: makeConfig(testDir, ["claudecode"], { check: true }),
      logger: createMockLogger(),
    });
    expect(totalChanges(check)).toBe(0);
    expect(check.hasDiff).toBe(false);
  });

  it("handles reasonix rawAllow overrides and settles under --check", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {
          read: { "src/**": "allow" },
        },
        reasonix: {
          rawAllow: ["read_file(.env)"],
        },
      }),
    );
    await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), ".env\n*.pem\n");

    const genLogger = createMockLogger();
    await generate({ config: makeConfig(testDir, ["reasonix"]), logger: genLogger });

    const parsed = smolToml.parse(await readFileContent(join(testDir, "reasonix.toml"))) as {
      permissions: { allow?: string[]; deny?: string[] };
    };
    expect(parsed.permissions.allow).toEqual(["read_file(.env)", "read_file(src/**)"]);
    expect(parsed.permissions.deny).toEqual(["read_file(*.pem)"]);

    const check = await generate({
      config: makeConfig(testDir, ["reasonix"], { check: true }),
      logger: createMockLogger(),
    });
    expect(totalChanges(check)).toBe(0);
    expect(check.hasDiff).toBe(false);
  });

  it("keeps unnamed ignore denies when permissions has a catch-all read allow", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {
          read: { "*": "allow" },
        },
      }),
    );
    await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), ".env\n*.pem\n");

    await generate({
      config: makeConfig(testDir, ["claudecode", "reasonix"]),
      logger: createMockLogger(),
    });

    const settings = JSON.parse(
      await readFileContent(join(testDir, ".claude", "settings.json")),
    ) as { permissions: { allow?: string[]; deny?: string[] } };
    expect(settings.permissions.allow).toEqual(["Read"]);
    expect(settings.permissions.deny).toEqual(["Read(*.pem)", "Read(.env)"]);

    const parsed = smolToml.parse(await readFileContent(join(testDir, "reasonix.toml"))) as {
      permissions: { allow?: string[]; deny?: string[] };
    };
    expect(parsed.permissions.allow).toEqual(["read_file"]);
    expect(parsed.permissions.deny).toEqual(["read_file(*.pem)", "read_file(.env)"]);

    const check = await generate({
      config: makeConfig(testDir, ["claudecode", "reasonix"], { check: true }),
      logger: createMockLogger(),
    });
    expect(totalChanges(check)).toBe(0);
    expect(check.hasDiff).toBe(false);
  });

  it("keeps claudecode fileMode local ignore separate from shared settings.json", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {
          read: { ".env": "allow" },
        },
      }),
    );
    await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), ".env\n*.pem\n");

    const config = makeConfig(testDir, {
      claudecode: { ignore: { fileMode: "local" }, permissions: true },
    });
    await generate({ config, logger: createMockLogger() });

    const shared = JSON.parse(await readFileContent(join(testDir, ".claude", "settings.json"))) as {
      permissions: { allow?: string[]; deny?: string[] };
    };
    const local = JSON.parse(
      await readFileContent(join(testDir, ".claude", "settings.local.json")),
    ) as { permissions: { deny?: string[] } };

    expect(shared.permissions.allow).toEqual(["Read(.env)"]);
    expect(shared.permissions.deny).toBeUndefined();
    expect(local.permissions.deny).toEqual(["Read(*.pem)", "Read(.env)"]);

    const check = await generate({
      config: makeConfig(
        testDir,
        { claudecode: { ignore: { fileMode: "local" }, permissions: true } },
        { check: true },
      ),
      logger: createMockLogger(),
    });
    expect(totalChanges(check)).toBe(0);
    expect(check.hasDiff).toBe(false);
  });

  it("keeps unnamed ignore read_file denies for reasonix in global scope and settles under --check", async () => {
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {
          read: { ".env": "deny", "src/**": "allow" },
          bash: { "rm *": "deny" },
        },
      }),
    );
    await writeFileContent(join(testDir, RULESYNC_AIIGNORE_RELATIVE_FILE_PATH), ".env\n*.pem\n");

    await generate({
      config: makeConfig(testDir, ["reasonix"], { global: true }),
      logger: createMockLogger(),
    });

    const parsed = smolToml.parse(
      await readFileContent(join(testDir, ".reasonix", "config.toml")),
    ) as { permissions: { allow?: string[]; deny?: string[] } };
    expect(parsed.permissions.allow).toEqual(["read_file(src/**)"]);
    expect(parsed.permissions.deny).toEqual(["Bash(rm *)", "read_file(*.pem)", "read_file(.env)"]);

    const check = await generate({
      config: makeConfig(testDir, ["reasonix"], { global: true, check: true }),
      logger: createMockLogger(),
    });
    expect(totalChanges(check)).toBe(0);
    expect(check.hasDiff).toBe(false);
  });
});
