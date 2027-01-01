// cspell:ignore bmcp -- `\bmcp__`, a word-boundary escape before an MCP name
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { convertCommand } from "../../cli/commands/convert.js";
import { importCommand } from "../../cli/commands/import.js";
import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, removeDirectory, writeFileContent } from "../../utils/file.js";
import { fallbackLogger, type Logger } from "../../utils/logger.js";
import { FactorydroidHooks } from "./factorydroid-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";
import { canonicalToToolHooks, type ToolHooksConverterConfig } from "./tool-hooks-converter.js";

describe("FactorydroidHooks", () => {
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

  const stopHooks = (command: string) => [{ hooks: [{ type: "command", command }] }];
  const writeFactoryFile = (name: string, body: unknown) =>
    writeFileContent(join(testDir, ".factory", name), JSON.stringify(body));

  describe("getSettablePaths", () => {
    it("should return .factory and hooks.json for project mode", () => {
      const paths = FactorydroidHooks.getSettablePaths({ global: false });
      expect(paths).toEqual({ relativeDirPath: ".factory", relativeFilePath: "hooks.json" });
    });

    it("should return .factory and hooks.json for global mode", () => {
      const paths = FactorydroidHooks.getSettablePaths({ global: true });
      expect(paths).toEqual({ relativeDirPath: ".factory", relativeFilePath: "hooks.json" });
    });
  });

  describe("fromRulesyncHooks", () => {
    it("should filter shared hooks to Factory Droid-supported events and convert to PascalCase", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(join(testDir, ".factory", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
          stop: [{ command: ".rulesync/hooks/audit.sh" }],
          afterFileEdit: [{ command: "format.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = factorydroidHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.SessionStart).toBeDefined();
      expect(parsed.Stop).toBeDefined();
      expect(parsed.afterFileEdit).toBeUndefined();
    });

    it("should prefix project-relative commands with $FACTORY_PROJECT_DIR", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(join(testDir, ".factory", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = factorydroidHooks.getFileContent();
      const parsed = JSON.parse(content);
      const sessionStartEntry = parsed.SessionStart[0];
      expect(sessionStartEntry).toBeDefined();
      expect(sessionStartEntry.matcher).toBeUndefined();
      expect(sessionStartEntry.hooks[0].command).toContain("$FACTORY_PROJECT_DIR");
      expect(sessionStartEntry.hooks[0].command).toContain(".rulesync/hooks/session-start.sh");
    });

    it("should preserve absolute command paths across platforms", async () => {
      const commands = [
        "/usr/local/bin/notify --verbose",
        String.raw`C:\tools\notify.exe --verbose`,
        String.raw`\\server\share\notify.exe --verbose`,
        "~/.factory/hooks/notify.sh --verbose",
      ];
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { sessionStart: commands.map((command) => ({ type: "command", command })) },
        }),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });
      const parsed = JSON.parse(factorydroidHooks.getFileContent());

      expect(parsed.SessionStart[0].hooks.map((hook: { command: string }) => hook.command)).toEqual(
        commands,
      );
    });

    it("should preserve absolute commands when the converter prefixes other command forms", () => {
      const commands = [
        "/usr/local/bin/notify --verbose",
        String.raw`C:\tools\notify.exe --verbose`,
        String.raw`\\server\share\notify.exe --verbose`,
        "~/.factory/hooks/notify.sh --verbose",
      ];
      const converterConfig: ToolHooksConverterConfig = {
        supportedEvents: ["sessionStart"],
        canonicalToToolEventNames: { sessionStart: "SessionStart" },
        toolToCanonicalEventNames: { SessionStart: "sessionStart" },
        projectDirVar: "$PROJECT_DIR",
        prefixDotRelativeCommandsOnly: false,
      };

      const converted = canonicalToToolHooks({
        config: {
          hooks: { sessionStart: commands.map((command) => ({ type: "command", command })) },
        },
        toolOverrideHooks: undefined,
        converterConfig,
      });
      const sessionStart = converted.SessionStart?.[0] as {
        hooks: Array<{ command: string }>;
      };

      expect(sessionStart.hooks.map(({ command }) => command)).toEqual(commands);
    });

    it("should prefix quoted dot-relative command paths", async () => {
      const commands = [`"./scripts/my hook.sh" --fix`, `'./scripts/my hook.sh' --fix`];
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { sessionStart: commands.map((command) => ({ type: "command", command })) },
        }),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });
      const parsed = JSON.parse(factorydroidHooks.getFileContent());

      expect(parsed.SessionStart[0].hooks.map((hook: { command: string }) => hook.command)).toEqual(
        [
          `"$FACTORY_PROJECT_DIR"/"scripts/my hook.sh" --fix`,
          `"$FACTORY_PROJECT_DIR"/'scripts/my hook.sh' --fix`,
        ],
      );
    });

    it("should preserve bare executable commands", async () => {
      const command = "npx prettier --write .";
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: { sessionStart: [{ type: "command", command }] },
        }),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });
      const parsed = JSON.parse(factorydroidHooks.getFileContent());

      expect(parsed.SessionStart[0].hooks[0].command).toBe(command);
    });

    it("should quote only the $FACTORY_PROJECT_DIR variable, keeping trailing arguments outside the quotes", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(join(testDir, ".factory", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "./scripts/format.sh --fix --quiet" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = factorydroidHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.SessionStart[0].hooks[0].command).toBe(
        '"$FACTORY_PROJECT_DIR"/scripts/format.sh --fix --quiet',
      );
    });

    it("should anchor later words of a hook marked for PowerShell, since Droid has no shell field", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(join(testDir, ".factory", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "node ./x.js", shell: "powershell" }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(factorydroidHooks.getFileContent());
      expect(parsed.SessionStart[0].hooks[0].command).toBe('node "$FACTORY_PROJECT_DIR"/x.js');
    });

    it("should not prefix commands that already start with $", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(join(testDir, ".factory", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [
            { type: "command", command: "$FACTORY_PROJECT_DIR/.factory/hooks/start.sh" },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = factorydroidHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.SessionStart[0].hooks[0].command).toBe(
        "$FACTORY_PROJECT_DIR/.factory/hooks/start.sh",
      );
    });

    it("should merge config.factorydroid.hooks on top of shared hooks", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(join(testDir, ".factory", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "shared.sh" }],
        },
        factorydroid: {
          hooks: {
            notification: [
              {
                matcher: "permission_prompt",
                command: "$FACTORY_PROJECT_DIR/.factory/hooks/notify.sh",
              },
            ],
            sessionStart: [{ type: "command", command: "factory-override.sh" }],
          },
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = factorydroidHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.SessionStart[0].hooks[0].command).toContain("factory-override.sh");
      expect(parsed.Notification).toBeDefined();
      expect(parsed.Notification[0].matcher).toBe("permission_prompt");
    });

    it("should not leak Claude config hooks into Factory Droid output", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(join(testDir, ".factory", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          sessionStart: [{ type: "command", command: "shared.sh" }],
        },
        claudecode: {
          hooks: {
            sessionStart: [{ type: "command", command: "claude-only.sh" }],
            notification: [{ command: "claude-notify.sh" }],
          },
        },
        factorydroid: {
          hooks: {
            stop: [{ command: "factory-stop.sh" }],
          },
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = factorydroidHooks.getFileContent();
      const parsed = JSON.parse(content);
      // Shared hooks should be present
      expect(parsed.SessionStart[0].hooks[0].command).toContain("shared.sh");
      // Factory Droid-specific override should be present
      expect(parsed.Stop).toBeDefined();
      // Claude-specific hooks must NOT leak into Factory Droid output
      expect(JSON.stringify(parsed)).not.toContain("claude-only.sh");
      expect(JSON.stringify(parsed)).not.toContain("claude-notify.sh");
    });

    it("should replace a hooks.json left in the legacy wrapped shape", async () => {
      // hooks.json is a dedicated, rulesync-owned file whose whole content is
      // the event map, so a file written by an earlier version — which nested
      // the map under `hooks`, a shape Droid ignores in this file — is replaced
      // rather than merged into.
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(
        join(testDir, ".factory", "hooks.json"),
        JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: "stale.sh" }] }] } }),
      );

      const config = {
        version: 1,
        hooks: { sessionStart: [{ command: "echo" }] },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = factorydroidHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.SessionStart[0].hooks[0].command).toBe("echo");
      expect(parsed.hooks).toBeUndefined();
      expect(content).not.toContain("stale.sh");
    });

    it("should handle hooks with matcher grouping", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(join(testDir, ".factory", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            { matcher: "Write", command: "lint.sh" },
            { matcher: "Write", command: "format.sh" },
            { matcher: "Edit", command: "validate.sh" },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = factorydroidHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.PreToolUse).toHaveLength(2);

      const writeEntry = parsed.PreToolUse.find(
        (e: Record<string, unknown>) => e.matcher === "Write",
      );
      expect(writeEntry).toBeDefined();
      expect(writeEntry.hooks).toHaveLength(2);

      const editEntry = parsed.PreToolUse.find(
        (e: Record<string, unknown>) => e.matcher === "Edit",
      );
      expect(editEntry).toBeDefined();
      expect(editEntry.hooks).toHaveLength(1);
    });

    it("should translate Claude Code names in regex matchers to Droid names (issue #4202)", async () => {
      // A regex is "tested against the Droid name only", and the Droid name of
      // an MCP tool is `<server>___<tool>`; exact-name lists accept the Claude
      // Code names and are left as written.
      // https://docs.factory.com/harness/hooks
      const logger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [
              { matcher: "mcp__github__.*", command: "mcp.sh" },
              { matcher: "^Bash$", command: "bash.sh" },
              { matcher: "^(Write|WebFetch|Agent|Read)$", command: "tools.sh" },
              { matcher: "mcp__my_server__create_.*", command: "underscored.sh" },
              { matcher: "\\bmcp__github__.*", command: "escape.sh" },
              { matcher: "(?:^|\\b)mcp__gitlab__.*", command: "group.sh" },
              { matcher: "Bash", command: "exact.sh" },
              { matcher: "Write|mcp__github__create_issue", command: "list.sh" },
              { matcher: "*", command: "all.sh" },
            ],
            sessionStart: [{ matcher: "^Bash$", command: "session.sh" }],
          },
        }),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const parsed = JSON.parse(factorydroidHooks.getFileContent());
      expect(
        parsed.PreToolUse.map((entry: { matcher: string; hooks: Array<{ command: string }> }) => [
          entry.matcher,
          entry.hooks[0]?.command,
        ]),
      ).toEqual([
        ["github___.*", "mcp.sh"],
        ["^Execute$", "bash.sh"],
        ["^(Create|FetchUrl|Task|Read)$", "tools.sh"],
        ["my_server___create_.*", "underscored.sh"],
        ["\\bgithub___.*", "escape.sh"],
        ["(?:^|\\b)gitlab___.*", "group.sh"],
        ["Bash", "exact.sh"],
        ["Write|mcp__github__create_issue", "list.sh"],
        ["*", "all.sh"],
      ]);
      // Only tool events select a tool by name.
      expect(parsed.SessionStart[0].matcher).toBe("^Bash$");
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should warn about MCP matchers Droid can never match (issue #4202)", async () => {
      const logger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [
              { matcher: "Bash|mcp__memory", command: "bare.sh" },
              { matcher: "mcp__.*", command: "any.sh" },
              { matcher: "mcp__(github|gitlab)__.*", command: "group.sh" },
            ],
          },
        }),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const parsed = JSON.parse(factorydroidHooks.getFileContent());
      expect(parsed.PreToolUse.map((entry: { matcher: string }) => entry.matcher)).toEqual([
        "Bash|mcp__memory",
        "mcp__.*",
        "mcp__(github|gitlab)__.*",
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("names an MCP server with no tool part, which matches nothing"),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"mcp__.*" has a `mcp__` part whose server name is not a literal'),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          '"mcp__(github|gitlab)__.*" has a `mcp__` part whose server name is not a literal',
        ),
      );
    });

    it("should not warn about a translated server named `mcp`, and still warn about what is left (issue #4289)", async () => {
      const generate = async (matchers: string[]) => {
        const logger = createMockLogger();
        const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks: new RulesyncHooks({
            outputRoot: testDir,
            relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
            relativeFilePath: "hooks.json",
            fileContent: JSON.stringify({
              version: 1,
              hooks: {
                preToolUse: matchers.map((matcher, index) => ({
                  matcher,
                  command: `guard-${index}.sh`,
                })),
              },
            }),
            validate: false,
          }),
          validate: false,
          logger,
        });
        const parsed = JSON.parse(factorydroidHooks.getFileContent());
        return {
          logger,
          written: parsed.PreToolUse.map((entry: { matcher: string }) => entry.matcher),
        };
      };

      // Every `mcp__<server>__` here is a literal, so each one is translated.
      const translated = await generate([
        "mcp__mcp__tool.*",
        "^mcp__mcp__.*$",
        "Read|mcp__mcp__a.*|mcp__github__.*",
        "mcp__a__mcp__b.*",
        "mcp__mcp__mcp__x.*",
      ]);
      expect(translated.written).toEqual([
        "mcp___tool.*",
        "^mcp___.*$",
        "Read|mcp___a.*|github___.*",
        "a___mcp__b.*",
        "mcp___mcp__x.*",
      ]);
      expect(translated.logger.warn).not.toHaveBeenCalled();

      // A `mcp__` with no literal server still warns, next to a translated one too.
      for (const matcher of ["mcp__mcp__a.*|mcp__.*", "mcp__.*|mcp__mcp__a.*", "mcp___tool.*"]) {
        const { logger } = await generate([matcher]);
        expect(logger.warn, matcher).toHaveBeenCalledWith(
          expect.stringContaining("has a `mcp__` part whose server name is not a literal"),
        );
      }
    });

    it("should emit commandRegex on the matcher group, next to matcher", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(join(testDir, ".factory", "settings.json"), JSON.stringify({}));

      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [{ matcher: "Execute", commandRegex: "^git ", command: "audit.sh" }],
          },
        }),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const entry = JSON.parse(factorydroidHooks.getFileContent()).PreToolUse[0];
      expect(entry.matcher).toBe("Execute");
      expect(entry.commandRegex).toBe("^git ");
      // Group-level, so it must not be duplicated onto the hook itself.
      expect(entry.hooks[0].commandRegex).toBeUndefined();
    });

    it("should split a matcher group whose hooks disagree on commandRegex", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(join(testDir, ".factory", "settings.json"), JSON.stringify({}));

      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [
              { matcher: "Execute", commandRegex: "^git ", command: "audit.sh" },
              { matcher: "Execute", command: "always.sh" },
              { matcher: "Execute", commandRegex: "^npm ", command: "npm-audit.sh" },
            ],
          },
        }),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const entries = JSON.parse(factorydroidHooks.getFileContent()).PreToolUse;
      expect(entries).toHaveLength(3);
      // The unfiltered hook keeps firing on every Execute rather than
      // inheriting a neighboring hook's regex.
      const unfiltered = entries.find(
        (entry: Record<string, unknown>) => entry.commandRegex === undefined,
      );
      expect(unfiltered.hooks[0].command).toContain("always.sh");
      expect(
        entries.map((entry: Record<string, unknown>) => entry.commandRegex).toSorted(),
      ).toEqual([undefined, "^git ", "^npm "].toSorted());
    });

    it("should ignore a commandRegex that is not a string", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(join(testDir, ".factory", "settings.json"), JSON.stringify({}));

      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [{ matcher: "Execute", commandRegex: { bad: true }, command: "audit.sh" }],
          },
        }),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      expect(JSON.parse(factorydroidHooks.getFileContent()).PreToolUse[0].commandRegex).toBe(
        undefined,
      );
    });

    it("should include the timeout field on a command hook", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(join(testDir, ".factory", "settings.json"), JSON.stringify({}));

      const config = {
        version: 1,
        hooks: {
          preToolUse: [{ type: "command", command: "./check.sh", timeout: 30000 }],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const content = factorydroidHooks.getFileContent();
      const parsed = JSON.parse(content);
      const hookDef = parsed.PreToolUse[0].hooks[0];
      expect(hookDef.type).toBe("command");
      expect(hookDef.timeout).toBe(30000);
    });

    it("should emit failClosed as onFailure: block only on events where Droid blocks", async () => {
      // https://docs.factory.com/harness/hooks#block-when-a-hook-fails
      const logger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [
              { type: "command", command: "guard.sh", failClosed: true, timeout: 30 },
              { type: "command", command: "audit.sh", failClosed: false },
            ],
            beforeSubmitPrompt: [{ type: "command", command: "prompt.sh", failClosed: true }],
            stop: [{ type: "command", command: "stop.sh", failClosed: true }],
          },
        }),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const parsed = JSON.parse(factorydroidHooks.getFileContent());
      const preToolUse = parsed.PreToolUse.flatMap(
        (entry: { hooks: Array<Record<string, unknown>> }) => entry.hooks,
      );
      expect(preToolUse).toEqual([
        { type: "command", command: "guard.sh", timeout: 30, onFailure: "block" },
        { type: "command", command: "audit.sh" },
      ]);
      expect(parsed.UserPromptSubmit[0].hooks[0]).toEqual({
        type: "command",
        command: "prompt.sh",
        onFailure: "block",
      });
      expect(parsed.Stop[0].hooks[0]).toEqual({ type: "command", command: "stop.sh" });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Dropping "failClosed" from a "command" hook on "stop"'),
      );
    });

    it("should pass preserveRiskLevel through on PreToolUse only", async () => {
      // https://docs.factory.com/harness/hooks
      const logger = createMockLogger();
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          version: 1,
          hooks: {
            preToolUse: [
              { type: "command", command: "rewrite.sh", preserveRiskLevel: true },
              { type: "command", command: "audit.sh", preserveRiskLevel: false },
            ],
            postToolUse: [{ type: "command", command: "post.sh", preserveRiskLevel: true }],
          },
        }),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });

      const parsed = JSON.parse(factorydroidHooks.getFileContent());
      const preToolUse = parsed.PreToolUse.flatMap(
        (entry: { hooks: Array<Record<string, unknown>> }) => entry.hooks,
      );
      expect(preToolUse).toEqual([
        { type: "command", command: "rewrite.sh", preserveRiskLevel: true },
        { type: "command", command: "audit.sh", preserveRiskLevel: false },
      ]);
      expect(parsed.PostToolUse[0].hooks[0]).toEqual({ type: "command", command: "post.sh" });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'Dropping "preserveRiskLevel" from a "command" hook on "postToolUse"',
        ),
      );
    });

    it.each([
      ["preToolUse", "PreToolUse"],
      ["postToolUse", "PostToolUse"],
      ["beforeSubmitPrompt", "UserPromptSubmit"],
      ["preCompact", "PreCompact"],
    ])(
      "should emit failClosed as onFailure: block on %s (%s)",
      async (canonicalEvent, droidEvent) => {
        const logger = createMockLogger();
        const rulesyncHooks = new RulesyncHooks({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            version: 1,
            hooks: {
              [canonicalEvent]: [{ type: "command", command: "guard.sh", failClosed: true }],
            },
          }),
          validate: false,
        });

        const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks,
          validate: false,
          logger,
        });

        const parsed = JSON.parse(factorydroidHooks.getFileContent());
        expect(parsed[droidEvent][0].hooks[0]).toEqual({
          type: "command",
          command: "guard.sh",
          onFailure: "block",
        });
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );

    it("should skip prompt-type hooks, which Droid cannot execute (issue #2412)", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(join(testDir, ".factory", "settings.json"), JSON.stringify({}));

      // Droid's hooks reference: "Currently only \"command\" is supported".
      // A prompt-type canonical hook must be filtered out, not written as an
      // inert entry with no command field.
      const config = {
        version: 1,
        hooks: {
          preToolUse: [
            { type: "prompt", prompt: "Check this tool call" },
            { type: "command", command: "./check.sh" },
          ],
        },
      };
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify(config),
        validate: false,
      });

      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
      });

      const parsed = JSON.parse(factorydroidHooks.getFileContent());
      const entries = parsed.PreToolUse[0].hooks;
      expect(entries).toHaveLength(1);
      expect(entries[0].type).toBe("command");
      expect(JSON.stringify(parsed)).not.toContain("prompt");
    });
  });

  describe("toRulesyncHooks", () => {
    it("should throw error with descriptive message when content contains invalid JSON", () => {
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: "invalid json {",
        validate: false,
      });

      expect(() => factorydroidHooks.toRulesyncHooks()).toThrow(
        /Failed to parse Factory Droid hooks content/,
      );
    });

    it("should still import a legacy prompt entry from hooks.json (issue #2412)", () => {
      // Generation filters prompt-type hooks (Droid runs only command hooks),
      // but a hooks.json that already carries one — written by an earlier
      // rulesync or by hand — must import without crashing or dropping it, so
      // the canonical model keeps the user's intent for tools that can run it.
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          hooks: {
            PreToolUse: [{ hooks: [{ type: "prompt", prompt: "Check this tool call" }] }],
          },
        }),
        validate: false,
      });

      const parsed = JSON.parse(factorydroidHooks.toRulesyncHooks().getFileContent());
      expect(parsed.hooks.preToolUse[0]).toMatchObject({
        type: "prompt",
        prompt: "Check this tool call",
      });
    });

    it("should import a standalone hooks.json keyed directly by event name", () => {
      // The shape Droid actually reads from this file. Importing it used to
      // yield an empty config, because only `settings.hooks` was consulted.
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          SessionStart: [{ hooks: [{ type: "command", command: "start.sh" }] }],
          PreToolUse: [{ matcher: "Execute", hooks: [{ type: "command", command: "audit.sh" }] }],
        }),
        validate: false,
      });

      const json = factorydroidHooks.toRulesyncHooks().getJson();
      expect(json.hooks.sessionStart?.[0]?.command).toBe("start.sh");
      // Droid's `Execute` comes back as the canonical alias `Bash` (issue #4202).
      expect(json.hooks.preToolUse?.[0]?.matcher).toBe("Bash");
    });

    it("should still import the hooks-wrapped settings.json shape", () => {
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          hooks: { SessionStart: [{ hooks: [{ type: "command", command: "legacy.sh" }] }] },
          theme: "dark",
        }),
        validate: false,
      });

      expect(factorydroidHooks.toRulesyncHooks().getJson().hooks.sessionStart?.[0]?.command).toBe(
        "legacy.sh",
      );
    });

    it("should import onFailure back into failClosed and drop it where Droid ignores it", () => {
      const logger = createMockLogger();
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          PreToolUse: [
            {
              hooks: [
                { type: "command", command: "block.sh", onFailure: "block" },
                { type: "command", command: "continue.sh", onFailure: "continue" },
                { type: "command", command: "typo.sh", onFailure: "Block" },
              ],
            },
          ],
          Stop: [{ hooks: [{ type: "command", command: "stop.sh", onFailure: "block" }] }],
        }),
        validate: false,
      });

      const json = factorydroidHooks.toRulesyncHooks({ logger }).getJson();
      expect(json.hooks.preToolUse).toEqual([
        { type: "command", command: "block.sh", failClosed: true },
        { type: "command", command: "continue.sh", failClosed: false },
        { type: "command", command: "typo.sh" },
      ]);
      expect(json.hooks.stop).toEqual([{ type: "command", command: "stop.sh" }]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"Block" is not a value this tool documents for it'),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Dropping "onFailure" from a "command" hook on "stop"'),
      );
    });

    it("should import preserveRiskLevel back on PreToolUse and drop it elsewhere", () => {
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          PreToolUse: [
            {
              hooks: [
                { type: "command", command: "rewrite.sh", preserveRiskLevel: true },
                { type: "command", command: "typo.sh", preserveRiskLevel: "yes" },
              ],
            },
          ],
          PostToolUse: [
            { hooks: [{ type: "command", command: "post.sh", preserveRiskLevel: true }] },
          ],
        }),
        validate: false,
      });

      const json = factorydroidHooks.toRulesyncHooks({ logger: createMockLogger() }).getJson();
      expect(json.hooks.preToolUse).toEqual([
        { type: "command", command: "rewrite.sh", preserveRiskLevel: true },
        { type: "command", command: "typo.sh" },
      ]);
      expect(json.hooks.postToolUse).toEqual([{ type: "command", command: "post.sh" }]);
    });

    it("should convert Factory Droid PascalCase hooks to canonical camelCase", () => {
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          hooks: {
            SessionStart: [
              { hooks: [{ type: "command", command: "$FACTORY_PROJECT_DIR/echo.sh" }] },
            ],
            Stop: [{ hooks: [{ command: "audit.sh" }] }],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = factorydroidHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks.sessionStart).toHaveLength(1);
      expect(json.hooks.sessionStart?.[0]?.command).toContain("echo.sh");
      expect(json.hooks.stop).toHaveLength(1);
    });

    it("should round-trip disagreeing commandRegex values without merging them", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(join(testDir, ".factory", "settings.json"), JSON.stringify({}));

      const generated = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: new RulesyncHooks({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            version: 1,
            hooks: {
              preToolUse: [
                { matcher: "Execute", commandRegex: "^git ", command: "./audit.sh" },
                { matcher: "Execute", command: "./always.sh" },
              ],
            },
          }),
          validate: false,
        }),
        validate: false,
      });

      const imported = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: generated.getFileContent(),
        validate: false,
      })
        .toRulesyncHooks()
        .getJson().hooks.preToolUse;

      expect(imported).toHaveLength(2);
      expect(imported?.find((def) => def.command?.includes("audit.sh"))?.commandRegex).toBe(
        "^git ",
      );
      expect(
        imported?.find((def) => def.command?.includes("always.sh"))?.commandRegex,
      ).toBeUndefined();
    });

    it("should import commandRegex from the matcher group onto every hook in it", () => {
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: "Execute",
                commandRegex: "^git ",
                hooks: [{ command: "audit.sh" }, { command: "notify.sh" }],
              },
            ],
          },
        }),
        validate: false,
      });

      const defs = factorydroidHooks.toRulesyncHooks().getJson().hooks.preToolUse;
      expect(defs).toHaveLength(2);
      expect(defs?.every((def) => def.commandRegex === "^git ")).toBe(true);
    });

    it("should ignore a commandRegex carrying a control character on import", () => {
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: "Execute", commandRegex: "^git \n", hooks: [{ command: "audit.sh" }] },
            ],
          },
        }),
        validate: false,
      });

      const defs = factorydroidHooks.toRulesyncHooks().getJson().hooks.preToolUse;
      expect(defs?.[0]?.commandRegex).toBeUndefined();
    });

    it("should strip $FACTORY_PROJECT_DIR prefix from commands", () => {
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  { type: "command", command: "$FACTORY_PROJECT_DIR/.rulesync/hooks/start.sh" },
                ],
              },
            ],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = factorydroidHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks.sessionStart?.[0]?.command).toBe("./.rulesync/hooks/start.sh");
    });

    it("should strip the quoted $FACTORY_PROJECT_DIR prefix while preserving trailing arguments", () => {
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: "command",
                    command: '"$FACTORY_PROJECT_DIR"/scripts/format.sh --fix --quiet',
                  },
                ],
              },
            ],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = factorydroidHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks.sessionStart?.[0]?.command).toBe("./scripts/format.sh --fix --quiet");
    });

    it("should preserve matcher from entries", () => {
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: "Write|Edit",
                hooks: [{ type: "command", command: "format.sh" }],
              },
            ],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = factorydroidHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks.preToolUse).toHaveLength(1);
      expect(json.hooks.preToolUse?.[0]?.matcher).toBe("Write|Edit");
    });

    it("should map Droid names in regex matchers back to the canonical spelling (issue #4202)", () => {
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          PreToolUse: [
            { matcher: "github___.*", hooks: [{ type: "command", command: "mcp.sh" }] },
            { matcher: "^Execute$", hooks: [{ type: "command", command: "bash.sh" }] },
            {
              matcher: "^(Create|FetchUrl|Task|Read)$",
              hooks: [{ type: "command", command: "tools.sh" }],
            },
            { matcher: "\\bgithub___.*", hooks: [{ type: "command", command: "escape.sh" }] },
            {
              matcher: "Execute, Create|github___create_issue|Read",
              hooks: [{ type: "command", command: "list.sh" }],
            },
            { matcher: "*", hooks: [{ type: "command", command: "all.sh" }] },
          ],
          // Not a tool event, so nothing in it names a tool.
          SessionStart: [{ matcher: "^Execute$", hooks: [{ type: "command", command: "s.sh" }] }],
        }),
        validate: false,
      });

      const json = factorydroidHooks.toRulesyncHooks().getJson();
      expect(json.hooks.preToolUse?.map((hook) => [hook.matcher, hook.command])).toEqual([
        ["mcp__github__.*", "mcp.sh"],
        ["^Bash$", "bash.sh"],
        ["^(Write|WebFetch|Agent|Read)$", "tools.sh"],
        ["\\bmcp__github__.*", "escape.sh"],
        // Droid accepts the canonical aliases in an exact-name list, so the
        // canonical spelling works on Droid and on every other target.
        ["Bash, Write|mcp__github__create_issue|Read", "list.sh"],
        ["*", "all.sh"],
      ]);
      expect(json.hooks.sessionStart?.[0]?.matcher).toBe("^Execute$");
    });

    it("should not double-prefix a canonical MCP name that contains three underscores", () => {
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          PreToolUse: [
            // A hand-written Claude Code-style regex: generate never emits this
            // shape (it writes the canonical `mcp__srv___x.*` as `srv____x.*`).
            { matcher: "mcp__srv___x.*", hooks: [{ type: "command", command: "regex.sh" }] },
            { matcher: "mcp___tool.*", hooks: [{ type: "command", command: "droid.sh" }] },
            { matcher: "mcp__srv___x|Read", hooks: [{ type: "command", command: "list.sh" }] },
            { matcher: "mcp___tool|Read", hooks: [{ type: "command", command: "droid-list.sh" }] },
          ],
        }),
        validate: false,
      });

      const logger = createMockLogger();
      const json = factorydroidHooks.toRulesyncHooks({ logger }).getJson();
      // Only the regex is warned about: on Droid it selects a server literally
      // named `mcp__srv`, which the regenerated `srv____x.*` does not. The
      // exact-name list is written back as is, and `mcp___tool` maps back.
      expect(logger.warn).toHaveBeenCalledOnce();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /"preToolUse" matcher "mcp__srv___x\.\*" selects the tools of a server whose own name starts with `mcp__`.*writes "srv____x\.\*", which no longer selects that server/s,
        ),
      );
      expect(json.hooks.preToolUse?.map((hook) => [hook.matcher, hook.command])).toEqual([
        ["mcp__srv___x.*", "regex.sh"],
        // A Droid server literally named `mcp` still maps back.
        ["mcp__mcp__tool.*", "droid.sh"],
        ["mcp__srv___x|Read", "list.sh"],
        // The same in an exact-name list, which pins the `[^_]` of the
        // exact-name lookahead: a bare `(?!mcp__)` would keep `mcp___tool`.
        ["mcp__mcp__tool|Read", "droid-list.sh"],
      ]);
    });

    it("should warn on import only about a regex that names a server starting with `mcp__` (issue #4289)", () => {
      const importMatchers = (matchers: string[], eventName = "PreToolUse") => {
        const logger = createMockLogger();
        const json = new FactorydroidHooks({
          outputRoot: testDir,
          relativeDirPath: ".factory",
          relativeFilePath: "hooks.json",
          fileContent: JSON.stringify({
            [eventName]: matchers.map((matcher, index) => ({
              matcher,
              hooks: [{ type: "command", command: `guard-${index}.sh` }],
            })),
          }),
          validate: false,
        })
          .toRulesyncHooks({ logger })
          .getJson();
        return { logger, json };
      };

      const warned = importMatchers(["^mcp__srv___.*$", "Read|mcp__my-srv___tool.*"]);
      expect(warned.json.hooks.preToolUse?.map((hook) => hook.matcher)).toEqual([
        "^mcp__srv___.*$",
        "Read|mcp__my-srv___tool.*",
      ]);
      expect(warned.logger.warn).toHaveBeenCalledTimes(2);
      expect(warned.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('writes "^srv____.*$", which no longer selects that server'),
      );
      expect(warned.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('writes "Read|my-srv____tool.*", which no longer'),
      );

      // What generate writes for canonical matchers, Droid's own `<server>___`
      // names (a server named `mcp` too), exact-name lists and canonical
      // regexes with two underscores are all read without a warning.
      const quiet = importMatchers([
        "srv____x.*",
        "mcp___tool.*",
        "mcp___srv___x.*",
        "github___.*",
        "mcp__srv___x|Read",
        "mcp__github__.*",
        "x_mcp__srv___y.*",
      ]);
      expect(quiet.logger.warn).not.toHaveBeenCalled();

      // Matchers of other events do not select a tool by name.
      expect(importMatchers(["mcp__srv___x.*"], "SessionStart").logger.warn).not.toHaveBeenCalled();
    });

    it("should handle empty hooks object", () => {
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({ hooks: {} }),
        validate: false,
      });

      const rulesyncHooks = factorydroidHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks).toEqual({});
    });

    it("should handle missing hooks key", () => {
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({}),
        validate: false,
      });

      const rulesyncHooks = factorydroidHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks).toEqual({});
    });

    it("should skip entries that are not valid matcher entries", () => {
      const factorydroidHooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({
          hooks: {
            SessionStart: [
              { hooks: [{ type: "command", command: "valid.sh" }] },
              "invalid-entry",
              { matcher: 123, hooks: [] },
            ],
          },
        }),
        validate: false,
      });

      const rulesyncHooks = factorydroidHooks.toRulesyncHooks();
      const json = rulesyncHooks.getJson();
      expect(json.hooks.sessionStart).toHaveLength(1);
      expect(json.hooks.sessionStart?.[0]?.command).toBe("valid.sh");
    });
  });

  describe("fromFile", () => {
    it("should load from .factory/hooks.json when it exists", async () => {
      await ensureDir(join(testDir, ".factory"));
      // A standalone hooks.json is keyed directly by event name.
      await writeFileContent(
        join(testDir, ".factory", "hooks.json"),
        JSON.stringify({ SessionStart: [] }),
      );

      const factorydroidHooks = await FactorydroidHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(factorydroidHooks).toBeInstanceOf(FactorydroidHooks);
      const content = factorydroidHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.SessionStart).toEqual([]);
    });

    it("should fall back to .factory/settings.json hooks key when hooks.json is absent", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(
        join(testDir, ".factory", "settings.json"),
        JSON.stringify({ hooks: { Stop: [] }, theme: "dark" }),
      );

      const factorydroidHooks = await FactorydroidHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(factorydroidHooks).toBeInstanceOf(FactorydroidHooks);
      const parsed = JSON.parse(factorydroidHooks.getFileContent());
      // settings.json keeps the wrapped shape, and the file is read verbatim.
      expect(parsed.hooks.Stop).toEqual([]);
    });

    it("should overlay settings.local.json onto the settings.json fallback", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(
        join(testDir, ".factory", "settings.json"),
        JSON.stringify({ hooks: { Stop: [] } }),
      );
      await writeFileContent(
        join(testDir, ".factory", "settings.local.json"),
        JSON.stringify({
          hooks: { SessionStart: [{ hooks: [{ type: "command", command: "local.sh" }] }] },
        }),
      );

      const factorydroidHooks = await FactorydroidHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });

      const parsed = JSON.parse(factorydroidHooks.getFileContent());
      // Droid combines the `hooks` maps of the pair, so the committed events stay.
      expect(parsed.hooks.SessionStart[0].hooks[0].command).toBe("local.sh");
      expect(parsed.hooks.Stop).toEqual([]);
    });

    it("should leave a local hooksDisabled out and keep the committed hooks", async () => {
      await writeFactoryFile("settings.json", { hooks: { Stop: stopHooks("stop.sh") } });
      await writeFactoryFile("settings.local.json", { hooks: { hooksDisabled: true } });
      const logger = createMockLogger();

      const imported = (
        await FactorydroidHooks.fromFile({ outputRoot: testDir, logger })
      ).toRulesyncHooks();

      expect(imported.getJson().hooks.stop?.[0]?.command).toBe("stop.sh");
      expect(imported.getJson().factorydroid).toBeUndefined();
      expect(logger.warn.mock.calls.map(([message]) => String(message))).toEqual([
        expect.stringContaining('not importing "hooksDisabled"'),
      ]);
    });

    it("should import the settings hooks beside a hooks.json that only holds a switch", async () => {
      await writeFactoryFile("hooks.json", { hooksDisabled: false });
      await writeFactoryFile("settings.json", {
        hooks: { hooksDisabled: true, Stop: stopHooks("stop.sh") },
      });

      const imported = (
        await FactorydroidHooks.fromFile({ outputRoot: testDir })
      ).toRulesyncHooks();

      expect(imported.getJson().hooks.stop?.[0]?.command).toBe("stop.sh");
      expect(imported.getJson().factorydroid).toEqual({ hooksDisabled: false });
    });

    it.each([
      ["settings.json turns them off", { base: true }, {}, "to false there"],
      ["hooks.json overrides settings.json", { base: true, file: false }, {}, undefined],
      ["the source overrides settings.json", { base: true }, { hooksDisabled: false }, undefined],
      ["the local file overrides settings.json", { base: true, local: false }, {}, undefined],
      ["the local file turns them off", { local: true, file: false }, {}, "on this machine"],
    ])(
      "should say whether the generated hooks run when %s",
      async (
        _label,
        files: { base?: boolean; local?: boolean; file?: boolean },
        override,
        warns,
      ) => {
        const { base, local, file } = files;
        if (base !== undefined) {
          await writeFactoryFile("settings.json", { hooks: { hooksDisabled: base } });
        }
        if (local !== undefined) {
          await writeFactoryFile("settings.local.json", { hooks: { hooksDisabled: local } });
        }
        if (file !== undefined) await writeFactoryFile("hooks.json", { hooksDisabled: file });
        const logger = createMockLogger();

        await FactorydroidHooks.fromRulesyncHooks({
          outputRoot: testDir,
          logger,
          rulesyncHooks: new RulesyncHooks({
            relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
            relativeFilePath: "hooks.json",
            fileContent: JSON.stringify({
              hooks: { stop: [{ command: "stop.sh" }] },
              factorydroid: override,
            }),
          }),
        });

        expect(logger.warn.mock.calls.map(([message]) => String(message))).toEqual(
          warns === undefined ? [] : [expect.stringContaining(warns)],
        );
      },
    );

    it("should not let a settings hooks key that only holds a switch hide the pre-1.0 hooks", async () => {
      await writeFactoryFile("settings.json", { hooks: { hooksDisabled: true } });
      await writeFactoryFile(join("hooks", "hooks.json"), { Stop: stopHooks("old.sh") });
      const logger = createMockLogger();

      const hooks = await FactorydroidHooks.fromFile({ outputRoot: testDir, logger });

      expect(hooks.toRulesyncHooks().getJson().hooks.stop?.[0]?.command).toBe("old.sh");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("so Droid does not run the hooks being imported"),
      );
    });

    it.each([
      ["hooks.json", { hooksDisabled: true, showHookOutput: false }],
      ["settings.json", { hooks: { hooksDisabled: true, showHookOutput: false } }],
    ])(
      "should import the switches of %s into the override and write them back",
      async (name, body) => {
        const events = { Stop: stopHooks("stop.sh") };
        await writeFactoryFile(
          name,
          "hooks" in body ? { hooks: { ...body.hooks, ...events } } : { ...body, ...events },
        );

        const rulesyncHooks = (
          await FactorydroidHooks.fromFile({ outputRoot: testDir })
        ).toRulesyncHooks();
        expect(rulesyncHooks.getJson().factorydroid).toEqual({
          hooksDisabled: true,
          showHookOutput: false,
        });
        expect(Object.keys(rulesyncHooks.getJson().hooks)).toEqual(["stop"]);

        await removeDirectory(join(testDir, ".factory"));
        const generated = await FactorydroidHooks.fromRulesyncHooks({
          outputRoot: testDir,
          rulesyncHooks,
        });
        expect(JSON.parse(generated.getFileContent())).toMatchObject({
          hooksDisabled: true,
          showHookOutput: false,
          Stop: [{ hooks: [{ command: "stop.sh" }] }],
        });
      },
    );

    it.each([
      ["hooks.json", { hooksDisabled: true, showHookOutput: false, Stop: [] }],
      // Droid stops reading the pre-1.0 file once `hooks.json` exists.
      [join("hooks", "hooks.json"), { hooksDisabled: true, showHookOutput: false }],
    ])("should keep the switches of an existing %s on generate", async (name, body) => {
      await writeFactoryFile(name, body);
      const logger = createMockLogger();
      const generate = (override: Record<string, unknown>) =>
        FactorydroidHooks.fromRulesyncHooks({
          outputRoot: testDir,
          logger,
          rulesyncHooks: new RulesyncHooks({
            relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
            relativeFilePath: "hooks.json",
            fileContent: JSON.stringify({
              hooks: { stop: [{ command: "stop.sh" }] },
              factorydroid: override,
            }),
          }),
        });

      const kept = JSON.parse((await generate({})).getFileContent());
      expect(kept).toMatchObject({ hooksDisabled: true, showHookOutput: false });
      expect(kept.Stop[0].hooks[0].command).toBe("stop.sh");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("so Droid does not run the generated hooks"),
      );

      const on = JSON.parse((await generate({ hooksDisabled: false })).getFileContent());
      expect(on).toMatchObject({ hooksDisabled: false, showHookOutput: false });
    });

    it("should delete the hooks file only when it does not turn hooks off", async () => {
      const deletable = async () => {
        const main = FactorydroidHooks.forDeletion({
          outputRoot: testDir,
          relativeDirPath: ".factory",
          relativeFilePath: "hooks.json",
        });
        const others = await FactorydroidHooks.getDeletableAuxiliaryFiles({ outputRoot: testDir });
        return [main, ...others]
          .filter((file) => file.isDeletable())
          .map((file) => file.getRelativePathFromCwd());
      };
      await writeFactoryFile("hooks.json", { Stop: [] });
      expect(await deletable()).toEqual([join(".factory", "hooks.json")]);
      await writeFactoryFile("hooks.json", { hooksDisabled: true });
      expect(await deletable()).toEqual([]);

      await writeFactoryFile("hooks.json", { hooksDisabled: true, Stop: stopHooks("old.sh") });
      const logger = createMockLogger();
      expect(
        await FactorydroidHooks.getDeletableAuxiliaryFiles({ outputRoot: testDir, logger }),
      ).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("not deleting"));
    });

    it("should fall back to the pre-1.0 .factory/hooks/hooks.json last", async () => {
      await ensureDir(join(testDir, ".factory", "hooks"));
      await writeFileContent(
        join(testDir, ".factory", "hooks", "hooks.json"),
        JSON.stringify({ SessionStart: [{ hooks: [{ type: "command", command: "old.sh" }] }] }),
      );

      const factorydroidHooks = await FactorydroidHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });

      const parsed = JSON.parse(factorydroidHooks.getFileContent());
      expect(parsed.SessionStart[0].hooks[0].command).toBe("old.sh");
    });

    it.each(["import", "convert"])("names malformed pre-1.0 hooks on %s", async (command) => {
      await writeFileContent(join(testDir, ".factory", "hooks", "hooks.json"), '{ "hooks":');
      const logger = createMockLogger();
      const features = ["hooks"] as const;
      const run =
        command === "import"
          ? importCommand(logger, { targets: ["factorydroid"], features: [...features] })
          : convertCommand(logger, {
              from: "factorydroid",
              to: ["claudecode"],
              features: [...features],
            });

      await expect(run).rejects.toMatchObject({ exitCode: 1 });
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining(
          'Failed to parse Factory Droid hooks content in ".factory/hooks/hooks.json"',
        ),
      );
    });

    it("should not let a hookless settings.local.json shadow the pre-1.0 layout", async () => {
      await ensureDir(join(testDir, ".factory", "hooks"));
      await writeFileContent(
        join(testDir, ".factory", "settings.local.json"),
        JSON.stringify({ maxAutonomyLevel: "low" }),
      );
      await writeFileContent(
        join(testDir, ".factory", "hooks", "hooks.json"),
        JSON.stringify({ SessionStart: [{ hooks: [{ type: "command", command: "old.sh" }] }] }),
      );

      const factorydroidHooks = await FactorydroidHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });

      const parsed = JSON.parse(factorydroidHooks.getFileContent());
      expect(parsed.SessionStart[0].hooks[0].command).toBe("old.sh");
    });

    it("should stay quiet about a local file whose settings it then discards", async () => {
      await ensureDir(join(testDir, ".factory", "hooks"));
      await writeFileContent(
        join(testDir, ".factory", "settings.local.json"),
        JSON.stringify({ maxAutonomyLevel: "low" }),
      );
      await writeFileContent(
        join(testDir, ".factory", "hooks", "hooks.json"),
        JSON.stringify({ SessionStart: [] }),
      );
      const logger = createMockLogger();
      const fallbackWarn = vi.spyOn(fallbackLogger, "warn").mockImplementation(() => {});

      await FactorydroidHooks.fromFile({ outputRoot: testDir, validate: false, logger });

      // Nothing from the machine-local file reached the imported hooks, so
      // warning that it did would send people looking for a value that is not
      // there. The shared logger is watched too: a read that merely omits the
      // caller's logger still prints there, where `ConsoleLogger` is muted
      // under test and the assertion above would pass on a broken probe.
      expect(logger.warn).not.toHaveBeenCalled();
      expect(fallbackWarn).not.toHaveBeenCalled();
    });

    it("should name the machine-local file whose settings it does use", async () => {
      await writeFileContent(
        join(testDir, ".factory", "settings.json"),
        JSON.stringify({ hooks: { Stop: [] } }),
      );
      await writeFileContent(
        join(testDir, ".factory", "settings.local.json"),
        JSON.stringify({ enabledPlugins: ["local-only"] }),
      );
      const logger = createMockLogger();

      await FactorydroidHooks.fromFile({ outputRoot: testDir, validate: false, logger });

      // The quiet probe must not spend the once-per-run warning that this read
      // needs, or the one mitigation for publishing a machine-local value
      // reaches nobody.
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"enabledPlugins"'));
    });

    it("should prefer the settings.json hooks key over the pre-1.0 layout", async () => {
      await ensureDir(join(testDir, ".factory", "hooks"));
      await writeFileContent(
        join(testDir, ".factory", "settings.json"),
        JSON.stringify({ hooks: { Stop: [] } }),
      );
      await writeFileContent(
        join(testDir, ".factory", "hooks", "hooks.json"),
        JSON.stringify({ SessionStart: [] }),
      );

      const factorydroidHooks = await FactorydroidHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });

      const parsed = JSON.parse(factorydroidHooks.getFileContent());
      expect(parsed.hooks.Stop).toEqual([]);
      expect(parsed.SessionStart).toBeUndefined();
    });

    it("should prefer .factory/hooks.json over the legacy settings.json fallback", async () => {
      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(
        join(testDir, ".factory", "hooks.json"),
        JSON.stringify({ SessionStart: [] }),
      );
      await writeFileContent(
        join(testDir, ".factory", "settings.json"),
        JSON.stringify({ hooks: { Stop: [] } }),
      );

      const factorydroidHooks = await FactorydroidHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      const parsed = JSON.parse(factorydroidHooks.getFileContent());
      expect(parsed.SessionStart).toEqual([]);
      expect(parsed.Stop).toBeUndefined();
    });

    it("should initialize empty hooks when neither hooks.json nor settings.json exists", async () => {
      const factorydroidHooks = await FactorydroidHooks.fromFile({
        outputRoot: testDir,
        validate: false,
      });
      expect(factorydroidHooks).toBeInstanceOf(FactorydroidHooks);
      const content = factorydroidHooks.getFileContent();
      const parsed = JSON.parse(content);
      expect(parsed.hooks).toEqual({});
    });
  });

  describe("isDeletable", () => {
    it("should return true since hooks.json is a dedicated hooks file", () => {
      const hooks = new FactorydroidHooks({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
        fileContent: "{}",
        validate: false,
      });
      expect(hooks.isDeletable()).toBe(true);
    });
  });

  describe("forDeletion", () => {
    it("should return FactorydroidHooks instance with empty hooks for deletion path", () => {
      const hooks = FactorydroidHooks.forDeletion({
        outputRoot: testDir,
        relativeDirPath: ".factory",
        relativeFilePath: "hooks.json",
      });
      expect(hooks).toBeInstanceOf(FactorydroidHooks);
      const parsed = JSON.parse(hooks.getFileContent());
      expect(parsed.hooks).toEqual({});
    });
  });

  describe("round-trip", () => {
    /**
     * Generate `.factory/hooks.json` from canonical hooks, write it, and import
     * it back. `logger` goes to generate only. Returns the generated Droid file
     * and the imported canonical config.
     */
    async function generateAndImport({
      hooks,
      logger,
    }: {
      hooks: Record<string, unknown>;
      logger?: Logger;
    }) {
      const rulesyncHooks = new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({ version: 1, hooks }),
        validate: false,
      });
      const factorydroidHooks = await FactorydroidHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks,
        validate: false,
        logger,
      });
      const generated: Record<
        string,
        Array<{ matcher?: string; hooks: Array<{ command: string }> }>
      > = JSON.parse(factorydroidHooks.getFileContent());

      await ensureDir(join(testDir, ".factory"));
      await writeFileContent(factorydroidHooks.getFilePath(), factorydroidHooks.getFileContent());
      const loaded = await FactorydroidHooks.fromFile({ outputRoot: testDir, validate: false });
      return { generated, imported: loaded.toRulesyncHooks().getJson() };
    }

    it("should keep absolute and bare commands unchanged on disk and after import", async () => {
      const commands = ["/tmp/notify.sh", "npx prettier --write ."];
      const { generated, imported } = await generateAndImport({
        hooks: { sessionStart: commands.map((command) => ({ type: "command", command })) },
      });

      expect(generated.SessionStart?.[0]?.hooks.map((hook) => hook.command)).toEqual(commands);
      expect(imported.hooks.sessionStart?.map((hook) => hook.command)).toEqual(commands);
    });

    it("should preserve hooks through fromRulesyncHooks -> write -> fromFile -> toRulesyncHooks", async () => {
      const { imported: json } = await generateAndImport({
        hooks: {
          sessionStart: [{ type: "command", command: ".rulesync/hooks/session-start.sh" }],
          preToolUse: [{ matcher: "Write|Edit", command: "format.sh" }],
        },
      });

      expect(json.hooks.sessionStart).toHaveLength(1);
      expect(json.hooks.sessionStart?.[0]?.command).toBe("./.rulesync/hooks/session-start.sh");
      expect(json.hooks.preToolUse).toHaveLength(1);
      expect(json.hooks.preToolUse?.[0]?.matcher).toBe("Write|Edit");
    });

    it("should bring canonical MCP matchers near Droid's `___` separator back unchanged (issue #4264)", async () => {
      const matchers = ["mcp__srv___x|Read", "mcp__srv___x.*", "mcp__mcp__tool.*", "mcp__mcp___x"];
      const logger = createMockLogger();
      const { generated, imported: json } = await generateAndImport({
        hooks: {
          preToolUse: matchers.map((matcher, index) => ({
            matcher,
            command: `guard-${index}.sh`,
          })),
        },
        logger,
      });
      // `mcp__mcp__tool.*` is translated to `mcp___tool.*` (server `mcp`), so
      // nothing is left untranslated to warn about.
      expect(logger.warn).not.toHaveBeenCalled();

      // Exact-name lists are written as is; regexes get Droid's `<server>___`.
      expect(generated.PreToolUse?.map((entry) => entry.matcher)).toEqual([
        "mcp__srv___x|Read",
        "srv____x.*",
        "mcp___tool.*",
        "mcp__mcp___x",
      ]);
      expect(json.hooks.preToolUse?.map((hook) => [hook.matcher, hook.command])).toEqual(
        matchers.map((matcher, index) => [matcher, `guard-${index}.sh`]),
      );
    });

    it("should preserve all supported event types through round-trip", async () => {
      const { imported: json } = await generateAndImport({
        hooks: {
          sessionStart: [{ command: "start.sh" }],
          sessionEnd: [{ command: "end.sh" }],
          preToolUse: [{ command: "pre.sh" }],
          postToolUse: [{ command: "post.sh" }],
          beforeSubmitPrompt: [{ command: "prompt.sh" }],
          stop: [{ command: "stop.sh" }],
          subagentStop: [{ command: "subagent.sh" }],
          preCompact: [{ command: "compact.sh" }],
          permissionRequest: [{ command: "perm.sh" }],
          notification: [{ command: "notify.sh" }],
          setup: [{ command: "setup.sh" }],
        },
      });

      const expectedEvents = [
        "sessionStart",
        "sessionEnd",
        "preToolUse",
        "postToolUse",
        "beforeSubmitPrompt",
        "stop",
        "subagentStop",
        "preCompact",
        "notification",
      ];
      for (const event of expectedEvents) {
        expect(json.hooks[event]).toHaveLength(1);
      }
      // `setup` / `permissionRequest` are not valid Factory Droid events and must be dropped.
      expect(json.hooks.setup).toBeUndefined();
      expect(json.hooks.permissionRequest).toBeUndefined();
    });
  });
});
