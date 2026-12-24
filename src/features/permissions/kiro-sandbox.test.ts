import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { PermissionsConfigSchema } from "../../types/permissions.js";
import { fileExists, readFileContent, writeFileContent } from "../../utils/file.js";
import * as v from "../../utils/valibot.js";
import { PermissionsProcessor } from "./permissions-processor.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

const PROJECT_FILE = join(".kiro", "settings", "sandbox.json");

describe("Kiro sandbox.json", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  const originalKiroHome = process.env.KIRO_HOME;
  const originalHomeDir = process.env.HOME_DIR;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    delete process.env.KIRO_HOME;
    process.env.HOME_DIR = testDir;
  });

  afterEach(async () => {
    await cleanup();
    if (originalKiroHome === undefined) delete process.env.KIRO_HOME;
    else process.env.KIRO_HOME = originalKiroHome;
    if (originalHomeDir === undefined) delete process.env.HOME_DIR;
    else process.env.HOME_DIR = originalHomeDir;
  });

  type Target = "kiro" | "kiro-cli" | "kiro-ide";
  type RunOptions = { toolTarget?: Target; global?: boolean; outputRoot?: string };

  const createProcessor = ({ toolTarget = "kiro-cli", global = false, outputRoot }: RunOptions) => {
    const logger = createMockLogger();
    const processor = new PermissionsProcessor({
      outputRoot: outputRoot ?? testDir,
      toolTarget,
      global,
      logger,
    });
    const sandboxWarnings = () =>
      logger.warn.mock.calls
        .map(([message]) => String(message))
        .filter((message) => /sandbox/.test(message));
    return { processor, sandboxWarnings };
  };

  const generate = async (kiro: Record<string, unknown>, options: RunOptions = {}) => {
    const { processor, sandboxWarnings } = createProcessor(options);
    const files = await processor.convertRulesyncFilesToToolFiles([
      new RulesyncPermissions({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
        fileContent: JSON.stringify({ permission: { bash: { "git *": "allow" } }, kiro }),
      }),
    ]);
    await processor.writeAiFiles(files);
    return { files, warnings: sandboxWarnings() };
  };

  const importSandbox = async (options: RunOptions = {}) => {
    const { processor, sandboxWarnings } = createProcessor(options);
    const [file] = await processor.convertToolFilesToRulesyncFiles(await processor.loadToolFiles());
    const json: unknown = JSON.parse(file?.getFileContent() ?? "{}");
    return {
      sandbox: (json as { kiro?: { sandbox?: unknown } }).kiro?.sandbox,
      warnings: sandboxWarnings(),
    };
  };

  const readJson = async (path: string): Promise<unknown> =>
    JSON.parse(await readFileContent(path));

  it.each([
    { toolTarget: "kiro-cli", global: false },
    { toolTarget: "kiro-ide", global: false },
    { toolTarget: "kiro-cli", global: true },
    { toolTarget: "kiro-ide", global: true },
  ] as const)(
    "writes and imports every key for $toolTarget (global: $global)",
    async ({ toolTarget, global }) => {
      const sandbox = {
        enabled: true,
        networkAccess: "DEFAULT_BLOCKED",
        fsMode: "block",
        mcpSandboxing: true,
        futureKey: ["x"],
      };

      const { warnings } = await generate({ sandbox }, { toolTarget, global });

      expect(await readJson(join(testDir, PROJECT_FILE))).toEqual(sandbox);
      expect(warnings).toEqual([]);
      expect((await importSandbox({ toolTarget, global })).sandbox).toEqual(sandbox);
    },
  );

  it("follows KIRO_HOME for the global kiro-cli file only", async () => {
    const kiroHome = join(testDir, "kiro-work");
    process.env.KIRO_HOME = kiroHome;

    await generate({ sandbox: { enabled: true } }, { global: true, outputRoot: kiroHome });
    expect(await readJson(join(kiroHome, "settings", "sandbox.json"))).toEqual({ enabled: true });
    expect((await importSandbox({ global: true, outputRoot: kiroHome })).sandbox).toEqual({
      enabled: true,
    });

    await generate({ sandbox: { enabled: true } }, { global: true, toolTarget: "kiro-ide" });
    expect(await readJson(join(testDir, PROJECT_FILE))).toEqual({ enabled: true });
  });

  it("merges into the existing file and does nothing when it already agrees", async () => {
    await writeFileContent(
      join(testDir, PROJECT_FILE),
      JSON.stringify({ enabled: true, networkAccess: "COMMON_DEPENDENCIES", other: 1 }),
    );

    // `enabled` may come from the file, and an existing wide value is not announced.
    const { warnings } = await generate({ sandbox: { fsMode: "block" } });
    expect(await readJson(join(testDir, PROJECT_FILE))).toEqual({
      enabled: true,
      networkAccess: "COMMON_DEPENDENCIES",
      other: 1,
      fsMode: "block",
    });
    expect(warnings).toEqual([]);

    const again = await generate({ sandbox: { fsMode: "block" } });
    expect(again.files).toHaveLength(1);
  });

  it("writes no file without the override or without `enabled`", async () => {
    await generate({});
    const { warnings } = await generate({ sandbox: { fsMode: "block" } });

    expect(await fileExists(join(testDir, PROJECT_FILE))).toBe(false);
    expect(warnings).toEqual([expect.stringContaining('sets "enabled", which Kiro requires')]);
  });

  it.each([
    { existing: undefined, sandbox: { enabled: false }, named: ["enabled = false"] },
    {
      existing: undefined,
      sandbox: { enabled: true, networkAccess: "DEFAULT_ALLOWED", fsMode: "allow" },
      named: ['networkAccess = "DEFAULT_ALLOWED"'],
    },
    {
      existing: { enabled: true, fsMode: "block", mcpSandboxing: true },
      sandbox: { enabled: false, fsMode: "allow", mcpSandboxing: false },
      named: ["enabled = false", 'fsMode = "allow"', "mcpSandboxing = false"],
    },
    {
      existing: { enabled: true, networkAccess: "DEFAULT_ALLOWED" },
      sandbox: { networkAccess: "COMMON_DEPENDENCIES" },
      named: [],
    },
  ])("names what $sandbox loosens in $existing", async ({ existing, sandbox, named }) => {
    if (existing !== undefined) {
      await writeFileContent(join(testDir, PROJECT_FILE), JSON.stringify(existing));
    }

    const { warnings } = await generate({ sandbox });

    expect(await readJson(join(testDir, PROJECT_FILE))).toEqual({ ...existing, ...sandbox });
    expect(warnings).toHaveLength(named.length === 0 ? 0 : 1);
    for (const value of named) expect(warnings[0]).toContain(value);
  });

  it("refuses to replace a file that is not a JSON object", async () => {
    for (const content of ["{ broken", "[]"]) {
      await writeFileContent(join(testDir, PROJECT_FILE), content);
      await expect(generate({ sandbox: { enabled: true } })).rejects.toThrow(
        "Failed to parse Kiro sandbox config",
      );
      expect(await readFileContent(join(testDir, PROJECT_FILE))).toBe(content);
    }
  });

  it("warns about an invalid value already in the file, also when nothing changes", async () => {
    const existing = { enabled: true, networkAccess: "WIDE" };
    await writeFileContent(join(testDir, PROJECT_FILE), JSON.stringify(existing));

    for (const [sandbox, expected] of [
      [{ enabled: true }, existing],
      [{ fsMode: "block" }, { ...existing, fsMode: "block" }],
    ] as const) {
      const { warnings } = await generate({ sandbox });
      expect(await readJson(join(testDir, PROJECT_FILE))).toEqual(expected);
      expect(warnings).toEqual([expect.stringContaining('"networkAccess": "WIDE"')]);
    }

    const fixed = await generate({ sandbox: { networkAccess: "DEFAULT_BLOCKED" } });
    expect(fixed.warnings).toEqual([]);
  });

  it("refuses a value Kiro does not accept", () => {
    const config = { permission: {}, kiro: { sandbox: { enabled: true, fsMode: "blocked" } } };

    expect(v.safeParse(PermissionsConfigSchema, config).success).toBe(false);
  });

  it("imports the valid keys and warns about the others", async () => {
    await writeFileContent(
      join(testDir, PROJECT_FILE),
      '{"enabled": true, "networkAccess": "default_blocked", "__proto__": {"x": 1}}',
    );
    const { sandbox, warnings } = await importSandbox();
    expect(sandbox).toEqual({ enabled: true });
    expect(warnings).toEqual([expect.stringContaining('"networkAccess"')]);

    await writeFileContent(join(testDir, PROJECT_FILE), "{ broken");
    const broken = await importSandbox();
    expect(broken.sandbox).toBeUndefined();
    expect(broken.warnings).toEqual([expect.stringContaining("were not imported")]);
  });

  it("keeps an authored sandbox that an import found no file for", async () => {
    const existingBlock = { sandbox: { enabled: true }, toolsSettings: { shell: {} } };
    const kept = async (options: RunOptions) => {
      const [file] = await createProcessor(options).processor.loadToolFiles();
      return (
        file as unknown as {
          getOverrideValuesNotRead(params: { existingBlock: unknown }): unknown;
        }
      ).getOverrideValuesNotRead({ existingBlock });
    };

    for (const toolTarget of ["kiro", "kiro-cli"] as const) {
      expect(await kept({ toolTarget })).toEqual({ sandbox: { enabled: true } });
    }
    expect(await kept({ global: true })).toEqual(existingBlock);

    await writeFileContent(join(testDir, PROJECT_FILE), '{"enabled": false}');
    expect(await kept({})).toEqual({});
  });

  it("is left alone by the deprecated kiro target, with a warning", async () => {
    const { warnings } = await generate({ sandbox: { enabled: true } }, { toolTarget: "kiro" });

    expect(await fileExists(join(testDir, PROJECT_FILE))).toBe(false);
    expect(warnings).toEqual([expect.stringContaining("the deprecated 'kiro' target ignores it")]);
  });
});
