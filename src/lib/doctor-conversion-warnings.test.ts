import { join, relative } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ConfigResolver } from "../config/config-resolver.js";
import { RULESYNC_CONFIG_SCHEMA_URL } from "../constants/rulesync-paths.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { CLIError } from "../types/json-output.js";
import { directoryExists, fileExists, readFileContent, writeFileContent } from "../utils/file.js";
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
    // Converters that read the user's own config (Codex) need a home.
    vi.stubEnv("HOME_DIR", join(testDir, "home"));
  });

  afterEach(async () => {
    await cleanup();
    vi.unstubAllEnvs();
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
        message: expect.stringContaining(
          "Converting hooks for 'amp': Skipped prompt-type hook(s) for amp",
        ),
      }),
    );
  });

  it("ignores tool files already on disk", async () => {
    await writeConfig({
      targets: ["claudecode"],
      features: ["hooks"],
      preserveUnownedHooks: true,
    });
    await writeHooks({ sessionStart: [{ type: "command", command: "echo start" }] });
    // A hand-written hook that generate would preserve with a warning, and a
    // settings file doctor must not read or rewrite.
    const settings = JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: "command", command: "./mine.sh" }] }] },
    });
    await writeFileContent(join(testDir, ".claude", "settings.json"), settings);

    expect(await check()).toEqual([]);
    expect(await readFileContent(join(testDir, ".claude", "settings.json"))).toBe(settings);
  });

  it("does not report a warning a setting on disk already suppresses", async () => {
    await writeConfig({ targets: ["codexcli"], features: ["permissions"] });
    await writePermissions({ webfetch: { "api.example.com": "allow" } });
    expect(await check()).toEqual([
      expect.objectContaining({
        code: "permissions/conversion-warning",
        message: expect.stringContaining("features.network_proxy = true"),
      }),
    ]);

    await writeFileContent(
      join(testDir, ".codex", "config.toml"),
      "[features]\nnetwork_proxy = true\n",
    );

    expect(await check()).toEqual([]);
  });

  it("names the real output file in a warning about it", async () => {
    await writeConfig({ targets: ["cursor"], features: ["permissions"] });
    await writeFileContent(
      join(testDir, ".rulesync", "permissions.json"),
      JSON.stringify({ permission: {}, cursor: { sandbox: { mode: "enabled" } } }),
    );

    const diagnostics = await check();

    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "permissions/conversion-warning",
        message: expect.stringContaining(`not written to ${join(testDir, ".cursor", "cli.json")}`),
      }),
    ]);
    expect(diagnostics[0]?.message).not.toContain("rulesync-doctor-");
  });

  it("does not report source-tree warnings as a target's conversion loss", async () => {
    await writeConfig({
      targets: ["claudecode"],
      features: ["hooks"],
      inputRoots: [".rulesync", ".rulesync.local"],
    });
    await writeHooks({ sessionStart: [{ type: "command", command: "echo start" }] });
    await writeFileContent(
      join(testDir, ".rulesync.local", "hooks.json"),
      JSON.stringify({ version: 1, hooks: {} }),
    );

    expect(await check()).toEqual([]);
  });

  it("does not write the converted hooks", async () => {
    await writeConfig({ targets: ["amp"], features: ["hooks"] });
    await writeHooks({ preToolUse: [{ type: "prompt", prompt: "Refuse." }] });

    expect((await check()).length).toBeGreaterThan(0);
    expect(await directoryExists(join(testDir, ".amp"))).toBe(false);
  });

  it("reports a warning repeated across a target's output roots once", async () => {
    await writeConfig({
      targets: ["cursor"],
      features: ["permissions"],
      outputRoots: [".", "packages/app"],
    });
    await writePermissions({ bash: { "git push *": "ask" } });

    const diagnostics = await check();

    expect(diagnostics.filter((d) => d.message.includes('"ask" action'))).toHaveLength(1);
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
