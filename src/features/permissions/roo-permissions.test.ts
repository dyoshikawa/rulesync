import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { ensureDir, writeFileContent } from "../../utils/file.js";
import { matchesGlob } from "../../utils/glob.js";
import { RooPermissions } from "./roo-permissions.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";

const ALLOWED_KEY = "roo-cline.allowedCommands";
const DENIED_KEY = "roo-cline.deniedCommands";

function createRulesyncPermissions(permission: Record<string, Record<string, string>>) {
  return new RulesyncPermissions({
    relativeDirPath: ".rulesync",
    relativeFilePath: "permissions.json",
    fileContent: JSON.stringify({ permission }),
    validate: true,
  });
}

async function writeSettings(testDir: string, settings: Record<string, unknown>): Promise<void> {
  await ensureDir(join(testDir, ".vscode"));
  await writeFileContent(join(testDir, ".vscode", "settings.json"), JSON.stringify(settings));
}

describe("RooPermissions", () => {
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
    it("returns the workspace .vscode/settings.json path", () => {
      const paths = RooPermissions.getSettablePaths();
      expect(paths.relativeDirPath).toBe(".vscode");
      expect(paths.relativeFilePath).toBe("settings.json");
    });
  });

  describe("fromRulesyncPermissions", () => {
    it("splits bash allow/deny into the two command lists and omits ask", async () => {
      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { "git ": "allow", "rm -rf": "deny", "npm ": "ask" },
        }),
      });

      expect(JSON.parse(permissions.getFileContent())).toEqual({
        [ALLOWED_KEY]: ["git "],
        [DENIED_KEY]: ["rm -rf"],
      });
    });

    it("withholds a catch-all allow that covers a bash ask", async () => {
      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { "*": "allow", "git push *": "ask" },
        }),
      });

      expect(JSON.parse(permissions.getFileContent())).toEqual({ [ALLOWED_KEY]: [] });
    });

    it("withholds a shorter prefix allow that covers a longer bash ask", async () => {
      const logger = createMockLogger();
      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { git: "allow", "git push": "ask", "npm ": "allow" },
        }),
        logger,
      });

      expect(JSON.parse(permissions.getFileContent())).toEqual({ [ALLOWED_KEY]: ["npm "] });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("allow rule(s) for git"));
    });

    it("withholds an allow that extends a denied prefix, since the longer match would win", async () => {
      const logger = createMockLogger();
      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { git: "deny", "git push": "allow", "npm ": "allow" },
        }),
        logger,
      });

      expect(JSON.parse(permissions.getFileContent())).toEqual({
        [ALLOWED_KEY]: ["npm "],
        [DENIED_KEY]: ["git"],
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("extend a denied command"));
    });

    it("withholds every literal allow beside a bare '*' deny, the extension's wildcard", async () => {
      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { "*": "deny", "git status": "allow" },
        }),
      });

      expect(JSON.parse(permissions.getFileContent())).toEqual({
        [ALLOWED_KEY]: [],
        [DENIED_KEY]: ["*"],
      });
    });

    it("compares an allow against a denied prefix case-insensitively, as the extension does", async () => {
      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { git: "deny", "Git push": "allow" },
        }),
      });

      expect(JSON.parse(permissions.getFileContent())).toEqual({
        [ALLOWED_KEY]: [],
        [DENIED_KEY]: ["git"],
      });
    });

    it("withholds an allow that extends the literal prefix added for a glob deny", async () => {
      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { "rm -rf *": "deny", "rm -rf node_modules": "allow" },
        }),
      });

      const json = JSON.parse(permissions.getFileContent());
      expect(json[ALLOWED_KEY]).toEqual([]);
      expect(json[DENIED_KEY]).toEqual(["rm -rf *", "rm -rf "]);
    });

    // The two empty lists are treated differently because their contributed
    // defaults are. Retracting the allow key would not be a no-op: Roo Code
    // reads the *effective* configuration value, and `roo-cline.allowedCommands`
    // is contributed with the default ["git log", "git diff", "git show"], so an
    // absent key re-grants those three auto-approvals. Writing `[]` for the deny
    // key would not be a no-op either: VS Code resolves array settings by scope
    // precedence rather than by merging, so it would erase a deny list the user
    // hand-authored in their user-scope settings.json.
    it("writes an empty allow list but retracts an empty deny list", async () => {
      await writeSettings(testDir, { [ALLOWED_KEY]: ["git "], [DENIED_KEY]: ["rm -rf"] });

      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({ bash: { "npm ": "ask" } }),
      });

      expect(JSON.parse(permissions.getFileContent())).toEqual({
        [ALLOWED_KEY]: [],
      });
    });

    // `[]` is what cancels the contributed allow defaults, so it is a payload
    // worth materializing even though every managed value looks empty. Without
    // the override the shared "don't conjure a shared config file" rule would
    // skip creation and make the outcome depend on whether the workspace
    // happened to already have a .vscode/settings.json.
    it("still creates the settings file when the stated category grants nothing", async () => {
      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({ bash: { "npm ": "ask" } }),
      });

      expect(permissions.shouldSkipCreationWhenPayloadEmpty()).toBe(false);
      expect(JSON.parse(permissions.getFileContent())).toEqual({ [ALLOWED_KEY]: [] });
    });

    it("does not conjure a settings file when no bash category is stated", async () => {
      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({ read: { "src/**": "allow" } }),
      });

      expect(permissions.shouldSkipCreationWhenPayloadEmpty()).toBe(true);
      expect(JSON.parse(permissions.getFileContent())).toEqual({});
    });

    // Without the empty allow list, Roo Code's contributed default would make
    // `git log` auto-approve despite the explicit `git ` deny, because the
    // default entry "git log" is a longer prefix match than "git ".
    it("does not let the contributed git defaults survive a deny-only category", async () => {
      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({ bash: { "git ": "deny" } }),
      });

      expect(JSON.parse(permissions.getFileContent())).toEqual({
        [ALLOWED_KEY]: [],
        [DENIED_KEY]: ["git "],
      });
    });

    it("preserves unrelated editor settings and the Copilot keys sharing the file", async () => {
      await writeSettings(testDir, {
        "editor.tabSize": 2,
        "chat.tools.terminal.autoApprove": { "git status": true },
      });

      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({ bash: { "git ": "allow" } }),
      });

      expect(JSON.parse(permissions.getFileContent())).toEqual({
        "editor.tabSize": 2,
        "chat.tools.terminal.autoApprove": { "git status": true },
        [ALLOWED_KEY]: ["git "],
      });
    });

    // The two lineages spell the same setting differently and both adapters
    // write `.vscode/settings.json`, so a project that enables both targets ends
    // up with all four keys. Neither adapter may treat the other's pair as
    // stale rulesync output.
    it("leaves the Zoo Code lineage's own command keys alone", async () => {
      await writeSettings(testDir, {
        "zoo-code.allowedCommands": ["npm run "],
        "zoo-code.deniedCommands": ["curl "],
      });

      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { "git ": "allow", "rm -rf": "deny" },
        }),
      });

      expect(JSON.parse(permissions.getFileContent())).toEqual({
        "zoo-code.allowedCommands": ["npm run "],
        "zoo-code.deniedCommands": ["curl "],
        [ALLOWED_KEY]: ["git "],
        [DENIED_KEY]: ["rm -rf"],
      });
    });

    // The canonical `bash` category is glob-shaped for most targets
    // (claudecode writes `Bash(rm -rf *)`), but Roo Code compares entries with
    // `startsWith` and only treats a bare "*" as a wildcard. Left on its own,
    // `rm -rf *` would not match `rm -rf /` while the bare `*` allow still
    // would, so the file would auto-approve the very command it names.
    it("adds the literal prefix a glob- or regex-shaped deny pins down", async () => {
      const logger = createMockLogger();

      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { "*": "allow", "rm -rf *": "deny", "/^curl /": "deny" },
        }),
        logger,
      });

      // The author's own text stays in the file: adding rather than replacing
      // keeps `rulesync import` from narrowing the canonical rule, which would
      // degrade what every other target generates from it.
      expect(JSON.parse(permissions.getFileContent())).toEqual({
        [ALLOWED_KEY]: ["*"],
        [DENIED_KEY]: ["rm -rf *", "rm -rf ", "/^curl /", "curl "],
      });
      const warning = logger.warn.mock.calls.map(([message]) => String(message)).join("\n");
      expect(warning).toContain("Roo Code");
      expect(warning).toContain('"rm -rf *" → "rm -rf "');
      expect(warning).toContain('"/^curl /" → "curl "');
    });

    // Round-tripping the widened list must not lose the original pattern, or a
    // later `generate --targets claudecode` would emit `Bash(rm -rf )` instead
    // of `Bash(rm -rf *)` and stop denying `rm -rf /` there.
    it("keeps the authored pattern importable after widening", async () => {
      const generated = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({ bash: { "rm -rf *": "deny" } }),
      });
      await writeSettings(testDir, JSON.parse(generated.getFileContent()));

      const reimported = await RooPermissions.fromFile({ outputRoot: testDir });

      expect(JSON.parse(reimported.toRulesyncPermissions().getFileContent())).toEqual({
        permission: { bash: { "rm -rf *": "deny", "rm -rf ": "deny" } },
      });
    });

    // A widened prefix can land on an entry that is already there.
    it("does not repeat a prefix the author already wrote", async () => {
      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { "rm -rf ": "deny", "rm -rf *": "deny" },
        }),
      });

      // The literal prefix `rm -rf ` already denies everything `rm -rf *` names.
      expect(JSON.parse(permissions.getFileContent())[DENIED_KEY]).toEqual(["rm -rf "]);
    });

    it("folds a `<prefix> *` deny into the literal prefix deny beside it", async () => {
      const logger = createMockLogger();
      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { "*": "allow", curl: "deny", "curl *": "deny", "npm *": "deny" },
        }),
        logger,
      });

      const denied = JSON.parse(permissions.getFileContent())[DENIED_KEY];
      expect(denied).toContain("curl");
      expect(denied).not.toContain("curl *");
      // Without a literal `npm` deny the glob still gets its prefix added.
      expect(denied).toContain("npm ");
    });

    // `/…/` delimiters alone do not make a regex: an absolute command path has
    // exactly that shape. Reading `/bin/sh` as the regex `bin` used to replace
    // the deny with `bin`, which matches no real command — and, combined with a
    // bare `*` allow, turned an auto-denied `/bin/sh -c …` into an auto-approved
    // one.
    it("treats an absolute command path as the literal prefix it is", async () => {
      const logger = createMockLogger();

      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: {
            "*": "allow",
            "/bin/sh": "deny",
            "/usr/bin/curl": "deny",
            "/etc/init.d/x": "deny",
          },
        }),
        logger,
      });

      expect(JSON.parse(permissions.getFileContent())[DENIED_KEY]).toEqual([
        "/bin/sh",
        "/usr/bin/curl",
        "/etc/init.d/x",
      ]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    // Alternation names alternatives, not a prefix. `npm run ` is the text they
    // share, but denying it would deny every script rather than the two written,
    // so it is reported as inert instead of widened.
    // Every spelling has to reach the same answer. Reading the regex forms
    // first would cut them at the `(` and add the common prefix `npm run `,
    // which denies every script rather than the two the author named.
    it.each(["npm run (build|test)", "/^npm run (build|test)/", "^npm run (build|test)"])(
      "reports the alternation %s as inert rather than widening it",
      async (pattern) => {
        const logger = createMockLogger();

        const permissions = await RooPermissions.fromRulesyncPermissions({
          outputRoot: testDir,
          rulesyncPermissions: createRulesyncPermissions({
            bash: { [pattern]: "deny" },
          }),
          logger,
        });

        expect(JSON.parse(permissions.getFileContent())[DENIED_KEY]).toEqual([pattern]);
        const warning = String(logger.warn.mock.calls[0]?.[0]);
        expect(warning).toContain("will never match");
        expect(warning).toContain("one entry per alternative");
      },
    );

    // `mergeCommandLists` filters entries on `cmd.trim().length > 0`, so a
    // whitespace-only prefix would be dropped by the extension while rulesync
    // reported the deny as now effective.
    it("does not add a prefix that is only whitespace", async () => {
      const logger = createMockLogger();

      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({ bash: { " *": "deny" } }),
        logger,
      });

      expect(JSON.parse(permissions.getFileContent())[DENIED_KEY]).toEqual([" *"]);
      expect(String(logger.warn.mock.calls[0]?.[0])).toContain("will never match");
    });

    // Deny wins on an equal-length match, so the added prefix silently cancels
    // the allow the author wrote. Safe, but worth saying out loud.
    it("reports an added prefix that cancels an allow entry", async () => {
      const logger = createMockLogger();

      await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { "git ": "allow", "git *": "deny" },
        }),
        logger,
      });

      const warning = logger.warn.mock.calls.map(([message]) => String(message)).join("\n");
      expect(warning).toContain('added deny prefix "git "');
      expect(warning).toContain("no longer approves anything");
    });

    // Widening this one would leave the empty prefix, which `startsWith`
    // matches for every command — a deny-everything setting the author never
    // asked for. It is kept as-is and reported as inert instead.
    it("keeps a deny that pins down no prefix and says it cannot match", async () => {
      const logger = createMockLogger();

      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({ bash: { "*.sh": "deny" } }),
        logger,
      });

      expect(JSON.parse(permissions.getFileContent())).toEqual({
        [ALLOWED_KEY]: [],
        [DENIED_KEY]: ["*.sh"],
      });
      const warning = String(logger.warn.mock.calls[0]?.[0]);
      expect(warning).toContain('deny pattern "*.sh"');
      expect(warning).toContain("will never match");
    });

    // `parseCommand` splits a chain on the shell operators, but every other
    // shell character is restored verbatim before matching, so variables,
    // test brackets and brace expansions are real command prefixes that really
    // do match. Widening them would auto-deny far more than the author wrote —
    // `echo $HOME` would become `echo `.
    it("leaves shell syntax that really is a literal prefix alone", async () => {
      const logger = createMockLogger();

      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { "echo $HOME": "deny", "[ -f x ]": "deny", "mv a{,.bak}": "deny" },
        }),
        logger,
      });

      expect(JSON.parse(permissions.getFileContent())[DENIED_KEY]).toEqual([
        "echo $HOME",
        "[ -f x ]",
        "mv a{,.bak}",
      ]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    // Narrowing an allow is the safe direction, so this one is passed through:
    // the commands it fails to match reach the approval prompt.
    it("warns about a glob-shaped allow without widening it or flagging a bare wildcard", async () => {
      const logger = createMockLogger();

      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { "*": "allow", "npm run test:*": "allow" },
        }),
        logger,
      });

      expect(JSON.parse(permissions.getFileContent())).toEqual({
        [ALLOWED_KEY]: ["*", "npm run test:*"],
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const warning = String(logger.warn.mock.calls[0]?.[0]);
      expect(warning).toContain('allow pattern "npm run test:*"');
      expect(warning).not.toContain('"*",');
    });

    it("does not warn about literal prefixes", async () => {
      const logger = createMockLogger();

      await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { "git ": "allow", "*": "allow", "rm -rf ": "deny" },
        }),
        logger,
      });

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("withholds a bash allow that an all-tools deny covers, and warns about skipped categories", async () => {
      const logger = createMockLogger();

      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          "*": { "rm *": "deny" },
          bash: { "rm *": "allow", "git *": "allow" },
          read: { ".env": "deny" },
        }),
        logger,
      });

      const json = JSON.parse(permissions.getFileContent());
      expect(json[ALLOWED_KEY]).toEqual(["git *"]);
      expect(json[DENIED_KEY]).toEqual(["rm *", "rm "]);
      const warning = logger.warn.mock.calls.map(([message]) => String(message)).join("\n");
      expect(warning).toContain("Roo Code");
      expect(warning).toContain("read");
      expect(warning).toContain("rm *");
    });

    it("leaves hand-authored command lists untouched when no bash category is stated", async () => {
      await writeSettings(testDir, { [ALLOWED_KEY]: ["git "], "editor.tabSize": 2 });

      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({ read: { "src/**": "allow" } }),
      });

      expect(JSON.parse(permissions.getFileContent())).toEqual({
        [ALLOWED_KEY]: ["git "],
        "editor.tabSize": 2,
      });
    });

    it("does not warn about an all-tools restriction when no bash category is stated", async () => {
      // Regression: Roo isn't touching either list in this shape at all (see
      // above), so claiming it "did not write" a denylist entry into a file it
      // never opened for writing would be misleading.
      const logger = createMockLogger();

      const permissions = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({ "*": { "rm *": "deny" } }),
        logger,
      });

      expect(JSON.parse(permissions.getFileContent())).toEqual({});
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe("toRulesyncPermissions", () => {
    it("imports both lists into the bash category, ignoring the Zoo Code keys", async () => {
      await writeSettings(testDir, {
        "editor.tabSize": 2,
        "zoo-code.allowedCommands": ["curl "],
        [ALLOWED_KEY]: ["git ", "npm run "],
        [DENIED_KEY]: ["rm -rf"],
      });

      const permissions = await RooPermissions.fromFile({ outputRoot: testDir });

      expect(JSON.parse(permissions.toRulesyncPermissions().getFileContent())).toEqual({
        permission: {
          bash: {
            "git ": "allow",
            "npm run ": "allow",
            "rm -rf": "deny",
            "rm -rf *": "deny",
            "rm -rf*": "deny",
          },
        },
      });
    });

    // A native deny is a command prefix, so it must keep blocking every command
    // under it once canonical deny > allow is applied by another target.
    it("imports a prefix deny with its glob reach beside a bare `*` allow", async () => {
      await writeSettings(testDir, {
        [ALLOWED_KEY]: ["*"],
        [DENIED_KEY]: ["curl", "git reset", "npm *"],
      });

      const permissions = await RooPermissions.fromFile({ outputRoot: testDir });

      expect(JSON.parse(permissions.toRulesyncPermissions().getFileContent())).toEqual({
        permission: {
          bash: {
            "*": "allow",
            curl: "deny",
            "curl *": "deny",
            "curl*": "deny",
            "git reset": "deny",
            "git reset *": "deny",
            "git reset*": "deny",
            "npm *": "deny",
          },
        },
      });
    });

    // Roo Code compares a deny with a lowercased `startsWith`, so `python` also
    // blocks `python3 x.py`. The canonical rules must deny every command the
    // native entry did, or a broad allow beside them approves it elsewhere.
    it("imports a prefix deny that also covers commands continuing without a space", async () => {
      await writeSettings(testDir, {
        [ALLOWED_KEY]: ["*"],
        [DENIED_KEY]: ["python", "rm", "git push", "[ -f x ]"],
      });

      const permissions = await RooPermissions.fromFile({ outputRoot: testDir });
      const bash = JSON.parse(permissions.toRulesyncPermissions().getFileContent()).permission
        .bash as Record<string, string>;
      const isDenied = (command: string) =>
        Object.entries(bash).some(
          ([pattern, action]) => action === "deny" && matchesGlob(pattern, command),
        );

      for (const command of [
        "python3 x.py",
        "python x.py",
        "rmdir x",
        "rm -rf x",
        "git push-mirror x",
        "git push origin",
        "[ -f x ] && echo y",
      ]) {
        expect(isDenied(command), command).toBe(true);
      }
      expect(isDenied("git status")).toBe(false);
      // A bracket in the native prefix is literal text there; canonically it
      // would open a character class, so the added glob matches it with `?`.
      expect(bash["? -f x ]*"]).toBe("deny");
      // As written, `[ -f x ]*` would be a class spanning ` ` to `f` and so
      // deny every command starting with one of those characters.
      expect(bash["[ -f x ]*"]).toBeUndefined();
      expect(isDenied("cat x")).toBe(false);
      expect(isDenied("echo y")).toBe(false);
    });

    // `?` is a wildcard in rulesync's glob but literal in some targets'
    // patterns, so the prefix is also kept as written where a canonical glob
    // reads its bracket literally.
    it("keeps an unclosed bracket of a prefix deny as written beside the rewritten glob", async () => {
      await writeSettings(testDir, { [DENIED_KEY]: ["test [ -f"] });

      const permissions = await RooPermissions.fromFile({ outputRoot: testDir });

      expect(JSON.parse(permissions.toRulesyncPermissions().getFileContent())).toEqual({
        permission: {
          bash: {
            "test [ -f": "deny",
            "test [ -f *": "deny",
            "test ? -f*": "deny",
            "test [ -f*": "deny",
          },
        },
      });
    });

    it("warns that the imported denies keep their letter case where Roo Code ignores it", async () => {
      const logger = createMockLogger();
      await writeSettings(testDir, { [DENIED_KEY]: ["rm", "../"] });

      const permissions = await RooPermissions.fromFile({ outputRoot: testDir });
      permissions.toRulesyncPermissions({ logger });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('deny pattern "rm" also'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("letter case"));
    });

    it("does not import an allow holding glob syntax wider than it matched", async () => {
      const logger = createMockLogger();
      await writeSettings(testDir, { [ALLOWED_KEY]: ["*", "npm *", "git status"] });

      const permissions = await RooPermissions.fromFile({ outputRoot: testDir });

      expect(JSON.parse(permissions.toRulesyncPermissions({ logger }).getFileContent())).toEqual({
        permission: { bash: { "*": "allow", "git status": "allow" } },
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"npm *"'));
    });

    it("imports a pattern present in both lists as deny", async () => {
      await writeSettings(testDir, {
        [ALLOWED_KEY]: ["git "],
        [DENIED_KEY]: ["git "],
      });

      const permissions = await RooPermissions.fromFile({ outputRoot: testDir });

      expect(JSON.parse(permissions.toRulesyncPermissions().getFileContent())).toEqual({
        permission: { bash: { "git ": "deny", "git *": "deny" } },
      });
    });

    it("ignores non-string entries and a missing file", async () => {
      await writeSettings(testDir, { [ALLOWED_KEY]: ["git ", 42, null] });

      const permissions = await RooPermissions.fromFile({ outputRoot: testDir });

      expect(JSON.parse(permissions.toRulesyncPermissions().getFileContent())).toEqual({
        permission: { bash: { "git ": "allow" } },
      });

      const empty = await RooPermissions.fromFile({ outputRoot: join(testDir, "absent") });
      expect(JSON.parse(empty.toRulesyncPermissions().getFileContent())).toEqual({
        permission: {},
      });
    });

    it("fails closed on a settings file it cannot parse", async () => {
      await ensureDir(join(testDir, ".vscode"));
      await writeFileContent(join(testDir, ".vscode", "settings.json"), "{ not json");

      const permissions = await RooPermissions.fromFile({ outputRoot: testDir });

      expect(() => permissions.toRulesyncPermissions()).toThrow(
        /Failed to parse Roo Code VS Code settings/,
      );
    });
  });

  describe("round trip", () => {
    it("reproduces the generated lists on import", async () => {
      const generated = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: createRulesyncPermissions({
          bash: { "git ": "allow", "rm -rf": "deny" },
        }),
      });
      await writeSettings(testDir, JSON.parse(generated.getFileContent()));

      const reimported = await RooPermissions.fromFile({ outputRoot: testDir });

      const reimportedRulesync = reimported.toRulesyncPermissions();
      expect(JSON.parse(reimportedRulesync.getFileContent())).toEqual({
        permission: {
          bash: { "git ": "allow", "rm -rf": "deny", "rm -rf *": "deny", "rm -rf*": "deny" },
        },
      });

      // Regenerating from the import gives back the same native lists.
      const regenerated = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: reimportedRulesync,
      });
      expect(JSON.parse(regenerated.getFileContent())).toEqual(
        JSON.parse(generated.getFileContent()),
      );
    });

    it("folds the globs an imported prefix deny gains back into it without a warning", async () => {
      const settings = {
        [ALLOWED_KEY]: ["*"],
        [DENIED_KEY]: ["python", "git push", "git ", "[ -f x ]", "test [ -f"],
      };
      await writeSettings(testDir, settings);
      const imported = (
        await RooPermissions.fromFile({ outputRoot: testDir })
      ).toRulesyncPermissions();

      const logger = createMockLogger();
      const regenerated = await RooPermissions.fromRulesyncPermissions({
        outputRoot: testDir,
        rulesyncPermissions: imported,
        logger,
      });

      expect(JSON.parse(regenerated.getFileContent())).toEqual(settings);
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });
});
