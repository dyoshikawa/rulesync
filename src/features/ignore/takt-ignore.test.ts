import { join } from "node:path";

import { load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { recordRunFeatures, resetRunWarningState } from "../../utils/warned-once.js";
import { RulesyncPermissions } from "../permissions/rulesync-permissions.js";
import { TaktPermissions } from "../permissions/takt-permissions.js";
import { RulesyncIgnore } from "./rulesync-ignore.js";
import { TaktIgnore } from "./takt-ignore.js";

const makeRulesyncIgnore = (content: string) =>
  new RulesyncIgnore({
    relativeDirPath: ".rulesync",
    relativeFilePath: ".aiignore",
    fileContent: content,
  });

const toRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const readClaudeDeny = (content: string): unknown =>
  toRecord(toRecord(toRecord(toRecord(load(content)).provider_options).claude).permissions).deny;

const writeConfig = (root: string, lines: string[]): Promise<void> =>
  writeFileContent(join(root, ".takt", "config.yaml"), lines.join("\n"));

describe("TaktIgnore", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("targets .takt/config.yaml and is never deleted", () => {
    expect(TaktIgnore.getSettablePaths()).toEqual({
      relativeDirPath: ".takt",
      relativeFilePath: "config.yaml",
    });
    const ignore = TaktIgnore.forDeletion({
      outputRoot: testDir,
      relativeDirPath: ".takt",
      relativeFilePath: "config.yaml",
    });
    expect(ignore.isDeletable()).toBe(false);
    expect(ignore.shouldSkipCreationWhenPayloadEmpty()).toBe(true);
  });

  describe("fromRulesyncIgnore", () => {
    it("writes the patterns as Read() denies for the default claude-sdk provider", async () => {
      const ignore = await TaktIgnore.fromRulesyncIgnore({
        outputRoot: testDir,
        rulesyncIgnore: makeRulesyncIgnore("# secrets\n.env\nsecrets/**\n\n/build/\n"),
      });

      expect(readClaudeDeny(ignore.getFileContent())).toEqual([
        "Read(.env)",
        "Read(secrets/**)",
        "Read(/build/)",
      ]);
    });

    it("adds to the existing list and keeps every other key", async () => {
      await writeConfig(testDir, [
        "provider: claude-headless",
        "language: en",
        "provider_options:",
        "  claude:",
        "    sandbox:",
        "      allow_unsandboxed_commands: true",
        "    permissions:",
        "      import_user_read_deny: true",
        "      deny:",
        "        - Bash(curl *)",
        "        - Read(.env)",
      ]);

      const ignore = await TaktIgnore.fromRulesyncIgnore({
        outputRoot: testDir,
        rulesyncIgnore: makeRulesyncIgnore(".env\nsecrets/**\n"),
      });

      const parsed = toRecord(load(ignore.getFileContent()));
      expect(parsed.provider).toBe("claude-headless");
      expect(parsed.language).toBe("en");
      expect(toRecord(parsed.provider_options).claude).toEqual({
        sandbox: { allow_unsandboxed_commands: true },
        permissions: {
          import_user_read_deny: true,
          deny: ["Bash(curl *)", "Read(.env)", "Read(secrets/**)"],
        },
      });
    });

    it("replaces the Read() entries, so a pattern removed from .aiignore is removed", async () => {
      await writeConfig(testDir, [
        "provider_options:",
        "  claude:",
        "    permissions:",
        "      deny: [Read(old/**), Bash(curl *)]",
      ]);

      const ignore = await TaktIgnore.fromRulesyncIgnore({
        outputRoot: testDir,
        rulesyncIgnore: makeRulesyncIgnore(".env\n"),
      });

      expect(readClaudeDeny(ignore.getFileContent())).toEqual(["Bash(curl *)", "Read(.env)"]);
    });

    it("drops the list when no entry is left instead of writing an empty one", async () => {
      await writeConfig(testDir, [
        "provider_options:",
        "  claude:",
        "    permissions:",
        "      deny: [Read(old/**)]",
      ]);

      const ignore = await TaktIgnore.fromRulesyncIgnore({
        outputRoot: testDir,
        rulesyncIgnore: makeRulesyncIgnore("# nothing\n"),
      });

      // The tables the list leaves empty go too.
      expect(toRecord(load(ignore.getFileContent())).provider_options).toBeUndefined();
    });

    it("leaves config.yaml untouched when .aiignore has no pattern", async () => {
      const ignore = await TaktIgnore.fromRulesyncIgnore({
        outputRoot: testDir,
        rulesyncIgnore: makeRulesyncIgnore("# nothing\n"),
      });

      expect(ignore.getFileContent()).toBe("");
    });

    it.each(["codex", "claude-terminal"])(
      "writes nothing with a warning for the %s provider",
      async (provider) => {
        const original = `provider: ${provider}\n`;
        await writeFileContent(join(testDir, ".takt", "config.yaml"), original);
        const logger = createMockLogger();

        const ignore = await TaktIgnore.fromRulesyncIgnore({
          outputRoot: testDir,
          rulesyncIgnore: makeRulesyncIgnore(".env\n"),
          logger,
        });

        expect(ignore.getFileContent()).toBe(original);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(provider));
      },
    );

    it("writes nothing with a warning in runtime provider mode", async () => {
      await writeFileContent(
        join(testDir, ".takt", "runtime.yaml"),
        [
          "version: 1",
          "provider:",
          "  defaults:",
          "    profile: default",
          "  profiles:",
          "    default:",
          "      provider: claude-sdk",
          "      model: sonnet",
        ].join("\n"),
      );
      const logger = createMockLogger();

      const ignore = await TaktIgnore.fromRulesyncIgnore({
        outputRoot: testDir,
        rulesyncIgnore: makeRulesyncIgnore(".env\n"),
        logger,
      });

      expect(ignore.getFileContent()).toBe("");
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("runtime provider mode"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Read(.env)"));
    });

    it("skips negated patterns with a warning", async () => {
      const logger = createMockLogger();

      const ignore = await TaktIgnore.fromRulesyncIgnore({
        outputRoot: testDir,
        rulesyncIgnore: makeRulesyncIgnore("secrets/**\n!secrets/public.txt\n"),
        logger,
      });

      expect(readClaudeDeny(ignore.getFileContent())).toEqual(["Read(secrets/**)"]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("!secrets/public.txt"));
    });

    it("does not create a project list that would replace the global deny list", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        await writeConfig(homeDir, [
          "provider_options:",
          "  claude:",
          "    permissions:",
          "      deny:",
          "        - Read(~/.ssh/**)",
          "        - Bash(curl *)",
        ]);
        await writeConfig(testDir, ["provider: claude-sdk"]);
        const logger = createMockLogger();

        const ignore = await TaktIgnore.fromRulesyncIgnore({
          outputRoot: testDir,
          rulesyncIgnore: makeRulesyncIgnore(".env\n"),
          logger,
        });

        // Nothing is written, and the global rules are never copied.
        expect(ignore.getFileContent()).toBe("provider: claude-sdk");
        expect(logger.warn).toHaveBeenCalledTimes(1);
        const message = String(vi.mocked(logger.warn).mock.calls[0]?.[0]);
        expect(message).toContain('"Read(~/.ssh/**)", "Bash(curl *)"');
        expect(message).toContain("takt.provider_options.claude.permissions.deny");
      } finally {
        await cleanupHome();
      }
    });

    it("writes into a project list that already exists beside a global one", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        await writeConfig(homeDir, [
          "provider_options:",
          "  claude:",
          "    permissions:",
          "      deny: [Bash(curl *)]",
        ]);
        await writeConfig(testDir, [
          "provider_options:",
          "  claude:",
          "    permissions:",
          "      deny: [Bash(curl *)]",
        ]);
        const logger = createMockLogger();

        const ignore = await TaktIgnore.fromRulesyncIgnore({
          outputRoot: testDir,
          rulesyncIgnore: makeRulesyncIgnore(".env\n"),
          logger,
        });

        expect(readClaudeDeny(ignore.getFileContent())).toEqual(["Bash(curl *)", "Read(.env)"]);
        expect(logger.warn).not.toHaveBeenCalled();
      } finally {
        await cleanupHome();
      }
    });

    it("follows the provider inherited from the global config.yaml", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        await writeConfig(homeDir, ["provider: codex"]);

        const ignore = await TaktIgnore.fromRulesyncIgnore({
          outputRoot: testDir,
          rulesyncIgnore: makeRulesyncIgnore(".env\n"),
        });

        expect(ignore.getFileContent()).toBe("");
      } finally {
        await cleanupHome();
      }
    });
  });

  describe("with the permissions feature (same .takt/config.yaml list)", () => {
    const configPath = (): string => join(testDir, ".takt", "config.yaml");
    const permissionsSource = (json: Record<string, unknown>) =>
      new RulesyncPermissions({
        relativeDirPath: ".rulesync",
        relativeFilePath: "permissions.json",
        fileContent: JSON.stringify(json),
      });
    const runIgnore = async (aiignore: string, logger = createMockLogger()): Promise<string> => {
      const ignore = await TaktIgnore.fromRulesyncIgnore({
        outputRoot: testDir,
        rulesyncIgnore: makeRulesyncIgnore(aiignore),
        logger,
      });
      await writeFileContent(configPath(), ignore.getFileContent());
      return ignore.getFileContent();
    };
    const runPermissions = async (
      json: Record<string, unknown>,
      logger = createMockLogger(),
    ): Promise<string> => {
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: permissionsSource(json),
        logger,
      });
      await writeFileContent(configPath(), permissions.getFileContent());
      return permissions.getFileContent();
    };
    const SOURCE = {
      permission: { read: { ".env": "deny" } },
      takt: { provider_options: { claude: { permissions: { deny: ["Bash(curl *)"] } } } },
    };

    const FULL_RUN = ["ignore", "permissions"];
    /** Start a new generate run in which `features` run for Takt. */
    const newRun = (features: string[] = FULL_RUN): void => {
      resetRunWarningState();
      recordRunFeatures("takt", features);
    };

    it("keeps both features' entries in one run and drops what neither states", async () => {
      await writeConfig(testDir, [
        "provider_options:",
        "  claude:",
        "    permissions:",
        "      deny: [Read(stale/**), Bash(rm *)]",
      ]);

      newRun();
      await runIgnore("credentials/**\n");
      const content = await runPermissions(SOURCE);

      expect(readClaudeDeny(content)).toEqual([
        "Bash(curl *)",
        "Read(credentials/**)",
        "Read(.env)",
      ]);
    });

    it("writes the final shape in the ignore step of a repeated full run", async () => {
      newRun();
      await runIgnore("credentials/**\n");
      const first = await runPermissions(SOURCE);

      newRun();
      const intermediate = await runIgnore("credentials/**\n");
      const second = await runPermissions(SOURCE);

      // No strip-then-re-add: what the ignore step writes is already final,
      // so `generate --check` after a full generate is clean.
      expect(intermediate).toBe(first);
      expect(second).toBe(first);
    });

    it("propagates removals from both sources on the next full run", async () => {
      newRun();
      await runIgnore("credentials/**\nbuild/\n");
      await runPermissions({ permission: { read: { ".env": "deny", "*.pem": "deny" } } });

      newRun();
      await runIgnore("credentials/**\n");
      const content = await runPermissions({ permission: { read: { ".env": "deny" } } });

      expect(readClaudeDeny(content)).toEqual(["Read(credentials/**)", "Read(.env)"]);
    });

    it("removes a pattern taken out of .aiignore when permissions states no read rules", async () => {
      newRun();
      await runIgnore("credentials/**\nbuild/\n");
      await runPermissions({ permission: { bash: { "*": "allow" } } });

      newRun();
      await runIgnore("credentials/**\n");
      const content = await runPermissions({ permission: { bash: { "*": "allow" } } });

      expect(readClaudeDeny(content)).toEqual(["Read(credentials/**)"]);
    });

    it("is idempotent across repeated permissions-only runs", async () => {
      newRun();
      await runIgnore("credentials/**\n");
      await runPermissions(SOURCE);

      newRun(["permissions"]);
      const logger = createMockLogger();
      const first = await runPermissions(SOURCE, logger);
      newRun(["permissions"]);
      const second = await runPermissions(SOURCE);

      // Without the ignore feature in the run, permissions behaves as before
      // ignore support: the authored list replaces config.yaml's.
      expect(readClaudeDeny(first)).toEqual(["Bash(curl *)", "Read(.env)"]);
      expect(logger.warn).not.toHaveBeenCalled();
      expect(second).toBe(first);
    });

    it("is idempotent across repeated ignore-only runs", async () => {
      newRun();
      await runIgnore("credentials/**\n");
      await runPermissions(SOURCE);

      newRun(["ignore"]);
      const first = await runIgnore("credentials/**\n");
      newRun(["ignore"]);
      const second = await runIgnore("credentials/**\n");

      expect(second).toBe(first);
      expect(readClaudeDeny(first)).toEqual(["Bash(curl *)", "Read(credentials/**)"]);
    });

    describe("beside a global deny list and no project list", () => {
      let homeDir: string;
      let cleanupHome: () => Promise<void>;

      beforeEach(async () => {
        ({ testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true }));
        vi.stubEnv("HOME_DIR", homeDir);
        await writeConfig(homeDir, [
          "provider_options:",
          "  claude:",
          "    permissions:",
          "      deny: [Bash(curl *)]",
        ]);
      });

      afterEach(async () => {
        await cleanupHome();
      });

      it("creates no project list when only the ignore entries would fill it", async () => {
        newRun();
        const ignoreLogger = createMockLogger();
        const permissionsLogger = createMockLogger();
        const skipped = await runIgnore("credentials/**\n", ignoreLogger);
        const content = await runPermissions(
          { permission: { read: { "src/**": "allow" } } },
          permissionsLogger,
        );

        expect(skipped).toBe("");
        expect(toRecord(load(content)).provider_options).toBeUndefined();
        // Permissions runs for the file, so it says why the list is not created.
        expect(ignoreLogger.warn).not.toHaveBeenCalled();
        expect(permissionsLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining("not writing the ignore patterns"),
        );
      });

      it("adds the ignore entries when canonical read deny rules create the list anyway", async () => {
        newRun();
        const ignoreLogger = createMockLogger();
        expect(await runIgnore("credentials/**\n", ignoreLogger)).toBe("");
        expect(ignoreLogger.warn).not.toHaveBeenCalled();
        const logger = createMockLogger();
        const first = await runPermissions({ permission: { read: { ".env": "deny" } } }, logger);
        expect(logger.warn).not.toHaveBeenCalledWith(
          expect.stringContaining("not writing the ignore patterns"),
        );

        // As before ignore support, the canonical rules create the list (with the
        // shadowed-global warning); the ignore entries ride along.
        expect(readClaudeDeny(first)).toEqual(["Read(credentials/**)", "Read(.env)"]);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"Bash(curl *)"'));

        newRun();
        expect(await runIgnore("credentials/**\n")).toBe(first);
        expect(await runPermissions({ permission: { read: { ".env": "deny" } } })).toBe(first);
      });

      it("lets permissions create the list with the ignore entries when the takt block authors one", async () => {
        newRun();
        // Ignore must not create the list (it would shadow the global one) ...
        expect(await runIgnore("credentials/**\n")).toBe("");
        // ... but once the user opts in by authoring a list, the same run
        // writes the ignore entries too, so the next run changes nothing.
        const first = await runPermissions(SOURCE);
        expect(readClaudeDeny(first)).toEqual([
          "Bash(curl *)",
          "Read(credentials/**)",
          "Read(.env)",
        ]);

        newRun();
        expect(await runIgnore("credentials/**\n")).toBe(first);
        expect(await runPermissions(SOURCE)).toBe(first);
      });
    });

    it("imports each entry once across ignore and permissions", async () => {
      recordRunFeatures("takt", ["ignore", "permissions"]);
      await writeConfig(testDir, [
        "provider_options:",
        "  claude:",
        "    permissions:",
        "      deny: [Read(./.env), Read(secrets/**), Bash(curl *)]",
      ]);

      const aiignore = (await TaktIgnore.fromFile({ outputRoot: testDir }))
        .toRulesyncIgnore()
        .getFileContent();
      const permissions = (await TaktPermissions.fromFile({ outputRoot: testDir }))
        .toRulesyncPermissions()
        .getJson();

      expect(aiignore).toBe("/.env\nsecrets/**");
      expect(toRecord(permissions.takt).provider_options).toEqual({
        claude: { permissions: { deny: ["Bash(curl *)"] } },
      });
    });
  });

  describe("toRulesyncIgnore", () => {
    it("imports the Read() denies as gitignore patterns", async () => {
      await writeConfig(testDir, [
        "provider_options:",
        "  claude:",
        "    permissions:",
        "      deny:",
        "        - Read(./.env)",
        "        - Read(secrets/**)",
        "        - Read(~/.ssh/**)",
        "        - Bash(curl *)",
        "        - Read",
      ]);

      const ignore = await TaktIgnore.fromFile({ outputRoot: testDir });

      expect(ignore.toRulesyncIgnore().getFileContent()).toBe("/.env\nsecrets/**");
    });

    it("imports nothing from a config.yaml without a deny list", async () => {
      await writeConfig(testDir, ["provider: claude-sdk"]);

      const ignore = await TaktIgnore.fromFile({ outputRoot: testDir });

      expect(ignore.toRulesyncIgnore().getFileContent()).toBe("");
    });

    it("round-trips through generate without growing the list", async () => {
      const generated = await TaktIgnore.fromRulesyncIgnore({
        outputRoot: testDir,
        rulesyncIgnore: makeRulesyncIgnore(".env\nsecrets/**\n"),
      });
      await writeFileContent(join(testDir, ".takt", "config.yaml"), generated.getFileContent());

      const imported = (await TaktIgnore.fromFile({ outputRoot: testDir })).toRulesyncIgnore();
      const regenerated = await TaktIgnore.fromRulesyncIgnore({
        outputRoot: testDir,
        rulesyncIgnore: imported,
      });

      expect(regenerated.getFileContent()).toBe(generated.getFileContent());
    });
  });
});
