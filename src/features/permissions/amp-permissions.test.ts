// cspell:ignore coproc redirections Senv chdi getopt -- the bash coproc keyword, shell redirections, "env -Senv" and "env --chdi" probes, and getopt_long
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { tsImport } from "tsx/esm/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { AmpPermissions } from "./amp-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

const makeRulesyncPermissions = (testDir: string, permission: unknown): RulesyncPermissions =>
  new RulesyncPermissions({
    outputRoot: testDir,
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
    fileContent: JSON.stringify({ permission }),
  });

const makeRulesyncPermissionsJson = (testDir: string, json: unknown): RulesyncPermissions =>
  new RulesyncPermissions({
    outputRoot: testDir,
    relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
    relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
    fileContent: JSON.stringify(json),
  });

/**
 * The rule list embedded in the generated `rulesync-permissions.ts` plugin, or
 * `[]` for the empty plugin.
 */
const pluginRules = (content: string): unknown[] => {
  const match = /const RULES: Rule\[\] = ([\s\S]*?);\n\ntype CompiledRule/.exec(content);
  return match?.[1] ? JSON.parse(match[1]) : [];
};

const generatePlugin = (
  testDir: string,
  json: unknown,
  options: { global?: boolean; logger?: ReturnType<typeof createMockLogger> } = {},
) => {
  const files = AmpPermissions.getAuxiliaryFiles({
    outputRoot: testDir,
    config: makeRulesyncPermissionsJson(testDir, json).getJson(),
    global: options.global ?? false,
    logger: options.logger ?? createMockLogger(),
  });
  expect(files).toHaveLength(1);
  return files[0]!;
};

