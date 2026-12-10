import { join } from "node:path";

import { load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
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

    it("never removes an entry, even one no longer in .aiignore", async () => {
      await writeConfig(testDir, [
        "provider_options:",
        "  claude:",
        "    permissions:",
        "      deny: [Read(old/**)]",
      ]);

      const ignore = await TaktIgnore.fromRulesyncIgnore({
        outputRoot: testDir,
        rulesyncIgnore: makeRulesyncIgnore(".env\n"),
      });

      expect(readClaudeDeny(ignore.getFileContent())).toEqual(["Read(old/**)", "Read(.env)"]);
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

    it("warns that the project list replaces the global deny list", async () => {
      const { testDir: homeDir, cleanup: cleanupHome } = await setupTestDirectory({ home: true });
      try {
        vi.stubEnv("HOME_DIR", homeDir);
        await writeConfig(homeDir, [
          "provider_options:",
          "  claude:",
          "    permissions:",
          "      deny:",
          "        - Read(~/.ssh/**)",
          "        - Read(.env)",
        ]);
        const logger = createMockLogger();

        const ignore = await TaktIgnore.fromRulesyncIgnore({
          outputRoot: testDir,
          rulesyncIgnore: makeRulesyncIgnore(".env\n"),
          logger,
        });

        // The personal global path is not copied into the project file.
        expect(readClaudeDeny(ignore.getFileContent())).toEqual(["Read(.env)"]);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        const message = String(vi.mocked(logger.warn).mock.calls[0]?.[0]);
        expect(message).toContain("Read(~/.ssh/**)");
        expect(message).not.toContain("Read(.env)");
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

    it("keeps its entries when the permissions feature writes the same list afterwards", async () => {
      const ignore = await TaktIgnore.fromRulesyncIgnore({
        outputRoot: testDir,
        rulesyncIgnore: makeRulesyncIgnore("credentials/**\n"),
      });
      await writeFileContent(join(testDir, ".takt", "config.yaml"), ignore.getFileContent());

      // The `takt` block authors its own list, which replaces the hand-written
      // part of config.yaml's list but must not drop the ignore-derived denies.
      const permissions = await TaktPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: new RulesyncPermissions({
          relativeDirPath: ".rulesync",
          relativeFilePath: "permissions.json",
          fileContent: JSON.stringify({
            permission: { read: { ".env": "deny" } },
            takt: { provider_options: { claude: { permissions: { deny: ["Bash(curl *)"] } } } },
          }),
        }),
      });

      expect(readClaudeDeny(permissions.getFileContent())).toEqual([
        "Bash(curl *)",
        "Read(credentials/**)",
        "Read(.env)",
      ]);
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
