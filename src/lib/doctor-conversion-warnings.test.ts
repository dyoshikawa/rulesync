import { join, relative } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ConfigResolver } from "../config/config-resolver.js";
import { RULESYNC_CONFIG_SCHEMA_URL } from "../constants/rulesync-paths.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { CLIError } from "../types/json-output.js";
import { fileExists, writeFileContent } from "../utils/file.js";
import { ConsoleLogger } from "../utils/logger.js";
import { checkEnforcementConversionWarnings } from "./doctor-conversion-warnings.js";
import { doctorCommand } from "./doctor.js";

describe("checkEnforcementConversionWarnings", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  const toDisplayPath = (absolutePath: string) => relative(testDir, absolutePath);

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
    // Some permission converters add a warning on Windows only.
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  const writeConfig = async (config: Record<string, unknown>) => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({ $schema: RULESYNC_CONFIG_SCHEMA_URL, ...config }),
    );
  };

  const writePermissions = async (permission: Record<string, unknown>) => {
    await writeFileContent(
      join(testDir, ".rulesync", "permissions.json"),
      JSON.stringify({ permission }),
    );
  };

  const writeHooks = async (hooks: Record<string, unknown>) => {
    await writeFileContent(
      join(testDir, ".rulesync", "hooks.json"),
      JSON.stringify({ version: 1, hooks }),
    );
  };

  const check = async () =>
    checkEnforcementConversionWarnings({
      config: await ConfigResolver.resolve(
        { silent: true },
        { logger: new ConsoleLogger({ silent: true }) },
      ),
      toDisplayPath,
    });

  it("reports a permission rule a target drops", async () => {
    await writeConfig({ targets: ["claudecode", "cursor"], features: ["permissions"] });
    await writePermissions({ bash: { "git push *": "ask" } });

    const diagnostics = await check();

    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        severity: "warning",
        code: "permissions/conversion-warning",
        file: join(".rulesync", "permissions.json"),
        message: expect.stringContaining(
          "Converting permissions for 'cursor': Cursor CLI permissions do not support the \"ask\" action",
        ),
        hint: expect.stringContaining("enforce it outside the tool"),
      }),
    );
    // Claude Code has an ask tier, so it loses nothing.
    expect(diagnostics.some((d) => d.message.includes("for 'claudecode'"))).toBe(false);
    // Doctor never writes the converted files.
    expect(await fileExists(join(testDir, ".cursor", "cli.json"))).toBe(false);
    expect(await fileExists(join(testDir, ".claude", "settings.json"))).toBe(false);
  });

  it("reports a hook a target skips", async () => {
    await writeConfig({ targets: ["claudecode", "amp"], features: ["hooks"] });
    await writeHooks({
      preToolUse: [{ type: "prompt", prompt: "Refuse destructive commands." }],
    });

    expect(await check()).toContainEqual(
      expect.objectContaining({
        severity: "warning",
        code: "hooks/conversion-warning",
        file: join(".rulesync", "hooks.json"),
        message: expect.stringContaining("Converting hooks for 'amp': Skipped prompt-type hook(s)"),
      }),
    );
  });

  it("reports nothing for a config every target converts as written", async () => {
    await writeConfig({ targets: ["claudecode", "cursor"], features: ["permissions", "hooks"] });
    await writePermissions({ bash: { "git status": "allow", "rm -rf *": "deny" } });
    await writeHooks({ sessionStart: [{ type: "command", command: "echo start" }] });

    expect(await check()).toEqual([]);
  });

  it("skips a target whose feature is off and sources that do not exist", async () => {
    await writeConfig({ targets: { claudecode: ["permissions"], cursor: ["rules"] } });
    await writePermissions({ bash: { "git push *": "ask" } });

    expect(await check()).toEqual([]);

    await writeConfig({ targets: ["cursor"], features: ["permissions", "hooks"] });
    await writeFileContent(join(testDir, ".rulesync", "permissions.json"), "{}");
    expect(await check()).toEqual([]);
  });

  it("fails doctor --strict on a conversion warning", async () => {
    await writeConfig({ targets: ["cursor"], features: ["permissions"] });
    await writePermissions({ bash: { "git push *": "ask" } });

    await doctorCommand(createMockLogger(), {});
    await expect(doctorCommand(createMockLogger(), { strict: true })).rejects.toThrow(CLIError);
  });
});