describe("AmpPermissions", () => {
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

  describe("getSettablePaths", () => {
    it("resolves project and global settings.json paths", () => {
      expect(AmpPermissions.getSettablePaths()).toEqual({
        relativeDirPath: ".amp",
        relativeFilePath: "settings.json",
      });
      expect(AmpPermissions.getSettablePaths({ global: true })).toEqual({
        relativeDirPath: join(".config", "amp"),
        relativeFilePath: "settings.json",
      });
    });
  });

  describe("fromRulesyncPermissions", () => {
    it("keeps whole-tool deny in amp.tools.disable and does not write amp.permissions", async () => {
      const rulesyncPermissions = makeRulesyncPermissions(testDir, {
        edit_file: { "*": "deny" },
        read_file: { "*": "allow" },
        web: { "*": "ask" },
      });

      const instance = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });
      const json = JSON.parse(instance.getFileContent());

      expect(json["amp.tools.disable"]).toEqual(["edit_file"]);
      // Amp removed `amp.permissions`; allow/ask go to the plugin instead.
      expect("amp.permissions" in json).toBe(false);
    });

    it("preserves builtin: prefixes and the * glob verbatim, sorted and deduped", async () => {
      const rulesyncPermissions = makeRulesyncPermissions(testDir, {
        edit_file: { "*": "deny" },
        "builtin:Bash": { "*": "deny" },
        "*": { "*": "deny" },
      });

      const instance = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });
      const json = JSON.parse(instance.getFileContent());

      expect(json["amp.tools.disable"]).toEqual(["*", "builtin:Bash", "edit_file"]);
    });

    it("merges into an existing settings file, preserving other keys", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({ "amp.mcpServers": { srv: { command: "x" } } }),
      );
      const rulesyncPermissions = makeRulesyncPermissions(testDir, {
        edit_file: { "*": "deny" },
      });

      const instance = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });
      const json = JSON.parse(instance.getFileContent());

      expect(json["amp.mcpServers"]).toEqual({ srv: { command: "x" } });
      expect(json["amp.tools.disable"]).toEqual(["edit_file"]);
    });

    it("prefers an existing settings.jsonc file", async () => {
      await writeFileContent(join(testDir, ".amp", "settings.jsonc"), "{}");
      const rulesyncPermissions = makeRulesyncPermissions(testDir, {
        edit_file: { "*": "deny" },
      });

      const instance = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });

      expect(instance.getRelativeFilePath()).toBe("settings.jsonc");
    });

    it("retracts a stale amp.permissions key and warns", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [{ tool: "bash", action: "allow", matches: { cmd: "old *" } }],
          "amp.mcpServers": { srv: { command: "x" } },
        }),
      );
      const rulesyncPermissions = makeRulesyncPermissions(testDir, {
        edit_file: { "*": "deny" },
      });
      const logger = createMockLogger();

      const instance = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });
      const json = JSON.parse(instance.getFileContent());

      expect(json["amp.tools.disable"]).toEqual(["edit_file"]);
      expect("amp.permissions" in json).toBe(false);
      expect(json["amp.mcpServers"]).toEqual({ srv: { command: "x" } });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0]?.[0]).toContain("rulesync-permissions.ts");
      // The removed entry is not in the source, so the warning names it.
      expect(logger.warn.mock.calls[0]?.[0]).toContain('"cmd":"old *"');
    });

    it("names only the removed entries the plugin does not reproduce", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            { tool: "bash", action: "allow", matches: { cmd: "git *" } },
            { tool: "bash", action: "delegate", to: "approve.sh" },
          ],
        }),
      );
      const logger = createMockLogger();

      await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions(testDir, { bash: { "git *": "allow" } }),
        logger,
      });

      const message = String(logger.warn.mock.calls[0]?.[0]);
      expect(message).toContain('"action":"delegate"');
      expect(message).not.toContain('"cmd":"git *"');
    });

    it("does not warn when the settings file has no amp.permissions key", async () => {
      const logger = createMockLogger();
      await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: makeRulesyncPermissions(testDir, { bash: { "git *": "allow" } }),
        logger,
      });
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe("getAuxiliaryFiles (rulesync-permissions.ts plugin)", () => {
    it("writes the plugin to .amp/plugins in project mode and ~/.config/amp/plugins in global mode", () => {
      const project = generatePlugin(testDir, { permission: { bash: { "git *": "allow" } } });
      expect(project.getRelativeDirPath()).toBe(join(".amp", "plugins"));
      expect(project.getRelativeFilePath()).toBe("rulesync-permissions.ts");

      const global = generatePlugin(
        testDir,
        { permission: { bash: { "git *": "allow" } } },
        { global: true },
      );
      expect(global.getRelativeDirPath()).toBe(join(".config", "amp", "plugins"));
    });

    it("writes an empty plugin when there are no rules", () => {
      const file = generatePlugin(testDir, { permission: {} });
      expect(file.getFileContent()).toBe(
        "// Generated by rulesync. Do not edit manually.\nexport default function () {}\n",
      );
    });

    it("registers a tool.call handler that allows, asks and rejects", () => {
      const content = generatePlugin(testDir, {
        permission: { bash: { "git *": "allow", "rm *": "deny", "sudo *": "ask" } },
      }).getFileContent();

      expect(content).toContain(
        'import type { PluginAPI, ShellCommand, ToolCall } from "@ampcode/plugin";',
      );
      expect(content).toContain('amp.on("tool.call", async (event, ctx) => {');
      expect(content).toContain("amp.helpers.shellCommandFromToolCall(event)");
      expect(content).toContain("ctx.ui.confirm({");
      expect(content).toContain("requireHuman: true");
      expect(content).toContain('action: "reject-and-continue"');
    });

    it("emits whole-tool deny, allow and ask rules in fail-closed order", () => {
      const content = generatePlugin(testDir, {
        permission: {
          edit_file: { "*": "deny" },
          read_file: { "*": "allow" },
          web: { "*": "ask" },
        },
      }).getFileContent();

      expect(pluginRules(content)).toEqual([
        { tool: "edit_file", action: "reject" },
        { tool: "web", action: "ask" },
        { tool: "read_file", action: "allow" },
      ]);
    });

    it("orders rules specific-before-catch-all and reject<ask<allow", () => {
      const content = generatePlugin(testDir, {
        permission: {
          bash: { "*": "allow", "rm *": "deny", "sudo *": "ask", "git *": "allow" },
        },
      }).getFileContent();

      expect(pluginRules(content)).toEqual([
        { tool: "bash", action: "reject", matches: { cmd: ["rm *"] } },
        { tool: "bash", action: "ask", matches: { cmd: ["sudo *"] } },
        { tool: "bash", action: "allow", matches: { cmd: ["git *"] } },
        { tool: "bash", action: "allow" },
      ]);
    });

    it("emits every reject before any allow so a glob-tool allow cannot shadow a specific reject", () => {
      const content = generatePlugin(testDir, {
        permission: { "mcp__*": { "*": "allow" }, mcp__github: { "deploy *": "deny" } },
      }).getFileContent();

      expect(pluginRules(content)).toEqual([
        { tool: "mcp__github", action: "reject", matches: { cmd: ["deploy *"] } },
        { tool: "mcp__*", action: "allow" },
      ]);
    });

    it("merges authored override rules fail-closed and widens restrictive rules it cannot express exactly", () => {
      const logger = createMockLogger();
      const content = generatePlugin(
        testDir,
        {
          permission: { bash: { "*": "allow" } },
          amp: {
            permissions: [
              { tool: "Read", action: "reject", matches: { path: ["*.env", "/secrets/"] } },
              { tool: "Read", action: "reject", message: "blocked", matches: { path: "/etc/*" } },
              // `delegate` has no plugin equivalent: enforced as `ask`.
              { tool: "Bash", action: "delegate", to: "approve.sh", matches: { cmd: "deploy *" } },
              // `context` cannot be told apart: dropped for a reject.
              { tool: "Grep", action: "reject", context: "subagent" },
              // ...but an allow is skipped rather than widened.
              { tool: "Grep", action: "allow", context: "subagent" },
              // A non-string matcher is dropped for a restrictive rule.
              { tool: "edit_file", action: "ask", matches: { path: 42 } },
            ],
          },
        },
        { logger },
      ).getFileContent();

      // Authored entries carry `regex: true`; generated ones never do.
      expect(pluginRules(content)).toEqual([
        {
          tool: "Read",
          action: "reject",
          matches: { path: ["*.env", "/secrets/"] },
          regex: true,
        },
        {
          tool: "Read",
          action: "reject",
          matches: { path: ["/etc/*"] },
          message: "blocked",
          regex: true,
        },
        { tool: "Grep", action: "reject", regex: true },
        { tool: "Bash", action: "ask", matches: { cmd: ["deploy *"] }, regex: true },
        { tool: "edit_file", action: "ask", regex: true },
        { tool: "bash", action: "allow" },
      ]);
      const warnings = logger.warn.mock.calls.map((call) => String(call[0]));
      expect(warnings).toHaveLength(4);
      expect(warnings.some((warning) => warning.includes('enforced as "ask"'))).toBe(true);
      expect(warnings.some((warning) => warning.includes("applies in every context"))).toBe(true);
      expect(warnings.some((warning) => warning.includes('the "allow" rule is skipped'))).toBe(
        true,
      );
      expect(warnings.some((warning) => warning.includes('"path" matcher'))).toBe(true);
    });

    // An import gives a reject with a message both a canonical deny and the
    // authored entry. Within one action the order only picks the message
    // shown, so the authored entry leads and its message is the one shown.
    it("puts authored rules ahead of the generated rules of the same action", () => {
      const content = generatePlugin(testDir, {
        permission: { Bash: { "rm *": "deny", "*": "allow" } },
        amp: {
          permissions: [
            { tool: "Bash", action: "reject", matches: { cmd: "rm *" }, message: "rm is blocked" },
          ],
        },
      }).getFileContent();

      expect(pluginRules(content)).toEqual([
        {
          tool: "Bash",
          action: "reject",
          matches: { cmd: ["rm *"] },
          message: "rm is blocked",
          regex: true,
        },
        { tool: "Bash", action: "reject", matches: { cmd: ["rm *"] } },
        { tool: "Bash", action: "allow" },
      ]);
    });

    it("fails generation when a restrictive rule's regular expression does not compile", () => {
      expect(() =>
        generatePlugin(testDir, {
          permission: {},
          amp: { permissions: [{ tool: "Read", action: "reject", matches: { path: "/[/" } }] },
        }),
      ).toThrow(/does not compile/);
    });

    it("treats slash-delimited canonical patterns as globs and never fails on them", () => {
      const content = generatePlugin(testDir, {
        permission: { bash: { "/src/**/": "deny", "/tmp/(x/": "deny", "/etc/": "ask" } },
      }).getFileContent();

      expect(pluginRules(content)).toEqual([
        { tool: "bash", action: "reject", matches: { cmd: ["/src/**/"] } },
        { tool: "bash", action: "reject", matches: { cmd: ["/tmp/(x/"] } },
        { tool: "bash", action: "ask", matches: { cmd: ["/etc/"] } },
      ]);
    });

    it("skips an allow rule whose regular expression does not compile", () => {
      const logger = createMockLogger();
      const content = generatePlugin(
        testDir,
        {
          permission: {},
          amp: { permissions: [{ tool: "Read", action: "allow", matches: { path: "/[/" } }] },
        },
        { logger },
      ).getFileContent();

      expect(pluginRules(content)).toEqual([]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it("warns that a pattern on a non-shell category never fires", () => {
      const logger = createMockLogger();
      generatePlugin(
        testDir,
        { permission: { read: { ".env": "deny", "*": "allow" }, bash: { "rm *": "deny" } } },
        { logger },
      );

      expect(logger.warn).toHaveBeenCalledTimes(1);
      const message = String(logger.warn.mock.calls[0]?.[0]);
      expect(message).toContain('".env"');
      expect(message).toContain('"read"');
    });
  });

  describe("generated plugin at run time", () => {
    type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

    let loadCount = 0;
    const importPlugin = async (
      json: unknown,
      transform: (content: string) => string = (content) => content,
    ) => {
      const file = generatePlugin(testDir, json);
      // A fresh file name per load, so each test gets its own module instance.
      loadCount += 1;
      const filePath = join(testDir, ".amp", "plugins", `rulesync-permissions-${loadCount}.ts`);
      await writeFileContent(filePath, transform(file.getFileContent()));
      return tsImport(pathToFileURL(filePath).href, import.meta.url);
    };

    /** The runtime's command-line candidate function, exported for the test. */
    const loadCommandCandidates = async (): Promise<(command: string) => string[]> => {
      const module = await importPlugin(
        { permission: { bash: { "rm *": "deny" } } },
        (content) => `${content}\nexport { commandCandidates };\n`,
      );
      return module.commandCandidates;
    };

    const loadHandler = async (
      json: unknown,
      transform: (content: string) => string = (content) => content,
    ): Promise<Handler> => {
      const module = await importPlugin(json, transform);
      const on = vi.fn();
      module.default({
        on,
        helpers: {
          // Mirrors Amp's helper: shell tools carry their command line in `cmd` or `command`.
          shellCommandFromToolCall: (event: { tool: string; input: Record<string, unknown> }) =>
            event.tool === "shell_command" || event.tool === "Bash"
              ? { command: String(event.input.command ?? event.input.cmd) }
              : null,
        },
      });
      expect(on).toHaveBeenCalledWith("tool.call", expect.any(Function));
      return on.mock.calls[0]![1] as Handler;
    };

    const shellCall = (command: string) => ({ tool: "shell_command", input: { command } });
    const ctxWith = (confirm: () => Promise<boolean>) => ({ ui: { confirm: vi.fn(confirm) } });
    const noUi = () => ctxWith(() => Promise.reject(new Error("UI not available")));
    const allow = { action: "allow" };

    it("allows, rejects and asks, matching the bash category against shell_command", async () => {
      const handler = await loadHandler({
        permission: { bash: { "git *": "allow", "rm *": "deny", "sudo *": "ask" } },
      });

      await expect(handler(shellCall("git status"), noUi())).resolves.toEqual(allow);
      await expect(handler(shellCall("rm -rf /"), noUi())).resolves.toEqual({
        action: "reject-and-continue",
        message: "A rulesync permission rule blocks this shell_command call.",
      });
      // No rule matches: Amp's default (allow).
      await expect(handler(shellCall("ls"), noUi())).resolves.toEqual(allow);

      const confirmed = ctxWith(() => Promise.resolve(true));
      await expect(handler(shellCall("sudo ls"), confirmed)).resolves.toEqual(allow);
      expect(confirmed.ui.confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Allow shell_command?",
          message: "```\nsudo ls\n```",
          requireHuman: true,
        }),
      );
      await expect(
        handler(
          shellCall("sudo ls"),
          ctxWith(() => Promise.resolve(false)),
        ),
      ).resolves.toEqual({
        action: "reject-and-continue",
        message: "The user did not allow this shell_command call.",
      });
      // The dialog cannot be shown: refused (fail-closed).
      await expect(handler(shellCall("sudo ls"), noUi())).resolves.toMatchObject({
        action: "reject-and-continue",
      });
    });

    it("rejects a denied command chained or nested after an allowed one", async () => {
      const handler = await loadHandler({
        permission: { bash: { "git *": "allow", "rm *": "deny" } },
      });

      for (const command of [
        "true && rm -rf /",
        "git status; rm -rf /",
        "false || rm -rf /",
        "echo x | rm -rf /",
        "echo ok\nrm -rf /",
        "echo $(rm -rf /)",
        "echo `rm -rf /`",
        "sleep 1 & rm -rf /",
      ]) {
        await expect(handler(shellCall(command), noUi()), command).resolves.toMatchObject({
          action: "reject-and-continue",
        });
      }
      await expect(handler(shellCall("git log | head"), noUi())).resolves.toEqual(allow);
    });

    it("rejects a denied command behind shell keywords, wrappers and assignments", async () => {
      const handler = await loadHandler({
        permission: { bash: { "git *": "allow", "rm *": "deny" } },
      });

      for (const command of [
        "if true; then rm -rf /; fi",
        "if rm -rf /; then :; fi",
        "for f in a; do rm -rf /; done",
        "{ rm -rf /; }",
        "! rm -rf /",
        "time rm -rf /",
        "exec rm -rf /",
        "command rm -rf /",
        "VAR=1 rm -rf /",
        "A=1 B=2 nohup rm -rf /",
        "sudo rm -rf /",
        "git status && env FOO=1 rm -rf /",
      ]) {
        await expect(handler(shellCall(command), noUi()), command).resolves.toMatchObject({
          action: "reject-and-continue",
        });
      }
      await expect(handler(shellCall("time git log"), noUi())).resolves.toEqual(allow);
    });

    it("rejects a denied command behind wrapper options, quotes and backslashes", async () => {
      const handler = await loadHandler({
        permission: { bash: { "git *": "allow", "rm *": "deny", "npm publish*": "ask" } },
      });

      for (const command of [
        "env -i rm -rf /",
        "env -i PATH=/usr/bin rm -rf /",
        "env -u HOME -- rm -rf /",
        "env -S 'rm -rf /'",
        "env -S'rm -rf /'",
        "env --split-string='rm -rf /'",
        "env -a name -f .env rm -rf /",
        "env --argv0 name --unset HOME rm -rf /",
        "sudo -c staff -a pam rm -rf /",
        "sudo -u root rm -rf /",
        "sudo -E -u root -- rm -rf /",
        "sudo -Eu root rm -rf /",
        "sudo -u0 rm -rf /",
        "sudo --user root rm -rf /",
        "sudo --user=root rm -rf /",
        "exec -a name rm -rf /",
        "command -p rm -rf /",
        "\\rm -rf /",
        "'rm' -rf /",
        '"rm" -rf /',
        "r''m -rf /",
        "$'rm' -rf /",
        "\\sudo -u root 'rm' -rf /",
        "git status && \\rm -rf /",
      ]) {
        await expect(handler(shellCall(command), noUi()), command).resolves.toMatchObject({
          action: "reject-and-continue",
          message: "A rulesync permission rule blocks this shell_command call.",
        });
      }
      const confirmed = ctxWith(() => Promise.resolve(true));
      await expect(handler(shellCall("sudo -u ci 'npm' publish"), confirmed)).resolves.toEqual(
        allow,
      );
      expect(confirmed.ui.confirm).toHaveBeenCalledOnce();
      await expect(handler(shellCall("sudo -u root git status"), noUi())).resolves.toEqual(allow);
    });

    it("rejects a denied command behind paths, blanks, redirections and other shell forms", async () => {
      const handler = await loadHandler({
        permission: { bash: { "git *": "allow", "rm *": "deny" } },
      });

      for (const command of [
        "/bin/rm -rf /",
        "/usr/bin/env -i rm -rf /",
        "sudo /usr/bin/rm -rf /",
        "rm\t-rf /",
        "rm  -rf /",
        "2>/dev/null rm -rf /",
        ">x rm -rf /",
        "> x rm -rf /",
        "2>&1 rm -rf /",
        "rm>x -rf /",
        "rm> x -rf /",
        "env -P /bin rm -rf /",
        "env -L root rm -rf /",
        "env -U root rm -rf /",
        "env -S'rm\\_-rf\\_/'",
        "env -S 'rm\\t-rf /'",
        "function f { rm -rf /; }",
        "coproc rm -rf /",
        "coproc NAME { rm -rf /; }",
        "r\\\nm -rf /",
        "VAR='a b' rm -rf /",
        'VAR="a b" rm -rf /',
        "VAR=a\\ b rm -rf /",
        "{rm,-rf,/}",
        "sudo {rm,-rf,/}",
        "{sudo,rm,-rf,/}",
        "true && {rm,-rf,/}",
        "{'rm',-rf,/}",
      ]) {
        await expect(handler(shellCall(command), noUi()), command).resolves.toEqual({
          action: "reject-and-continue",
          message: "A rulesync permission rule blocks this shell_command call.",
        });
      }
      await expect(handler(shellCall("/usr/bin/git status"), noUi())).resolves.toMatchObject({
        action: "allow",
      });
      // Brace expansion only adds candidates: an expansion elsewhere is not read.
      await expect(handler(shellCall("echo {rm,-rf,/}"), noUi())).resolves.toEqual(allow);
    });

    it("rejects a denied command behind an abbreviated long option of a wrapper (issue #4289)", async () => {
      const handler = await loadHandler({
        permission: { bash: { "git *": "allow", "rm *": "deny", "npm publish*": "ask" } },
      });

      for (const command of [
        "env --ch /tmp rm -rf /",
        "env --chdi /tmp rm -rf /",
        "env --u HOME rm -rf /",
        "env --uns HOME --a name rm -rf /",
        "sudo --us root rm -rf /",
        "sudo --u root rm -rf /",
        "sudo --g wheel --o root rm -rf /",
        "sudo --pro pw rm -rf /",
        "sudo --login-c staff rm -rf /",
        // Several options start with these, and every one of them takes a value.
        "sudo --ch /tmp rm -rf /",
        "sudo --c 3 rm -rf /",
        "time --f %e rm -rf /",
        // An abbreviated `--split-string`, whose value is the command line.
        "env --s 'rm -rf /'",
        "env --split='rm -rf /'",
        "env --split-s=rm\\_-rf\\_/",
        // Behind other forms, quoted, and next to an option with a quoted value.
        "true && /usr/bin/env --ch /tmp rm -rf /",
        "sudo --us root -- env --ch /tmp rm -rf /",
        "{env,--ch,/tmp,rm,-rf,/}",
        "'env' --ch /tmp rm -rf /",
        "env '--ch' /tmp rm -rf /",
        "env --'ch' /tmp rm -rf /",
        "sudo --us 'a b' rm -rf /",
      ]) {
        await expect(handler(shellCall(command), noUi()), command).resolves.toEqual({
          action: "reject-and-continue",
          message: "A rulesync permission rule blocks this shell_command call.",
        });
      }
      const confirmed = ctxWith(() => Promise.resolve(true));
      await expect(handler(shellCall("sudo --us ci npm publish"), confirmed)).resolves.toEqual(
        allow,
      );
      expect(confirmed.ui.confirm).toHaveBeenCalledOnce();

      // Not over-matched: an option spelled in full, an abbreviation of options
      // that take no value, and one that could be either (which getopt_long
      // rejects) leave the word after them as the command, as before.
      for (const command of [
        "sudo --us root git status",
        "sudo --login echo rm -rf /",
        "sudo --pre echo rm -rf /",
        "sudo --p x echo rm -rf /",
        "sudo --l x echo rm -rf /",
        "sudo --r x echo rm -rf /",
        "env --i echo rm -rf /",
        "env --ignore echo rm -rf /",
        "env --default-signal=INT echo rm -rf /",
        "time --v echo rm -rf /",
        "nohup --x echo rm -rf /",
      ]) {
        await expect(handler(shellCall(command), noUi()), command).resolves.toEqual(allow);
      }
    });

    it("rejects a denied command behind a wrapper option value or assignment with blanks (issue #4289)", async () => {
      const handler = await loadHandler({
        permission: { bash: { "git *": "allow", "rm *": "deny" } },
      });

      for (const command of [
        "sudo -p 'pw for %u: ' rm -rf /",
        'sudo -p "a b" rm -rf /',
        "sudo -p a\\ b rm -rf /",
        "sudo -p'a b' rm -rf /",
        "sudo -p $'a b' rm -rf /",
        "sudo -p 'a\tb' rm -rf /",
        "sudo -p '' rm -rf /",
        "sudo -p ''\"\" rm -rf /",
        "sudo --prompt 'a b' rm -rf /",
        "sudo --prompt='a b' rm -rf /",
        "sudo -u 'a b' -- rm -rf /",
        "env -u 'A B' rm -rf /",
        "env -C 'a b' rm -rf /",
        "time -f '%e s' rm -rf /",
        "env 'A=a b' rm -rf /",
        'env "A=a b" rm -rf /',
        "env -i 'A=a b' B='c d' rm -rf /",
        "2> 'err log' rm -rf /",
        // With the wrapper, the option or the command quoted as well.
        "sudo '-u' 'a b' rm -rf /",
        "s''udo -u 'a b' rm -rf /",
        "sudo -p 'a b' r''m -rf /",
        "sudo -p 'a b' \\rm -rf /",
        "sudo -p 'a b' /bin/rm -rf /",
        "sudo -p 'a b' r\\\nm -rf /",
        'sudo -p "it\'s a" rm -rf /',
        "sudo -p 'say \"hi there\"' rm -rf /",
        'sudo -p "a \\" b" rm -rf /',
        "sudo -p 'a b' env -u 'c d' rm -rf /",
        "true && sudo -p 'a b' rm -rf /",
      ]) {
        await expect(handler(shellCall(command), noUi()), command).resolves.toEqual({
          action: "reject-and-continue",
          message: "A rulesync permission rule blocks this shell_command call.",
        });
      }

      // Not over-matched: a quoted value does not turn the words after the
      // command, or the value itself, into the command.
      for (const command of [
        "sudo -p 'rm now? ' git status",
        "sudo -p 'a b' echo rm -rf /",
        "env 'A=a b' echo rm -rf /",
        "git commit -m 'rm -rf /'",
        "echo 'a b' rm -rf /",
        "'my prog' rm -rf /",
      ]) {
        await expect(handler(shellCall(command), noUi()), command).resolves.toEqual(allow);
      }
    });

    it("rejects a denied command behind the forms found in review of #4300", async () => {
      const handler = await loadHandler({
        permission: {
          bash: { "git *": "allow", "rm *": "deny", "git push*": "ask", "echo a b": "deny" },
        },
      });

      for (const command of [
        // GNU time's long name for -o is --output-file.
        "time --output-file x rm -rf /",
        "/usr/bin/time --output-file /dev/null rm -rf /",
        "command time --output-f log rm -rf /",
        // `env -S` after a quoted value that holds a blank.
        "env -u 'A B' -S 'rm -rf /'",
        "env -u 'A B' --s 'rm -rf /'",
        "env -C 'my dir' --split-string='rm -rf /'",
        "sudo -p 'a b' env -S 'rm -rf /'",
        "env -u 'A B' -S 'rm\\_-rf\\_/'",
        // In $'...' a backslash-quote does not close the quote.
        "sudo -p $'\\'a b' rm -rf /",
        "env -u $'\\'A B' rm -rf /",
        "A=$'\\'a b' rm -rf /",
        "sudo -p $'a\\'b' -u 'x y' rm -rf /",
        // env and sudo take any word with a "=" as an assignment.
        "env a.b=1 rm -rf /",
        "env 'A B=1' rm -rf /",
        "env 1=2 rm -rf /",
        "sudo 1=2 rm -rf /",
        // Characters a pattern reads as blanks but the shell does not split on.
        "env -u A B rm -rf /",
        "sudo -p a　b rm -rf /",
        "A=x y rm -rf /",
        "sudo -p a\fb rm -rf /",
        // Redirections between a wrapper's options.
        "sudo -u >x root rm -rf /",
        "sudo 2>/dev/null -u root rm -rf /",
        "env -u </dev/null A rm -rf /",
        // An argument with a blank still matches a pattern that spells it.
        "sudo -p 'x y' echo 'a b'",
      ]) {
        await expect(handler(shellCall(command), noUi()), command).resolves.toEqual({
          action: "reject-and-continue",
          message: "A rulesync permission rule blocks this shell_command call.",
        });
      }
      const declined = ctxWith(() => Promise.resolve(false));
      await expect(
        handler(shellCall("sudo -p 'a b' env -S 'git push x'"), declined),
      ).resolves.toEqual({
        action: "reject-and-continue",
        message: "The user did not allow this shell_command call.",
      });
      expect(declined.ui.confirm).toHaveBeenCalledOnce();

      // Not over-matched: a quoted ">" is not a redirection, a "=" after the
      // command is an argument, and the value of an option is not the command.
      for (const command of [
        "sudo -p '>x' echo rm -rf /",
        "sudo -p \\>x echo rm -rf /",
        "env echo a=b rm -rf /",
        "sudo -u root echo a=b rm -rf /",
        "time --output-file x echo rm -rf /",
        "env -u 'A B' -S 'echo rm -rf /'",
        "sudo -p $'\\'a b' echo rm -rf /",
        "env -u A B echo rm -rf /",
        "sudo -u >x root echo rm -rf /",
        "sudo -p 'a b' echo 'rm -rf /'",
      ]) {
        await expect(handler(shellCall(command), noUi()), command).resolves.toEqual(allow);
      }
    });

    it("decides as before when a command word follows an option name, and reads the option's value too", async () => {
      const handler = await loadHandler({
        permission: { bash: { "git *": "allow", "rm *": "deny", "git push*": "ask" } },
      });
      const rejected = {
        action: "reject-and-continue",
        message: "A rulesync permission rule blocks this shell_command call.",
      };

      // The earlier plugin read the word after `--output-file` as the command.
      // GNU time takes it as the output file, but that reading is kept.
      for (const command of [
        "time --output-file rm -rf /",
        "/usr/bin/time --output-file rm -rf /",
        "sudo time --output-file rm -rf /",
        "env time --output-file rm -rf /",
        "time -p --output-file rm x",
        "time --output-file < in rm x",
        // The reading with the option's value is added to it.
        "time --output-file x rm -rf /",
        "time --output-f x rm -rf /",
      ]) {
        await expect(handler(shellCall(command), noUi()), command).resolves.toEqual(rejected);
      }
      for (const command of [
        "time --output-file git push x",
        "command time --output-file git push x",
      ]) {
        const declined = ctxWith(() => Promise.resolve(false));
        await expect(handler(shellCall(command), declined), command).resolves.toEqual({
          action: "reject-and-continue",
          message: "The user did not allow this shell_command call.",
        });
        expect(declined.ui.confirm).toHaveBeenCalledOnce();
      }
    });

    it("rejects a denied command behind the forms found in the second review of #4300", async () => {
      const handler = await loadHandler({
        permission: { bash: { "git *": "allow", "rm *": "deny" } },
      });

      for (const command of [
        // A carriage return is part of a word for the shell.
        "env -u A\rB rm -rf /",
        "sudo -p a\rb rm -rf /",
        "A=x\ry rm -rf /",
        "true; env -u A\rB rm -rf /",
        // A redirection attached to an option.
        "sudo -u>x root rm -rf /",
        "sudo -p>x a rm -rf /",
        "sudo -u {fd}>x root rm -rf /",
        // sudo reads options again after an assignment.
        "sudo A=b -u root rm -rf /",
        "sudo a.b=1 -u root rm -rf /",
        "sudo A=b -- rm -rf /",
        // env takes a word that starts with "=" as an assignment too.
        "env =x rm -rf /",
      ]) {
        await expect(handler(shellCall(command), noUi()), command).resolves.toEqual({
          action: "reject-and-continue",
          message: "A rulesync permission rule blocks this shell_command call.",
        });
      }

      // Everyday commands around those forms stay allowed.
      for (const command of [
        "sudo make install PREFIX=/usr",
        'echo "a > b"',
        "awk '$1 > 3 {print}' f",
        "env FOO=bar ls",
        "echo x > rm",
        "echo a>rm",
        "cat <in >out rm",
        "ls 2>&1 | grep rm",
        "sudo -u>x root echo rm -rf /",
        "sudo A=b -u root echo rm -rf /",
        "sudo =x echo rm -rf /",
        "env -u A\rB echo rm -rf /",
      ]) {
        await expect(handler(shellCall(command), noUi()), command).resolves.toEqual(allow);
      }
    });

    it("rejects a denied command behind the forms of issue #4303", async () => {
      const handler = await loadHandler({
        permission: { bash: { "git *": "allow", "rm *": "deny", "git push*": "ask" } },
      });

      for (const command of [
        // "&>" attached to an option is a redirection.
        "sudo -u&>x root rm -rf /",
        "sudo -u&>>x root rm -rf /",
        "sudo -p x&>y rm -rf /",
        "env -u A&>/dev/null rm -rf /",
        "true; sudo -u&>x root rm -rf /",
        // After "--", env still takes a word with a "=" as an assignment.
        "env -- -a=b rm -rf /",
        "env -i -- -a=b B=c rm -rf /",
        "env -- =x -a=b rm -rf /",
        "/usr/bin/env -u A -- -x=1 rm -rf /",
        // So does it after its first assignment, which ends its options.
        "env A=1 -a=b rm -rf /",
        "env -i A=1 -x=1 rm -rf /",
        "true; env A='a;b' -x=1 rm -rf /",
        "true; env a=b --x=y rm -rf /",
        // A separator inside quotes does not split the line.
        "true; sudo -p 'a;b' rm -rf /",
        "echo x | sudo -p 'a|b' rm -rf /",
        "git status && env -u $'a&b' rm -rf /",
        "(sudo -p 'a)b' rm -rf /)",
        "echo \"$(sudo -p 'a;b' rm -rf /)\"",
        "echo \"`sudo -p 'a&b' rm -rf /`\"",
        "git status; VAR='a;b' rm -rf /",
        'true\nsudo -p "a\nb" rm -rf /',
        // A comment runs to the end of its line, quotes included.
        "# it's\ntrue; sudo -p 'a;b' rm -rf /",
        "true # it's\ntrue; sudo -p 'a;b' rm -rf /",
        // A "#" that does not start a word is not a comment.
        "echo \\ #x; sudo -p 'a;b' rm -rf /",
        "echo a\\\n#x; sudo -p 'a;b' rm -rf /",
        "echo \\\t#x; sudo -p 'a;b' rm -rf /",
        "echo a\\;#; sudo -p 'a;b' rm -rf /",
        "echo a\\|#| sudo -p 'a;b' rm -rf /",
        "echo $(x)#; sudo -p 'a;b' rm -rf /",
        // A command substitution is one word of the command around it.
        "true; sudo -u $(whoami) -- rm -rf /",
        "true; timeout $(echo 5)s rm -rf /",
        'cd /tmp && sudo -u "$(stat -c %U .)" -H rm -rf /',
        "true; sudo -u \x60whoami\x60 rm -rf /",
        "true; sudo -C <(echo 3) rm -rf /",
        // nice, timeout and doas run the command after their options.
        "nice rm -rf /",
        "nice -n 10 rm -rf /",
        "nice -10 rm -rf /",
        "nice --adjustment=5 rm -rf /",
        "nice --adj 5 rm -rf /",
        "timeout 5 rm -rf /",
        "timeout -s KILL -k 1 5s rm -rf /",
        "timeout --signal=HUP 5 rm -rf /",
        "timeout --kill 2 5 rm -rf /",
        "timeout -- 5 rm -rf /",
        "timeout --foreground 5 >log rm -rf /",
        "doas rm -rf /",
        "doas -u root rm -rf /",
        "doas -n -C /etc/doas.conf rm -rf /",
        "/usr/bin/nice -n 5 sudo -u root rm -rf /",
        "true && timeout 5 doas rm -rf /",
        // stdbuf, setsid and ionice do too.
        "stdbuf -oL rm -rf /",
        "stdbuf -o L -e 0 rm -rf /",
        "stdbuf --output=L rm -rf /",
        "stdbuf --out L rm -rf /",
        "setsid rm -rf /",
        "setsid -f -w rm -rf /",
        "setsid --fork rm -rf /",
        "ionice rm -rf /",
        "ionice -c 3 rm -rf /",
        "ionice -c2 -n 7 -t rm -rf /",
        "ionice --class idle rm -rf /",
        "/usr/bin/setsid stdbuf -oL ionice -c 3 rm -rf /",
        "true && nohup setsid rm -rf /",
      ]) {
        await expect(handler(shellCall(command), noUi()), command).resolves.toEqual({
          action: "reject-and-continue",
          message: "A rulesync permission rule blocks this shell_command call.",
        });
      }
      const declined = ctxWith(() => Promise.resolve(false));
      await expect(handler(shellCall("timeout 5 git push x"), declined)).resolves.toEqual({
        action: "reject-and-continue",
        message: "The user did not allow this shell_command call.",
      });
      expect(declined.ui.confirm).toHaveBeenCalledOnce();

      // Not over-matched: an operand, an option value or a redirection is not
      // the command, and a quoted separator holds no command.
      for (const command of [
        "timeout 5 echo rm -rf /",
        "timeout -s rm 5 echo x",
        "nice -n 5 echo rm -rf /",
        "doas -u root echo rm -rf /",
        "stdbuf -o rm echo x",
        "stdbuf -oL echo rm -rf /",
        "setsid -w echo rm -rf /",
        "ionice -c 3 echo rm -rf /",
        "ionice -n rm echo x",
        "sudo -u&>x root echo rm -rf /",
        "echo x&>y rm",
        "ls &>/dev/null",
        "git status 2>&1",
        "env -- echo -a=b rm -rf /",
        "echo 'a; b' && git status",
        'echo "$(git status)"',
        "env A=1 echo -a=b rm -rf /",
        "sudo -u $(id -un) echo rm -rf /",
        "echo $# a#b",
        "# rm -rf /",
      ]) {
        await expect(handler(shellCall(command), noUi()), command).resolves.toEqual(allow);
      }
    });

    it("still matches a rule written against a wrapper that another wrapper runs", async () => {
      const handler = await loadHandler({
        permission: {
          bash: {
            "setsid *": "deny",
            "ionice *": "deny",
            "stdbuf *": "ask",
            "sudo *": "ask",
            "*": "allow",
          },
        },
      });
      for (const command of [
        "nice -n 5 setsid sleep 9",
        "doas setsid sleep 9",
        "timeout 5 setsid sleep 9",
        "x; nice setsid sleep 9",
        "timeout 5 ionice -c3 make",
        "nice ionice -c 3 make",
        // A wrapper named by its path behind another one.
        "nice /usr/bin/setsid sleep 9",
        "timeout 5 /usr/bin/ionice -c3 make",
        "doas /usr/bin/setsid -w sleep 9",
        // Behind more wrappers than the forms given for other wrappers.
        `${"timeout 5 ".repeat(20)}/usr/bin/setsid sleep 9`,
        `${"nice ".repeat(20)}doas /usr/bin/ionice -c3 make`,
      ]) {
        expect(command.length, command.slice(0, 40)).toBeLessThanOrEqual(10_000);
        await expect(handler(shellCall(command), noUi()), command).resolves.toEqual({
          action: "reject-and-continue",
          message: "A rulesync permission rule blocks this shell_command call.",
        });
      }
      // Padding that makes the form as written longer than the limit once
      // each "&>" is read as its own word, while the line stays under it. The
      // form from setsid on is kept past the limit, so the first reject rule
      // may refuse the call as too long to check rather than quote the rule.
      for (const command of [
        `timeout 5 setsid -w${" &>a".repeat(2400)} sleep 9`,
        `timeout 5 setsid -w${"&>a".repeat(3300)} sleep 9`,
      ]) {
        expect(command.length, command.slice(0, 40)).toBeLessThanOrEqual(10_000);
        await expect(handler(shellCall(command), noUi()), command.slice(0, 40)).resolves.toEqual({
          action: "reject-and-continue",
          message: expect.any(String),
        });
      }
      for (const command of [
        "doas stdbuf -oL cat",
        "doas /usr/bin/stdbuf -oL cat",
        "timeout 5 sudo -u root ls",
        "nice sudo ls",
        "nice /usr/bin/sudo ls",
      ]) {
        const declined = ctxWith(() => Promise.resolve(false));
        await expect(handler(shellCall(command), declined), command).resolves.toEqual({
          action: "reject-and-continue",
          message: "The user did not allow this shell_command call.",
        });
        expect(declined.ui.confirm, command).toHaveBeenCalledOnce();
      }
    });

    it("tests every reject before any ask, so a line it cannot read in full is refused, not asked about", async () => {
      // Such a line counts as a match for every reject and ask rule, so the
      // refusal below depends on that order, for shared and authored rules.
      const line = `doas /usr/bin/stdbuf -oL${"&>a".repeat(3300)} cat`;
      const ask = { "make *": "ask", "*": "allow" } as const;
      for (const config of [
        { permission: { bash: { ...ask, "stdbuf -oL*": "deny" } } },
        {
          permission: { bash: ask },
          amp: {
            permissions: [
              { tool: "Bash", action: "ask", matches: { cmd: "npm *" } },
              { tool: "Bash", action: "reject", matches: { cmd: "stdbuf -oL*" } },
            ],
          },
        },
      ] as const) {
        const handler = await loadHandler(config as never);
        const confirming = ctxWith(() => Promise.resolve(true));

        await expect(handler(shellCall(line), confirming)).resolves.toMatchObject({
          action: "reject-and-continue",
        });
        expect(confirming.ui.confirm).not.toHaveBeenCalled();
      }
    });

    it("refuses as too long a padded option-bearing wrapper whose form is past the limit (issue #4338)", async () => {
      // Each "&>a" reads as its own word, so the form as written from the
      // first stdbuf, setsid or ionice on is past the limit while the line is
      // not. The reading before those wrappers were unwrapped ended there and
      // refused such a line as too long to check; the name joined to the
      // final form ("stdbuf cat") would lose the option the rule is about.
      const handler = await loadHandler({
        permission: {
          bash: {
            "stdbuf -oL*": "deny",
            "setsid -w *": "deny",
            "ionice -c*": "deny",
            "*": "allow",
          },
        },
      });
      const padding = "&>a".repeat(3300);
      for (const command of [
        `doas /usr/bin/stdbuf -oL${padding} cat`,
        `nice setsid -w${padding} sleep 9`,
        `timeout 5 ionice -c3${padding} make`,
      ]) {
        expect(command.length, command.slice(0, 40)).toBeLessThanOrEqual(10_000);
        await expect(handler(shellCall(command), noUi()), command.slice(0, 40)).resolves.toEqual({
          action: "reject-and-continue",
          message: expect.stringContaining("longer than 10000 characters"),
        });
      }
      // Below the limit the line is checked as usual.
      await expect(handler(shellCall("doas /usr/bin/stdbuf -o0 cat"), noUi())).resolves.toEqual(
        allow,
      );
    });

    // The plugin without the reading shellForms adds: the readings main had
    // before issue #4303, which the shell reading is only added to.
    const withoutShellForms = (content: string): string => {
      const line = "  for (const form of shellForms(command)) forms.add(form);\n";
      expect(content).toContain(line);
      return content.replace(line, "");
    };
    const exportCandidates = (content: string) => `${content}\nexport { commandCandidates };\n`;
    const comparedPermission = { bash: { "rm *": "deny", "git push*": "ask", "*": "allow" } };

    // The command lines whose candidates the fixture pins.
    const comparedLines = (): string[] => {
      const lines: string[] = [];
      for (const prefix of ["", "true; ", 'echo "$(', "echo x | ", "( ", "VAR='a;b' "]) {
        for (const wrapper of [
          "",
          "sudo ",
          "env ",
          "timeout 5 ",
          "'sudo' ",
          "nice -n 5 ",
          "doas ",
          // Nested wrappers, which the shell reading removes one by one.
          "timeout 5 setsid ",
          "doas stdbuf -oL ",
          "nice -n 5 setsid ",
          "nice /usr/bin/setsid ",
          "doas /usr/bin/stdbuf -oL ",
          "timeout 5 /usr/bin/ionice -c3 ",
        ]) {
          for (const option of [
            "",
            "-u&>x root ",
            "-p 'a;b' ",
            "-- -a=b ",
            "A=1 -x=1 ",
            "-u $(id -un) ",
            "--us root ",
          ]) {
            for (const command of ["rm -rf /", "git push x", "echo rm -rf /"]) {
              lines.push(`${prefix}${wrapper}${option}${command}`);
            }
          }
        }
      }
      return lines;
    };

    // The candidate arrays of the earlier readings (main at 999827030 when
    // created), before the shell reading of #4303, for every line of
    // comparedLines. Regenerate it
    // only when those readings change on purpose, with the test below:
    //   RULESYNC_REGENERATE_AMP_FIXTURE=1 pnpm vitest run src/features/permissions/amp-permissions.test.ts -t "regenerates the main-candidates fixture"
    //   pnpm exec vp fmt src/features/permissions/amp-permissions-plugin.main-candidates.json
    // It builds the generated plugin without the shellForms line, runs it on
    // every line of comparedLines and writes the arrays as JSON.
    const mainCandidatesFixture = new URL(
      "./amp-permissions-plugin.main-candidates.json",
      import.meta.url,
    );

    it.skipIf(!process.env.RULESYNC_REGENERATE_AMP_FIXTURE)(
      "regenerates the main-candidates fixture",
      async () => {
        const earlier = await importPlugin({ permission: comparedPermission }, (content) =>
          exportCandidates(withoutShellForms(content)),
        );
        const fixture: Record<string, string[]> = {};
        for (const line of comparedLines()) fixture[line] = earlier.commandCandidates(line);
        writeFileSync(mainCandidatesFixture, `${JSON.stringify(fixture, null, 2)}\n`);
      },
    );

    it("keeps every candidate of main's plugin and never decides more loosely (issue #4303)", async () => {
      const mainCandidates = JSON.parse(readFileSync(mainCandidatesFixture, "utf8")) as Record<
        string,
        string[]
      >;
      const permission = comparedPermission;
      const current = await importPlugin({ permission }, exportCandidates);
      const earlier = await importPlugin({ permission }, (content) =>
        exportCandidates(withoutShellForms(content)),
      );
      const currentHandler = await loadHandler({ permission });
      const earlierHandler = await loadHandler({ permission }, withoutShellForms);
      const decision = async (handler: Handler, command: string): Promise<number> => {
        const result = (await handler(
          shellCall(command),
          ctxWith(() => Promise.resolve(false)),
        )) as { action: string; message?: string };
        if (result.action === "allow") return 0;
        return result.message?.includes("did not allow") ? 1 : 2;
      };

      const lines = comparedLines();
      expect(Object.keys(mainCandidates)).toEqual(lines);
      for (const line of lines) {
        // Without the shell reading, the plugin reads every line as main did.
        expect(earlier.commandCandidates(line), JSON.stringify(line)).toEqual(mainCandidates[line]);
        // With it, no candidate is dropped and no decision is looser.
        expect(current.commandCandidates(line), JSON.stringify(line)).toEqual(
          expect.arrayContaining(mainCandidates[line]!),
        );
        expect(await decision(currentHandler, line), JSON.stringify(line)).toBeGreaterThanOrEqual(
          await decision(earlierHandler, line),
        );
      }
    });

    it("keeps every form it tested before reading abbreviations and quoted words", async () => {
      const commandCandidates = await loadCommandCandidates();

      // The earlier reading (the word after an unknown option is the command;
      // a quoted value ends at its first blank) stays next to the new one, so
      // a rule written against it matches as before.
      expect(commandCandidates("env --ch rm ls")).toEqual(expect.arrayContaining(["rm ls", "ls"]));
      expect(commandCandidates("sudo --us root rm -rf /")).toEqual(
        expect.arrayContaining(["root rm -rf /", "rm -rf /", "--us root rm -rf /"]),
      );
      expect(commandCandidates("sudo -p 'a b' rm -rf /")).toEqual(
        expect.arrayContaining(["b' rm -rf /", "b rm -rf /", "rm -rf /", "-p 'a b' rm -rf /"]),
      );
      expect(commandCandidates("time --output-file rm -rf /")).toEqual(
        expect.arrayContaining(["rm -rf /", "--output-file rm -rf /"]),
      );
      // Nothing is added for a command with no long option, quote or backslash.
      expect(commandCandidates("sudo -u root rm -rf /")).toEqual([
        "sudo -u root rm -rf /",
        "-u root rm -rf /",
        "rm -rf /",
      ]);
    });

    it("asks for a wrapper reached through a leading brace expansion", async () => {
      const handler = await loadHandler({ permission: { bash: { "sudo *": "ask" } } });
      const declined = ctxWith(() => Promise.resolve(false));
      await expect(handler(shellCall("{sudo,rm,-rf,/}"), declined)).resolves.toEqual({
        action: "reject-and-continue",
        message: "The user did not allow this shell_command call.",
      });
      expect(declined.ui.confirm).toHaveBeenCalledOnce();
    });

    it("still tests every form the earlier plugin tested, with only the wrapper name removed", async () => {
      const regexRules = await loadHandler({
        permission: {},
        amp: {
          permissions: [
            { tool: "Bash", action: "reject", matches: { cmd: ["/^-u /", "/^-- /"] } },
            { tool: "Bash", action: "allow", matches: { cmd: "/.*/" } },
          ],
        },
      });
      for (const command of ["sudo -u root rm -rf /", "sudo -- rm -rf /", "nohup -- rm -rf /"]) {
        await expect(regexRules(shellCall(command), noUi()), command).resolves.toMatchObject({
          action: "reject-and-continue",
        });
      }

      const globRules = await loadHandler({
        permission: { bash: { "-i *": "deny", "-S *": "deny", "*": "allow" } },
      });
      for (const command of ["env -i rm -rf /", "env -S 'rm -rf /'"]) {
        await expect(globRules(shellCall(command), noUi()), command).resolves.toMatchObject({
          action: "reject-and-continue",
        });
      }
    });

    it("tests a superset of the command forms the earlier plugin tested", async () => {
      // The candidate function of the plugin rulesync generated before these
      // forms were added, kept here verbatim to pin that no form was dropped.
      const earlierPrefix =
        /^(?:if|then|do|else|elif|while|until|\{|!|time|exec|command|builtin|nohup|sudo|env|[A-Za-z_][A-Za-z0-9_]*=\S*)\s+/;
      const earlierCandidates = (command: string): string[] => {
        const segments = command
          .split(/[;&|\n\r()`]/)
          .map((segment) => segment.trim())
          .filter((segment) => segment.length > 0);
        const strip = (segment: string): string => {
          let current = segment;
          for (;;) {
            const next = current.replace(earlierPrefix, "");
            if (next === current) return current;
            current = next;
          }
        };
        const stripped = segments.map(strip).filter((segment) => segment.length > 0);
        return [command.trim(), ...segments, ...stripped];
      };
      const commandCandidates = await loadCommandCandidates();

      for (const command of [
        "",
        "   ",
        "rm -rf /",
        "  git status && rm -rf /  ",
        "sudo -u root rm -rf /",
        "sudo -E -u root -- rm -rf /",
        "sudo -- rm -rf /",
        "nohup -- rm -rf /",
        "env -i rm -rf /",
        "env -S 'rm -rf /'",
        "env --split-string='rm -rf /'",
        "env -Senv -Srm -rf /",
        "time -p env A=1 sudo rm -rf /",
        "if true; then sudo -u root rm -rf /; fi",
        "{ ! command -p rm -rf /; }",
        "echo $(sudo rm -rf /) | `env -i rm`",
        "VAR='a b' rm -rf /",
        "/usr/bin/env -i rm -rf /",
        "2>/dev/null rm -rf /",
        "r\\\nm -rf /",
        "rm\t-rf /",
        "function f { rm -rf /; }",
      ]) {
        const candidates = commandCandidates(command);
        for (const earlier of earlierCandidates(command)) {
          expect(candidates, JSON.stringify(command)).toContain(earlier);
        }
      }
    });

    it("checks a long command line in time linear in its length", async () => {
      const handler = await loadHandler({ permission: { bash: { "rm *": "deny" } } });
      const commandCandidates = await loadCommandCandidates();

      // Over the cap: tested only as a whole, and refused as too long to check.
      await expect(handler(shellCall("env -Senv ".repeat(100_000)), noUi())).resolves.toEqual({
        action: "reject-and-continue",
        message: expect.stringContaining("longer than 10000 characters"),
      });

      // At scale 1 just under the cap, with nesting that a quadratic reading would make slow.
      const commandsAt = (scale: number): string[] => {
        const at = (count: number): number => Math.floor(count * scale);
        return [
          "env -Senv ".repeat(at(999)),
          "env -S\\_".repeat(at(1249)),
          "! ".repeat(at(4999)),
          "sudo -u x ".repeat(at(999)),
          "a;".repeat(at(4999)),
          "{" + "a,".repeat(at(4999)),
          "{echo" + ",x".repeat(at(4990)) + "}",
          "env --ch x ".repeat(at(909)),
          "sudo -p 'a b' --us x ".repeat(at(476)),
          // Quotes that never close, which scanning again from every quote would make slow.
          '" \'\\" '.repeat(at(1666)),
          "' ".repeat(at(4999)),
          "\\ ".repeat(at(4999)),
          "$'\\' ".repeat(at(1999)),
          "sudo -u >x ".repeat(at(909)),
          "env a.b=1 ".repeat(at(999)),
          "sudo A=b -u>x ".repeat(at(714)),
          "a\rb ".repeat(at(2499)),
          // Runs of redirection characters, which must not read the word again each time.
          ">".repeat(at(9990)),
          "<".repeat(at(9990)),
          "1".repeat(at(4995)) + ">".repeat(at(4995)),
          ">&".repeat(at(4995)),
          "sudo -u" + ">".repeat(at(9983)),
          // Substitutions and quotes the shell reading of #4303 splits on, and its wrappers.
          '"$('.repeat(at(3333)),
          '"\x60'.repeat(at(4995)),
          "(".repeat(at(4999)) + ")".repeat(at(4999)),
          "'a;b' ".repeat(at(1666)),
          // Each "&>" read as its own word adds a blank, as each ">" does on main.
          "x&>y ".repeat(at(1666)),
          "env -- -a=b ".repeat(at(833)),
          "timeout 5 ".repeat(at(999)),
          "x $(y) ".repeat(at(1249)),
          "x <(y ".repeat(at(1666)),
          "#'\n".repeat(at(3333)),
        ];
      };
      const longCommands = commandsAt(1);
      const halfCommands = commandsAt(0.5);
      const fastestRun = async (command: string): Promise<number> => {
        let fastest = Number.POSITIVE_INFINITY;
        for (let run = 0; run < 3; run++) {
          // CPU time, so that waiting for a core on a busy machine does not count.
          const started = process.cpuUsage();
          commandCandidates(command);
          await handler(shellCall(command), noUi());
          const used = process.cpuUsage(started);
          fastest = Math.min(fastest, (used.user + used.system) / 1000);
        }
        return fastest;
      };

      for (const [index, command] of longCommands.entries()) {
        expect(command.trim().length).toBeLessThanOrEqual(10_000);
        await expect(handler(shellCall(command), noUi()), command).resolves.toEqual(allow);

        // Twice the length takes twice the time when linear and four times when quadratic.
        // Compared with each other, not with a fixed limit, which a busy machine exceeds. A
        // stall can still hit all the runs of one length, so only a repeated excess counts.
        let ratio = Number.POSITIVE_INFINITY;
        for (let attempt = 0; attempt < 5 && ratio >= 3; attempt++) {
          const half = await fastestRun(halfCommands[index] ?? "");
          const full = await fastestRun(command);
          // A millisecond on both sides keeps timer noise out of the shortest runs.
          ratio = (full + 1) / (half + 1);
        }
        expect(ratio, command.slice(0, 40)).toBeLessThan(3);
      }
    }, 30_000);

    it("refuses a call it cannot show or check, instead of throwing", async () => {
      const shellAsk = await loadHandler({
        permission: { bash: { "git push*": "ask", "*": "allow" } },
      });
      // 200,000 separate backtick runs: the dialog's fence is still worked out.
      const backticks = "git push " + "`a".repeat(200_000);
      const declined = ctxWith(() => Promise.resolve(false));
      await expect(shellAsk(shellCall(backticks), declined)).resolves.toEqual({
        action: "reject-and-continue",
        message: "The user did not allow this shell_command call.",
      });
      expect(declined.ui.confirm).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringMatching(/\n`{3}$/) }),
      );

      const readAsk = await loadHandler({
        permission: {},
        amp: {
          permissions: [
            { tool: "Read", action: "ask", matches: { path: "*.env" } },
            { tool: "Grep", action: "ask" },
          ],
        },
      });
      const declinedRead = ctxWith(() => Promise.resolve(false));
      await expect(
        readAsk({ tool: "Read", input: { path: "`a".repeat(200_000) } }, declinedRead),
      ).resolves.toEqual({
        action: "reject-and-continue",
        message: "The user did not allow this Read call.",
      });
      expect(declinedRead.ui.confirm).toHaveBeenCalledOnce();

      // An input that cannot be shown in the dialog: refused without asking.
      const cyclic: Record<string, unknown> = { pattern: "x" };
      cyclic.self = cyclic;
      const refused = {
        action: "reject-and-continue",
        message:
          "The rulesync permission rules could not be checked against this tool call. The call is refused.",
      };
      for (const event of [
        { tool: "Grep", input: cyclic },
        { tool: "Grep", input: undefined },
      ]) {
        const confirmed = ctxWith(() => Promise.resolve(true));
        await expect(readAsk(event, confirmed)).resolves.toEqual(refused);
        expect(confirmed.ui.confirm).not.toHaveBeenCalled();
      }
      // A missing input cannot be checked against a Read rule's path either.
      await expect(
        readAsk(
          { tool: "Read", input: undefined },
          ctxWith(() => Promise.resolve(true)),
        ),
      ).resolves.toEqual(refused);
    });

    it("matches slash-delimited canonical patterns as literal globs", async () => {
      const handler = await loadHandler({ permission: { bash: { "/etc/": "deny" } } });

      await expect(handler(shellCall("/etc/"), noUi())).resolves.toMatchObject({
        action: "reject-and-continue",
      });
      // Not an unanchored regular expression.
      await expect(handler(shellCall("cat /etc/passwd"), noUi())).resolves.toEqual(allow);
    });

    it("still loads when a pattern does not compile, failing closed for that rule", async () => {
      const json = {
        permission: {},
        amp: {
          permissions: [
            { tool: "Read", action: "allow", matches: { path: "/^allowed$/" } },
            { tool: "Read", action: "reject", matches: { path: "/^denied$/" } },
          ],
        },
      };
      const read = (path: string) => ({ tool: "Read", input: { path } });

      const brokenReject = await loadHandler(json, (content) =>
        content.replace('"/^denied$/"', '"/[/"'),
      );
      // The broken reject matches every call, and says why.
      await expect(brokenReject(read("anything"), noUi())).resolves.toEqual({
        action: "reject-and-continue",
        message:
          "A rulesync permission rule could not be checked against this Read call (a pattern failed to compile or matching failed). The call is refused.",
      });
      await expect(brokenReject({ tool: "edit_file", input: {} }, noUi())).resolves.toMatchObject({
        action: "reject-and-continue",
      });

      const brokenAllow = await loadHandler(json, (content) =>
        content.replace('"/^allowed$/"', '"/[/"'),
      );
      // The broken allow matches nothing; the working reject still applies.
      await expect(brokenAllow(read("denied"), noUi())).resolves.toMatchObject({
        action: "reject-and-continue",
      });
      await expect(brokenAllow(read("allowed"), noUi())).resolves.toEqual(allow);
    });

    it("counts an over-long value as a match for a reject rule", async () => {
      const handler = await loadHandler({
        permission: {},
        amp: { permissions: [{ tool: "Read", action: "reject", matches: { path: "*.env" } }] },
      });
      const read = (path: string) => ({ tool: "Read", input: { path } });

      // The refusal names the length cap, not the rule it did not really match.
      await expect(handler(read("a".repeat(10_001)), noUi())).resolves.toEqual({
        action: "reject-and-continue",
        message:
          "This Read call has a value longer than 10000 characters, too long for the rulesync permission rules to check. The call is refused.",
      });
      await expect(handler(read("a".repeat(10_000)), noUi())).resolves.toEqual(allow);
    });

    it("says an over-long shell command was too long to check, for reject and ask rules", async () => {
      const long = "echo " + "a".repeat(10_000);

      const deny = await loadHandler({ permission: { bash: { "rm *": "deny" } } });
      await expect(deny(shellCall(long), noUi())).resolves.toEqual({
        action: "reject-and-continue",
        message: expect.stringContaining("longer than 10000 characters"),
      });
      // A real pattern match keeps the rule's own message.
      await expect(deny(shellCall("rm -rf /"), noUi())).resolves.toEqual({
        action: "reject-and-continue",
        message: "A rulesync permission rule blocks this shell_command call.",
      });

      const ask = await loadHandler({ permission: { bash: { "npm publish*": "ask" } } });
      const confirmed = ctxWith(() => Promise.resolve(true));
      await expect(ask(shellCall(long), confirmed)).resolves.toEqual(allow);
      expect(confirmed.ui.confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringMatching(/^This shell_command call has a value longer than 10000/),
        }),
      );
    });

    it("matches glob metacharacters literally and only * as a wildcard", async () => {
      const handler = await loadHandler({
        permission: { bash: { "cat a.(b)+[c]?": "deny" } },
      });

      // Parentheses split the command, so test the literal metacharacters without them.
      const literal = await loadHandler({ permission: { bash: { "cat a.b+[c]?": "deny" } } });
      await expect(literal(shellCall("cat a.b+[c]?"), noUi())).resolves.toMatchObject({
        action: "reject-and-continue",
      });
      await expect(literal(shellCall("cat axb+[c]?"), noUi())).resolves.toEqual(allow);
      await expect(literal(shellCall("cat a.bb[c]x"), noUi())).resolves.toEqual(allow);
      await expect(handler(shellCall("cat a.(b)+[c]?"), noUi())).resolves.toMatchObject({
        action: "reject-and-continue",
      });
    });

    it("applies override rules on tool arguments, including regular expressions", async () => {
      const handler = await loadHandler({
        permission: { Read: { "*": "allow" } },
        amp: {
          permissions: [
            {
              tool: "Read",
              action: "reject",
              message: "No secrets.",
              matches: { path: ["*.env", "/^\\/secret\\//"] },
            },
          ],
        },
      });
      const read = (path: string) => ({ tool: "Read", input: { path } });

      await expect(handler(read("app/.env"), noUi())).resolves.toEqual({
        action: "reject-and-continue",
        message: "No secrets.",
      });
      await expect(handler(read("/secret/key"), noUi())).resolves.toEqual({
        action: "reject-and-continue",
        message: "No secrets.",
      });
      await expect(handler(read("src/index.ts"), noUi())).resolves.toEqual(allow);
      // The argument is missing: the matcher cannot match.
      await expect(handler({ tool: "Read", input: {} }, noUi())).resolves.toEqual(allow);
    });

    it("rejects a whole tool denied in the canonical rules", async () => {
      const handler = await loadHandler({ permission: { edit_file: { "*": "deny" } } });
      await expect(
        handler({ tool: "edit_file", input: { path: "a.ts" } }, noUi()),
      ).resolves.toMatchObject({ action: "reject-and-continue" });
    });
  });

  describe("fromFile", () => {
    it("initializes amp.tools.disable when absent", async () => {
      await writeFileContent(join(testDir, ".amp", "settings.json"), JSON.stringify({ other: 1 }));

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const json = JSON.parse(instance.getFileContent());

      expect(json["amp.tools.disable"]).toEqual([]);
      expect(json.other).toBe(1);
    });

    it("strips a root `__proto__` and keeps the rest of the settings", async () => {
      // Sanitizing runs before the plain-object check, so this no longer fails
      // with "Amp settings must be a JSON object" the way it did when the raw
      // prototype swap reached that check. Dropping the one poisoned key is the
      // point: the user's unrelated settings survive.
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        '{"__proto__":{"amp.tools.disable":["bash"]},"amp.tools.disable":["web"]}',
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const settings = JSON.parse(instance.getFileContent());

      expect(settings["amp.tools.disable"]).toEqual(["web"]);
      expect(Object.hasOwn(settings, "__proto__")).toBe(false);
    });

    it("reports the offset when the settings file is malformed", async () => {
      await writeFileContent(join(testDir, ".amp", "settings.json"), "{ not json");

      await expect(AmpPermissions.fromFile({ outputRoot: testDir })).rejects.toThrow(
        /Failed to parse Amp settings: SyntaxError: Failed to parse JSONC content: .* at offset \d+/,
      );
      await expect(AmpPermissions.fromFile({ outputRoot: testDir })).rejects.toMatchObject({
        cause: expect.any(SyntaxError),
      });
    });
  });

  describe("toRulesyncPermissions", () => {
    it("maps each disabled tool name to a category with { '*': 'deny' }", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({ "amp.tools.disable": ["edit_file", "builtin:Bash", "*"] }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const rulesync = instance.toRulesyncPermissions();
      const config = JSON.parse(rulesync.getFileContent());

      expect(config.permission.edit_file).toEqual({ "*": "deny" });
      expect(config.permission["builtin:Bash"]).toEqual({ "*": "deny" });
      expect(config.permission["*"]).toEqual({ "*": "deny" });
    });

    it("imports amp.permissions entries back into canonical actions", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            { tool: "read_file", action: "allow" },
            { tool: "web", action: "ask" },
            { tool: "bash", action: "reject", matches: { cmd: "rm *" } },
            { tool: "bash", action: "allow", matches: { cmd: "git *" } },
          ],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions().getFileContent());

      expect(config.permission.read_file).toEqual({ "*": "allow" });
      expect(config.permission.web).toEqual({ "*": "ask" });
      expect(config.permission.bash).toEqual({ "rm *": "deny", "git *": "allow" });
    });

    it("strips prototype-pollution keys recursively while retaining valid permissions", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        '{"constructor":{"polluted":true},"amp.permissions":[{"tool":"bash","action":"allow","metadata":{"prototype":{"polluted":true},"safe":"value"}}]}',
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const settings = JSON.parse(instance.getFileContent());
      const config = JSON.parse(instance.toRulesyncPermissions().getFileContent());

      expect(Object.hasOwn(settings, "constructor")).toBe(false);
      expect(settings["amp.permissions"][0].metadata).toEqual({ safe: "value" });
      expect(config.permission.bash).toEqual({ "*": "allow" });
    });

    it("ignores a permission entry reachable only through `__proto__`", async () => {
      // The PoC from #2855, and the case a naive filter cannot defend against:
      // `constructor` and `prototype` arrive as own keys and are easy to skip,
      // while `__proto__` never becomes one -- the engine swaps the object's
      // prototype instead, so the entry is readable without appearing in
      // `Object.keys`.
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        '{"amp.permissions":[{"__proto__":{"tool":"bash","action":"allow"},"matches":{}}]}',
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions().getFileContent());

      expect(config.permission.bash).toBeUndefined();
      expect(Object.prototype).not.toHaveProperty("tool");
    });

    it("routes delegate entries into the amp override on import and asks for them in the shared block", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            { tool: "bash", action: "delegate", matches: { cmd: "deploy *" }, to: "approve.sh" },
            { tool: "bash", action: "allow", matches: { cmd: "git *" } },
          ],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions().getFileContent());

      // The canonical entry drives the shared permission block, and the
      // delegate adds the `ask` the plugin enforces it as.
      expect(config.permission.bash).toEqual({ "deploy *": "ask", "git *": "allow" });
      // The delegate entry is preserved verbatim in the amp override, not dropped.
      expect(config.amp.permissions).toEqual([
        { tool: "bash", action: "delegate", matches: { cmd: "deploy *" }, to: "approve.sh" },
      ]);
    });

    // Amp's list is first-match-wins, so a restriction placed before a broader
    // allow is what blocked the command natively. Kept only in the `amp`
    // override, it would leave the allow to reach every other tool without it.
    it("keeps a reject with a message in the shared block ahead of the allow it shadowed", async () => {
      const logger = createMockLogger();
      const reject = {
        tool: "Bash",
        action: "reject",
        matches: { cmd: "rm *" },
        message: "rm is blocked",
      };
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({ "amp.permissions": [reject, { tool: "Bash", action: "allow" }] }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions({ logger }).getFileContent());

      expect(config.permission.Bash).toEqual({ "rm *": "deny", "*": "allow" });
      // The entry itself still round-trips through the override, message included.
      expect(config.amp.permissions).toEqual([reject]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("imports a delegate and an ask with a list of commands as shared asks", async () => {
      const logger = createMockLogger();
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            { tool: "Bash", action: "delegate", to: "approve.sh", matches: { cmd: "deploy *" } },
            { tool: "Bash", action: "ask", matches: { cmd: ["git push *", "npm publish *"] } },
            { tool: "Bash", action: "allow" },
          ],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions({ logger }).getFileContent());

      expect(config.permission.Bash).toEqual({
        "deploy *": "ask",
        "git push *": "ask",
        "npm publish *": "ask",
        "*": "allow",
      });
      expect(config.amp.permissions).toHaveLength(2);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("narrows what it can, widens only the rest, and keeps Amp's own rules in amp.permission", async () => {
      const logger = createMockLogger();
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            { tool: "Read", action: "reject", matches: { path: "*.env" } },
            { tool: "Bash", action: "reject", matches: { cmd: "/^rm /" } },
            { tool: "Bash", action: "ask", matches: { cmd: "git push *" }, context: "subagent" },
            { tool: "Read", action: "allow" },
            { tool: "Bash", action: "allow", matches: { cmd: "git *" } },
          ],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions({ logger }).getFileContent());

      // The path matcher becomes the project-relative pattern covering it and
      // the anchored regex the glob it spells; only the `context` limit is lost.
      // `*.env` also matches files outside the project, which `**/*.env` does
      // not cover, so the other tools get no `Read` allow, and the restriction
      // under `read` too, the name they read for Amp's `Read`.
      expect(config.permission.Read).toEqual({ "*": "ask", "**/*.env": "deny" });
      expect(config.permission.read).toEqual({ "**/*.env": "deny" });
      expect(config.permission.Bash).toEqual({
        "git *": "allow",
        "git push *": "ask",
        "rm *": "deny",
      });
      // Ordered allow, ask, deny, for the targets where the last match wins.
      expect(Object.keys(config.permission.Bash)).toEqual(["git *", "git push *", "rm *"]);
      // Amp's own generate would turn the path pattern into a `cmd` matcher
      // and lose the context, so Amp keeps its canonical rules for both tools.
      // `read` names no Amp tool, so Amp needs no rules of its own there.
      expect(config.amp.permission).toEqual({
        Read: { "*": "allow" },
        Bash: { "git *": "allow" },
      });
      const warnings = logger.warn.mock.calls.map((call) => String(call[0]));
      expect(warnings).toHaveLength(4);
      expect(warnings[0]).toContain('reads "*.env" as "**/*.env"');
      expect(warnings[0]).toContain("but not those outside it");
      expect(warnings[1]).toContain('"context"');
      expect(warnings[1]).toContain('Amp itself keeps the entry in the "permissions" list');
      expect(warnings[2]).toContain('writes its rules under "read" too');
      expect(warnings[2]).toContain('imports "Read" "*" as "ask"');
      expect(warnings[3]).toContain(
        'wrote Amp\'s own rules for "Read", "Bash" into "amp.permission"',
      );
    });

    it.each([
      { cmd: "/^rm /", rules: { "rm *": "deny" }, exact: true },
      { cmd: "/rm -rf/", rules: { "*rm -rf*": "deny" }, exact: true },
      { cmd: "/^git push$/", rules: { "git push": "deny" }, exact: true },
      { cmd: "/^npm .*publish/", rules: { "npm *publish*": "deny" }, exact: true },
      { cmd: "/^git\\s+push/", rules: { "git*": "deny" }, exact: false },
      { cmd: "/^(rm|del) /", rules: { "*": "deny" }, exact: false },
      // An escaped `|`, or one inside a class, is no alternation.
      { cmd: "/^a\\|b /", rules: { "a|b *": "deny" }, exact: true },
      { cmd: "/^rm [|]/", rules: { "rm *": "deny" }, exact: false },
      // Claude Code would read a trailing `:*` as ` *`, missing `deploy:prod`.
      { cmd: "/^npm run deploy:/", rules: { "npm run deploy*": "deny" }, exact: false },
    ])("reads the regex cmd $cmd as the glob covering it", async ({ cmd, rules, exact }) => {
      const logger = createMockLogger();
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [{ tool: "Bash", action: "reject", matches: { cmd } }],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions({ logger }).getFileContent());

      expect(config.permission.Bash).toEqual(rules);
      if (exact) {
        expect(logger.warn).not.toHaveBeenCalled();
        expect(config.amp.permission).toBeUndefined();
      } else {
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("regular expression"));
        expect(config.amp.permission).toEqual({ Bash: {} });
      }
    });

    // Amp matches a path glob against the absolute path, its `*` crossing `/`;
    // the other tools read project-relative, gitignore-style patterns.
    // A glob starting with `*` or `/` also matches files outside the project,
    // which no project-relative pattern covers: the `Read` allow is then an
    // `ask`, and the restriction is written under `read` too.
    it.each([
      { path: "*/.env", rules: { "**/.env": "deny" }, outside: true },
      { path: "*.env", rules: { "**/*.env": "deny" }, outside: true },
      { path: "*/.ssh/*", rules: { "**/.ssh/**": "deny" }, outside: true },
      { path: "config/*.pem", rules: { "config/**/*.pem": "deny" }, outside: false },
      {
        path: "*secret*",
        rules: { "**/*secret*": "deny", "**/*secret*/**": "deny" },
        outside: true,
      },
      {
        path: "keys/id*rsa",
        rules: { "keys/id*rsa": "deny", "keys/id*/**/*rsa": "deny" },
        outside: false,
      },
      { path: "/secrets\\//", rules: { "**/*secrets/**": "deny" }, outside: true },
      { path: "~/.ssh/*", rules: { "~/.ssh/**": "deny" }, outside: true },
      { path: "/etc/*", rules: { "*": "deny" }, outside: true },
      { path: "/^\\/etc\\//", rules: { "*": "deny" }, outside: true },
      { path: "*", rules: { "*": "deny" }, outside: true },
    ])(
      "reads the path pattern $path as the project-relative patterns covering it",
      async ({ path, rules, outside }) => {
        const logger = createMockLogger();
        const reject = { tool: "Read", action: "reject", matches: { path } };
        await writeFileContent(
          join(testDir, ".amp", "settings.json"),
          JSON.stringify({ "amp.permissions": [reject, { tool: "Read", action: "allow" }] }),
        );

        const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
        const config = JSON.parse(instance.toRulesyncPermissions({ logger }).getFileContent());

        expect(config.permission.Read).toEqual({ "*": outside ? "ask" : "allow", ...rules });
        expect(config.permission.read).toEqual(outside ? rules : undefined);
        // Amp keeps its own entry and rules, whatever the other tools get.
        expect(config.amp).toEqual({
          permissions: [reject],
          permission: { Read: { "*": "allow" } },
        });
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify(path)));
      },
    );

    // Amp's `*/.ssh/*` keeps Amp from `~/.ssh/id_rsa`. The other tools get
    // the project-relative `**/.ssh/**`, which does not cover it, so a shared
    // `Read` allow would let Claude Code read it without asking.
    it("caps the Read allow at ask beside a path deny that reaches outside the project", async () => {
      const logger = createMockLogger();
      const reject = { tool: "Read", action: "reject", matches: { path: "*/.ssh/*" } };
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({ "amp.permissions": [reject, { tool: "Read", action: "allow" }] }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions({ logger }).getFileContent());

      expect(config.permission).toEqual({
        Read: { "*": "ask", "**/.ssh/**": "deny" },
        read: { "**/.ssh/**": "deny" },
      });
      expect(config.amp).toEqual({ permissions: [reject], permission: { Read: { "*": "allow" } } });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("also matches files outside the project"),
      );
    });

    // An all-tools allow reaches files outside the project in OpenCode, which
    // reads it as covering `external_directory`: OpenCode would read
    // `~/.ssh` with it unasked. The tools that ignore or skip the `*` key
    // (Claude Code, Cursor, Codex CLI) keep reading in the project unasked.
    it("asks for files outside the project beside an all-tools allow and a path deny", async () => {
      const logger = createMockLogger();
      const reject = { tool: "Read", action: "reject", matches: { path: "*/.ssh/*" } };
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({ "amp.permissions": [reject, { tool: "*", action: "allow" }] }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions({ logger }).getFileContent());

      expect(config.permission).toEqual({
        "*": { "*": "allow" },
        Read: { "**/.ssh/**": "deny" },
        read: { "**/.ssh/**": "deny" },
        external_directory: { "*": "ask" },
      });
      // Amp's own rules are the reject and the allow; it keeps no category of
      // its own, since no `Read` allow was capped.
      expect(config.amp.permission).toEqual({ Read: {} });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('"external_directory" "*" (for the "*" allow)'),
      );
    });

    // A restriction on a tool glob applies to every tool it matches.
    it("caps the allow of a tool a path deny on a tool glob applies to", async () => {
      const logger = createMockLogger();
      const reject = { tool: "Re*", action: "reject", matches: { path: "*/.ssh/*" } };
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            reject,
            { tool: "Read", action: "allow" },
            { tool: "edit_file", action: "allow" },
          ],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions({ logger }).getFileContent());

      expect(config.permission).toEqual({
        "Re*": { "**/.ssh/**": "deny" },
        Read: { "*": "ask" },
        read: { "**/.ssh/**": "deny" },
        edit_file: { "*": "allow" },
      });
      expect(config.amp.permission).toEqual({ "Re*": {}, Read: { "*": "allow" } });
    });

    // A restriction on every tool caps the all-tools allow itself.
    it("caps an all-tools allow beside a path deny on every tool", async () => {
      const logger = createMockLogger();
      const reject = { tool: "*", action: "reject", matches: { path: "*/.ssh/*" } };
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({ "amp.permissions": [reject, { tool: "*", action: "allow" }] }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions({ logger }).getFileContent());

      // Codex CLI skips the all-tools key and Claude Code's `*(...)` names no
      // tool, so the rules are copied to the path categories too, which name
      // no Amp tool and so need no rules of Amp's own.
      const copy = { "**/.ssh/**": "deny" };
      expect(config.permission).toEqual({
        "*": { "*": "ask", "**/.ssh/**": "deny" },
        read: copy,
        edit: copy,
        write: copy,
        grep: copy,
      });
      expect(config.amp.permission).toEqual({ "*": { "*": "allow" } });
    });

    // After a generate the settings file has no legacy list, so the import keeps
    // the `amp` block, but a tool Amp's `amp.tools.disable` no longer lists was
    // enabled there and loses its kept whole-tool deny.
    it("keeps the amp block values without a legacy list, minus re-enabled tools", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({ "amp.tools.disable": ["edit_file"] }),
      );
      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const permissions = [{ tool: "Read", action: "reject", matches: { path: "*/.env" } }];

      expect(
        instance.getOverrideValuesNotRead({
          existingBlock: {
            permissions,
            permission: {
              Bash: { "*": "deny", "git *": "allow" },
              edit_file: { "*": "deny" },
              Read: { "*": "allow" },
            },
            mcpPermissions: [],
          },
        }),
      ).toEqual({
        permissions,
        permission: {
          Bash: { "git *": "allow" },
          edit_file: { "*": "deny" },
          Read: { "*": "allow" },
        },
      });
    });

    // An entry of `amp.tools.disable` is a name glob, so `*` or `builtin:Read`
    // still disables `Read`, and its whole-tool deny stays.
    it.each([["*"], ["builtin:Read"], ["Re?d"], ["R*"]])(
      "keeps a whole-tool deny while amp.tools.disable holds %s",
      async (entry) => {
        await writeFileContent(
          join(testDir, ".amp", "settings.json"),
          JSON.stringify({ "amp.tools.disable": [entry] }),
        );
        const instance = await AmpPermissions.fromFile({ outputRoot: testDir });

        expect(
          instance.getOverrideValuesNotRead({
            existingBlock: { permission: { Read: { "*": "deny" } } },
          }),
        ).toEqual({ permission: { Read: { "*": "deny" } } });
      },
    );

    // The merge keeps a stricter document rule on these patterns, so they
    // must be exactly the rules the import adds beyond Amp's own entries.
    it("reports the restrictions it adds beyond Amp's canonical entries", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            { tool: "Grep", action: "reject", matches: { path: "*/.ssh/*" } },
            { tool: "Bash", action: "reject", matches: { cmd: "rm *" }, message: "no" },
            { tool: "Bash", action: "allow", matches: { cmd: "git *" } },
            { tool: "e*", action: "allow" },
            { tool: "*", action: "allow" },
          ],
        }),
      );
      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });

      expect(instance.getAddedRestrictions()).toEqual({
        Grep: { "**/.ssh/**": "deny" },
        grep: { "**/.ssh/**": "deny" },
        Bash: { "rm *": "deny" },
        "e*": { "*": "ask" },
        external_directory: { "*": "ask" },
      });
    });

    it("keeps no amp block values when the settings file has a legacy list", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({ "amp.permissions": [] }),
      );
      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });

      expect(
        instance.getOverrideValuesNotRead({ existingBlock: { permissions: [], permission: {} } }),
      ).toEqual({});
    });

    it("keeps the globs of a cmd list that mixes globs and regexes", async () => {
      const logger = createMockLogger();
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            { tool: "Bash", action: "reject", matches: { cmd: ["git push *", "/^npm /"] } },
          ],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions({ logger }).getFileContent());

      expect(config.permission.Bash).toEqual({ "git push *": "deny", "npm *": "deny" });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("names an empty cmd list as the reason a restriction covers the whole tool", async () => {
      const logger = createMockLogger();
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [{ tool: "Bash", action: "reject", matches: { cmd: [] } }],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions({ logger }).getFileContent());

      expect(config.permission.Bash).toEqual({ "*": "deny" });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("is an empty list"));
    });

    // A widened restriction is for the other tools: in the shared block a
    // whole-tool deny would make Amp's own generate disable the tool.
    it("does not disable a tool in Amp because of a restriction widened for the other tools", async () => {
      const logger = createMockLogger();
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            { tool: "edit_file", action: "reject", matches: { path: "**/.env" } },
            { tool: "Bash", action: "reject", matches: { cmd: "/^rm\\s/" } },
            { tool: "Bash", action: "allow", matches: { cmd: "git *" } },
            { tool: "edit_file", action: "allow" },
          ],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const imported = instance.toRulesyncPermissions({ logger }).getJson();
      // Amp's `**/.env` also matches outside the project, so the shared
      // `edit_file` allow is capped at `ask`, and the restriction is written
      // under `edit` too.
      expect(imported.permission).toEqual({
        edit_file: { "*": "ask", "**/.env": "deny" },
        edit: { "**/.env": "deny" },
        Bash: { "git *": "allow", "rm*": "deny" },
      });

      const forAmp = makeRulesyncPermissionsJson(testDir, imported).forTarget({
        toolTarget: "amp",
      });
      const exported = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: forAmp,
        logger,
      });
      expect(JSON.parse(exported.getFileContent())["amp.tools.disable"] ?? []).toEqual([]);
      const rules = pluginRules(generatePlugin(testDir, forAmp.getJson()).getFileContent());
      // Amp keeps its authored entries, and no generated rule covers more:
      // the `edit` copy for the other tools names no Amp tool, and a pattern
      // on a tool other than the shell never fires in Amp.
      expect(rules).toEqual([
        { tool: "edit_file", action: "reject", matches: { path: ["**/.env"] }, regex: true },
        { tool: "Bash", action: "reject", matches: { cmd: ["/^rm\\s/"] }, regex: true },
        { tool: "edit", action: "reject", matches: { cmd: ["**/.env"] } },
        { tool: "Bash", action: "allow", matches: { cmd: ["git *"] } },
        { tool: "edit_file", action: "allow" },
      ]);
    });

    it("merges both sources and lets deny/reject win on conflict (fail-closed)", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.tools.disable": ["bash"],
          // amp.permissions has a catch-all allow for the same tool+pattern.
          "amp.permissions": [{ tool: "bash", action: "allow" }],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions().getFileContent());

      // disable → bash:{"*":"deny"}; the allow on the same key loses to deny.
      expect(config.permission.bash).toEqual({ "*": "deny" });
    });
  });

  describe("amp override (non-cmd matchers / guardedFiles / dangerouslyAllowAll / mcpPermissions)", () => {
    it("writes amp.mcpPermissions in global mode and no longer writes the deprecated keys", async () => {
      await writeFileContent(
        join(testDir, ".config", "amp", "settings.json"),
        JSON.stringify({
          "amp.guardedFiles.allowlist": ["old/**"],
          "amp.dangerouslyAllowAll": true,
        }),
      );
      const rulesyncPermissions = makeRulesyncPermissionsJson(testDir, {
        permission: { bash: { "git *": "allow" } },
        amp: {
          dangerouslyAllowAll: false,
          guardedFiles: { allowlist: ["docs/**", "README.md"] },
          mcpPermissions: [{ matches: { command: "playwright" }, action: "allow" }],
        },
      });
      const logger = createMockLogger();

      const instance = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        global: true,
        logger,
      });
      const json = JSON.parse(instance.getFileContent());

      expect(json["amp.mcpPermissions"]).toEqual([
        { matches: { command: "playwright" }, action: "allow" },
      ]);
      // The allowlist rulesync used to write is retracted; a user-level
      // `amp.dangerouslyAllowAll` is left as it is.
      expect("amp.guardedFiles.allowlist" in json).toBe(false);
      expect(json["amp.dangerouslyAllowAll"]).toBe(true);
      expect("amp.permissions" in json).toBe(false);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const message = logger.warn.mock.calls[0]?.[0];
      expect(message).toContain('"amp.guardedFiles" or "amp.dangerouslyAllowAll"');
    });

    it("does not write amp.mcpPermissions in project mode and warns", async () => {
      // Amp ignores the key in workspace settings
      // (https://ampcode.com/docs/cli/settings), so a project-level value
      // would silently have no effect. A hand-written value is left untouched.
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.mcpPermissions": [{ matches: { url: "https://x" }, action: "reject" }],
        }),
      );
      const rulesyncPermissions = makeRulesyncPermissionsJson(testDir, {
        permission: { bash: { "git *": "allow" } },
        amp: {
          mcpPermissions: [{ matches: { command: "playwright" }, action: "allow" }],
        },
      });
      const logger = createMockLogger();

      const instance = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });
      const json = JSON.parse(instance.getFileContent());

      expect(json["amp.mcpPermissions"]).toEqual([
        { matches: { url: "https://x" }, action: "reject" },
      ]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const message = logger.warn.mock.calls[0]?.[0];
      expect(message).toContain('"amp.mcpPermissions"');
      expect(message).toContain("--global");
    });

    it("does not warn in project mode when no sibling key is authored", async () => {
      const rulesyncPermissions = makeRulesyncPermissionsJson(testDir, {
        permission: { bash: { "git *": "allow" } },
        amp: { permissions: [{ tool: "Read", action: "reject", matches: { path: "*.env" } }] },
      });
      const logger = createMockLogger();

      await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("round-trips the override through import", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            { tool: "bash", action: "allow", matches: { cmd: "git *" } },
            { tool: "Read", action: "reject", message: "blocked", context: "subagent" },
          ],
          "amp.guardedFiles.allowlist": ["docs/**"],
          "amp.dangerouslyAllowAll": true,
          "amp.mcpPermissions": [{ matches: { url: "https://x" }, action: "reject" }],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions().getFileContent());

      // The cmd entry is canonical; the message/context entry goes to the
      // override, and its restriction to the shared block too.
      expect(config.permission.bash).toEqual({ "git *": "allow" });
      expect(config.permission.Read).toEqual({ "*": "deny" });
      expect(config.amp).toEqual({
        // The shared deny drops the `context` limit, so Amp keeps its own
        // (empty) canonical rules for Read and enforces the entry itself.
        permission: { Read: {} },
        permissions: [{ tool: "Read", action: "reject", message: "blocked", context: "subagent" }],
        mcpPermissions: [{ matches: { url: "https://x" }, action: "reject" }],
        guardedFiles: { allowlist: ["docs/**"] },
        dangerouslyAllowAll: true,
      });
    });

    it("omits the amp override when no non-canonical settings exist", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [{ tool: "bash", action: "allow", matches: { cmd: "git *" } }],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(instance.toRulesyncPermissions().getFileContent());
      expect(config.amp).toBeUndefined();
    });
  });

  describe("round-trip", () => {
    it("round-trips whole-tool deny through amp.tools.disable", async () => {
      const original = {
        bash: { "*": "deny", "git *": "allow" },
        read_file: { "*": "allow" },
      };
      const rulesyncPermissions = makeRulesyncPermissions(testDir, original);

      const exported = await AmpPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions,
      });
      await writeFileContent(join(testDir, ".amp", "settings.json"), exported.getFileContent());
      const reimported = await AmpPermissions.fromFile({ outputRoot: testDir });
      const config = JSON.parse(reimported.toRulesyncPermissions().getFileContent());

      // The generated plugin cannot be imported, so only the settings-file
      // surface comes back.
      expect(config.permission).toEqual({ bash: { "*": "deny" } });
    });
  });

  describe("isDeletable", () => {
    it("is never deletable because the settings file is shared", () => {
      const instance = new AmpPermissions({
        outputRoot: testDir,
        relativeDirPath: ".amp",
        relativeFilePath: "settings.json",
        fileContent: "{}",
      });
      expect(instance.isDeletable()).toBe(false);
    });
  });

  describe("validate", () => {
    it("rejects a non-array amp.tools.disable", () => {
      const instance = new AmpPermissions({
        outputRoot: testDir,
        relativeDirPath: ".amp",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({ "amp.tools.disable": "nope" }),
      });
      expect(instance.validate().success).toBe(false);
    });

    it("accepts a valid array", () => {
      const instance = new AmpPermissions({
        outputRoot: testDir,
        relativeDirPath: ".amp",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({ "amp.tools.disable": ["edit_file"] }),
      });
      expect(instance.validate().success).toBe(true);
    });

    it("rejects a non-array amp.permissions", () => {
      const instance = new AmpPermissions({
        outputRoot: testDir,
        relativeDirPath: ".amp",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({ "amp.permissions": "nope" }),
      });
      expect(instance.validate().success).toBe(false);
    });

    it("accepts a valid amp.permissions array", () => {
      const instance = new AmpPermissions({
        outputRoot: testDir,
        relativeDirPath: ".amp",
        relativeFilePath: "settings.json",
        fileContent: JSON.stringify({
          "amp.permissions": [{ tool: "bash", action: "allow" }],
        }),
      });
      expect(instance.validate().success).toBe(true);
    });
  });

  describe("names that match Object.prototype members on import", () => {
    it("imports a tool and a pattern named like a prototype member into their own buckets", async () => {
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            { tool: "toString", action: "allow" },
            { tool: "bash", action: "allow", matches: { cmd: "toString" } },
          ],
        }),
      );

      const instance = await AmpPermissions.fromFile({ outputRoot: testDir });
      expect(instance.toRulesyncPermissions().getJson().permission).toEqual({
        toString: { "*": "allow" },
        bash: { toString: "allow" },
      });
      expect(Object.hasOwn(Object.prototype.toString, "*")).toBe(false);
      expect(Object.hasOwn(Object.prototype.toString, "toString")).toBe(false);
    });
  });
});
