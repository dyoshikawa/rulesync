import { join } from "node:path";

import { load } from "js-yaml";
import { parse as parseJsonc } from "jsonc-parser";
import * as smolToml from "smol-toml";
import { describe, expect, it } from "vite-plus/test";

import { CLAUDECODE_SETTINGS_SCHEMA_URL } from "../constants/claudecode-paths.js";
import { makiGlobalConfigDir } from "../constants/maki-paths.js";
import {
  RULESYNC_HOOKS_RELATIVE_FILE_PATH,
  RULESYNC_MCP_RELATIVE_FILE_PATH,
  RULESYNC_PERMISSIONS_LEGACY_RELATIVE_FILE_PATH,
  RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
  RULESYNC_PERMISSIONS_SCHEMA_URL,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { warpcliConfigDir } from "../constants/warp-paths.js";
import { getZedGlobalDir } from "../constants/zed-paths.js";
import { PermissionsProcessor } from "../features/permissions/permissions-processor.js";
import { fileExists, readFileContent, removeFile, writeFileContent } from "../utils/file.js";
import { getHermesagentGlobalDir } from "../utils/hermesagent.js";
import {
  assertGenerateMatrixCoversTargets,
  execFileAsync,
  rulesyncArgs,
  rulesyncCmd,
  runGenerate,
  runImport,
  useGlobalTestDirectories,
  useTestDirectory,
} from "./e2e-helper.js";

/**
 * Whether OpenCode's `Wildcard.match` (V1 and V2, and so Kilo's and MiMo
 * Code's) matches `input` with `pattern`: `*` is any run of characters, `?`
 * one character, a trailing ` *` is optional and every other character is
 * literal.
 */
function opencodeWildcardMatches(pattern: string, input: string): boolean {
  let source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  if (source.endsWith(" .*")) source = `${source.slice(0, -3)}( .*)?`;
  return new RegExp(`^${source}$`, "s").test(input);
}

// Permissions targets exercised by the project-scope generate `it`s below. Each
// tool has a bespoke serialization, so tests stay hand-written rather than
// table-driven; this explicit list feeds the completeness check. Note the check
// only enforces that this enumeration matches the processor's declared target
// set — it does NOT verify that a dedicated `it` body exists for each name, so a
// tool's `it` could be deleted while its name lingers here and the check stays
// green. Keep this list in sync with the actual `it`s by hand.
const permissionsGenerateTargets = [
  "kimi-code",
  "opencode",
  "opencodev1",
  "mimocode",
  "omp",
  "pi",
  "amp",
  "devin",
  "codebuddy",
  "codewhale",
  "codexcli",
  "commandcode",
  "cursor",
  "copilot",
  "copilotcli",
  "crush",
  "pool",
  "kiro",
  "kiro-cli",
  "kiro-ide",
  "kilo",
  "lettacode",
  "qoder",
  "qodercn",
  "antigravity-ide",
  "augmentcode",
  "cline",
  "factorydroid",
  "qwencode",
  "tabnine",
  "vibe",
  "reasonix",
  "grokbuild",
  "takt",
  "claudecode",
  "rovodev",
  "roo",
  "zoocode",
  "zcode",
  "deepcode",
  "maki",
  "kimchi",
] as const;

// Permissions targets exercised by the global-scope generate `it`s below.
const permissionsGlobalTargets = [
  "claudecode",
  "omp",
  "pi",
  "opencode",
  "opencodev1",
  "mimocode",
  "codebuddy",
  "codewhale",
  "codexcli",
  "commandcode",
  "copilotcli",
  "crush",
  "pool",
  "cursor",
  "kilo",
  "augmentcode",
  "bob",
  "qwencode",
  "tabnine",
  "continue",
  "antigravity-cli",
  "warp",
  "warpcli",
  "deepagents",
  "fx",
  "gitlabduo",
  "zcode",
  "zed",
  "amp",
  "vibe",
  "rovo",
  "rovodev",
  "goose",
  "grokbuild",
  "takt",
  "hermesagent",
  "kimi-code",
  "reasonix",
  "devin",
  "factorydroid",
  "junie",
  "lettacode",
  "qoder",
  "qodercn",
  "trae",
  "kiro-cli",
  "kiro-ide",
  "deepcode",
  "maki",
  "kimchi",
] as const;

describe("E2E: permissions", () => {
  const { getTestDir } = useTestDirectory();

  it("generate matrix must cover every native permissions tool target", () => {
    assertGenerateMatrixCoversTargets({
      processor: PermissionsProcessor,
      testedTargets: permissionsGenerateTargets,
    });
  });

  it.each([
    { target: "antigravity-ide", relativePaths: [[".antigravity", "settings.json"]] },
    { target: "factorydroid", relativePaths: [[".factory", "settings.json"]] },
    { target: "copilot", relativePaths: [[".vscode", "settings.json"]] },
    // Zoo Code shares that workspace settings file, under its own `zoo-code.*`
    // command-list keys, and Roo Code under the `roo-cline.*` spelling.
    { target: "zoocode", relativePaths: [[".vscode", "settings.json"]] },
    { target: "roo", relativePaths: [[".vscode", "settings.json"]] },
    // `.github/copilot/settings.json` is upstream's committed repository
    // settings file, so an empty payload must not leave a bare `{}` behind.
    { target: "copilotcli", relativePaths: [[".github", "copilot", "settings.json"]] },
    { target: "codebuddy", relativePaths: [[".codebuddy", "settings.json"]] },
    // The Codewhale repo constitution carries repo policy rulesync does not own.
    { target: "codewhale", relativePaths: [[".codewhale", "constitution.json"]] },
    { target: "commandcode", relativePaths: [[".commandcode", "settings.json"]] },
    { target: "lettacode", relativePaths: [[".letta", "settings.json"]] },
    { target: "qoder", relativePaths: [[".qoder", "settings.json"]] },
    { target: "qodercn", relativePaths: [[".qoder", "settings.json"]] },
    // opencode writes the `.jsonc` twin when neither file exists yet, so both
    // spellings must stay absent.
    { target: "opencode", relativePaths: [["opencode.json"], ["opencode.jsonc"]] },
    { target: "opencodev1", relativePaths: [["opencode.json"], ["opencode.jsonc"]] },
    {
      target: "mimocode",
      relativePaths: [
        [".mimocode", "mimocode.json"],
        [".mimocode", "mimocode.jsonc"],
      ],
    },
  ])(
    "should not create the shared $target config file when the permissions payload is empty",
    async ({ target, relativePaths }) => {
      const testDir = getTestDir();

      // A permissions file whose categories map to nothing this tool models, so
      // the merge payload for the shared config file comes out empty. These
      // paths are deliberately not gitignored, so creating them would leave
      // untracked files with no content behind after every generate.
      await writeFileContent(
        join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
        JSON.stringify({ permission: {} }, null, 2),
      );

      await runGenerate({ target, features: "permissions" });

      for (const relativePath of relativePaths) {
        expect(await fileExists(join(testDir, ...relativePath))).toBe(false);
      }
    },
  );

  it.each([{ features: "permissions" }, { features: "mcp" }])(
    "should fail $features generation on a malformed .vibe/config.toml instead of reporting success",
    async ({ features }) => {
      const testDir = getTestDir();

      await writeFileContent(join(testDir, ".vibe", "config.toml"), "mcp: [unclosed");
      await writeFileContent(
        join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
        JSON.stringify({ permission: { bash: { "*": "allow" } } }),
      );
      await writeFileContent(
        join(testDir, ".rulesync", "mcp.json"),
        JSON.stringify({ mcpServers: { srv: { command: "node" } } }),
      );

      // Both features read the same shared file and must agree on what a
      // malformed file means: fail the run, never a silent "up to date".
      await expect(runGenerate({ target: "vibe", features })).rejects.toMatchObject({
        code: 1,
      });
    },
  );

  it("should generate rovodev permissions into the repo-committed .rovodev/config.yml", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { bash: { "*": "ask", "git status": "allow" } } }, null, 2),
    );

    await runGenerate({ target: "rovodev", features: "permissions" });

    const content = await readFileContent(join(testDir, ".rovodev", "config.yml"));
    expect(content).toContain("toolPermissions");
    expect(content).toContain("default: ask");
  });

  it("should generate and import codewhale permissions in .codewhale/constitution.json", async () => {
    const testDir = getTestDir();
    const constitutionPath = join(testDir, ".codewhale", "constitution.json");

    // Repo policy and hand-written invariants survive the regenerate.
    await writeFileContent(
      constitutionPath,
      JSON.stringify({
        authority: ["current user request", "AGENTS.md"],
        protected_invariants: [
          "Keep the wire format stable.",
          { text: "Release notes need human review.", paths: ["CHANGELOG.md"] },
        ],
      }),
    );
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            write: { "crates/protocol/**": "deny", "src/**": "allow" },
            edit: { "CHANGELOG.md": "ask" },
            bash: { "rm *": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "codewhale", features: "permissions" });

    expect(JSON.parse(await readFileContent(constitutionPath))).toEqual({
      authority: ["current user request", "AGENTS.md"],
      protected_invariants: [
        "Keep the wire format stable.",
        { text: "Release notes need human review.", paths: ["CHANGELOG.md"] },
        {
          text: "rulesync permissions: writes to crates/protocol/** are denied",
          paths: ["crates/protocol/**"],
          action: "block",
          managed_by: "rulesync",
        },
      ],
    });

    await runImport({ target: "codewhale", features: "permissions" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    // The constitution reads back as what a generate of the canonical file
    // gives, so the import changes nothing: CodeWhale cannot carry the
    // `src/**` allow, which is no change made in CodeWhale.
    expect(imported.permission).toEqual({
      write: { "crates/protocol/**": "deny", "src/**": "allow" },
      edit: { "CHANGELOG.md": "ask" },
      bash: { "rm *": "deny" },
    });
  });

  it("should disable shell in the codewhale project config overlay when every shell command is denied", async () => {
    const testDir = getTestDir();
    const configPath = join(testDir, ".codewhale", "config.toml");

    // The user's other overlay keys survive the regenerate.
    await writeFileContent(configPath, 'model = "deepseek-v4-pro"\n');
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { bash: { "*": "deny" } } }, null, 2),
    );

    await runGenerate({ target: "codewhale", features: "permissions" });

    expect(smolToml.parse(await readFileContent(configPath))).toEqual({
      model: "deepseek-v4-pro",
      allow_shell: false,
    });

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: {} }, null, 2),
    );
    await runImport({ target: "codewhale", features: "permissions" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(imported.permission).toEqual({ bash: { "*": "deny" } });
  });

  it("should generate claudecode permissions into .claude/settings.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git status *": "allow", "rm *": "deny" },
            read: { ".env": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "claudecode", features: "permissions" });

    const content = JSON.parse(await readFileContent(join(testDir, ".claude", "settings.json")));
    expect(content.permissions.allow).toContain("Bash(git status *)");
    expect(content.permissions.deny).toContain("Bash(rm *)");
    expect(content.permissions.deny).toContain("Read(.env)");
    // The gateway points every settings file it writes at the published schema.
    expect(Object.keys(content)[0]).toBe("$schema");
    expect(content.$schema).toBe(CLAUDECODE_SETTINGS_SCHEMA_URL);
  });

  it.each([{ target: "kiro-cli" }, { target: "kiro-ide" }])(
    "should generate $target permissions into .kiro/agents/default.json",
    async ({ target }) => {
      const testDir = getTestDir();

      await writeFileContent(
        join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
        JSON.stringify(
          {
            permission: {
              bash: { "git *": "allow", "rm *": "deny" },
              read: { "src/**": "allow" },
            },
          },
          null,
          2,
        ),
      );

      // kiro-cli and kiro-ide write the universal (V2 + V3) agent config: the
      // CLI 2.x fields plus the capability-based permissions.rules block.
      await runGenerate({ target, features: "permissions" });

      const content = JSON.parse(
        await readFileContent(join(testDir, ".kiro", "agents", "default.json")),
      );
      expect(content.toolsSettings.shell.allowedCommands).toContain("git *");
      expect(content.toolsSettings.shell.deniedCommands).toContain("rm *");
      expect(content.toolsSettings.read.allowedPaths).toContain("src/**");
      expect(content.permissions.rules).toEqual([
        { capability: "shell", match: ["git *"], effect: "allow" },
        { capability: "shell", match: ["rm *"], effect: "deny" },
        { capability: "fs_read", match: ["src/**"], effect: "allow" },
      ]);
    },
  );

  it.each([{ target: "kiro-cli" }, { target: "kiro-ide" }])(
    "should generate and import the $target sandbox in .kiro/settings/sandbox.json",
    async ({ target }) => {
      const testDir = getTestDir();
      const sandboxPath = join(testDir, ".kiro", "settings", "sandbox.json");
      const sandbox = { enabled: true, networkAccess: "DEFAULT_BLOCKED", fsMode: "block" };
      await writeFileContent(
        join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
        JSON.stringify({ permission: {}, kiro: { sandbox } }),
      );

      await runGenerate({ target, features: "permissions" });
      expect(JSON.parse(await readFileContent(sandboxPath))).toEqual(sandbox);

      await writeFileContent(
        sandboxPath,
        JSON.stringify({ ...sandbox, mcpSandboxing: true, fsMode: undefined }),
      );
      await runImport({ target, features: "permissions" });
      const imported = JSON.parse(
        await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
      );
      expect(imported.kiro.sandbox).toEqual({
        enabled: true,
        networkAccess: "DEFAULT_BLOCKED",
        mcpSandboxing: true,
      });
    },
  );

  it("should generate opencode permissions from .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "ask", "git *": "allow" },
            read: { ".env": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "opencode", features: "permissions" });

    // OpenCode V2 reads an ordered `permissions` array.
    const content = JSON.parse(await readFileContent(join(testDir, "opencode.jsonc")));
    expect(content.permission).toBeUndefined();
    expect(content.permissions).toEqual([
      { action: "shell", resource: "*", effect: "ask" },
      { action: "shell", resource: "git *", effect: "allow" },
      { action: "read", resource: ".env", effect: "deny" },
    ]);
  });

  it("should generate opencodev1 permissions from .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "ask", "git *": "allow" },
            read: { ".env": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "opencodev1", features: "permissions" });

    const content = JSON.parse(await readFileContent(join(testDir, "opencode.jsonc")));
    expect(content.permission.bash["git *"]).toBe("allow");
    expect(content.permission.read[".env"]).toBe("deny");
  });

  it("should generate mimocode permissions from .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "ask", "git *": "allow" },
            read: { ".env": "deny" },
          },
          mimocode: { permission: { doom_loop: "deny" } },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "mimocode", features: "permissions" });

    const content = JSON.parse(await readFileContent(join(testDir, ".mimocode", "mimocode.jsonc")));
    expect(content.permission.bash["git *"]).toBe("allow");
    expect(content.permission.read[".env"]).toBe("deny");
    expect(content.permission.doom_loop).toBe("deny");
  });

  // OpenCode 1.x, MiMo Code and Kilo apply the last matching rule, so a file
  // an older Rulesync wrote with a key's deny before its catch-all allow lets
  // the allow win. The same entries in the safe order are a different file.
  it.each([
    { target: "opencodev1", file: ["opencode.jsonc"] },
    { target: "mimocode", file: [".mimocode", "mimocode.jsonc"] },
    { target: "kilo", file: ["kilo.jsonc"] },
  ])(
    "should rewrite a $target file holding the generated rules in an unsafe order",
    async ({ target, file }) => {
      const testDir = getTestDir();
      const permission = { bash: { "rm *": "deny", "*": "allow" } };
      await writeFileContent(
        join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
        JSON.stringify({ permission }, null, 2),
      );
      const filePath = join(testDir, ...file);
      await writeFileContent(filePath, `${JSON.stringify({ permission }, null, 2)}\n`);

      await expect(
        runGenerate({ target, features: "permissions", check: true }),
      ).rejects.toMatchObject({ code: 1 });

      await runGenerate({ target, features: "permissions" });
      const written = JSON.parse(await readFileContent(filePath));
      expect(Object.entries(written.permission.bash)).toEqual([
        ["*", "allow"],
        ["rm *", "deny"],
      ]);

      await runGenerate({ target, features: "permissions", check: true });
    },
  );

  // OpenCode and its forks apply the last matching rule across keys, wildcard
  // tool keys included, so a `read*` allow written after `read` would
  // override its deny. A file an older Rulesync wrote that way is rewritten.
  it.each([
    { target: "opencodev1", file: ["opencode.jsonc"], v2: false },
    { target: "opencode", file: ["opencode.jsonc"], v2: true },
    { target: "mimocode", file: [".mimocode", "mimocode.jsonc"], v2: false },
    { target: "kilo", file: ["kilo.jsonc"], v2: false },
  ])(
    "should write a $target wildcard category key before the keys it matches",
    async ({ target, file, v2 }) => {
      const testDir = getTestDir();
      await writeFileContent(
        join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
        JSON.stringify({
          permission: { read: { "**/.ssh/**": "deny" }, "read*": { "*": "allow" } },
        }),
      );
      const filePath = join(testDir, ...file);
      // The order an earlier Rulesync wrote.
      await writeFileContent(
        filePath,
        `${JSON.stringify(
          v2
            ? {
                permissions: [
                  { action: "read", resource: "**/.ssh/**", effect: "deny" },
                  { action: "read*", resource: "*", effect: "allow" },
                ],
              }
            : { permission: { read: { "**/.ssh/**": "deny" }, "read*": "allow" } },
          null,
          2,
        )}\n`,
      );

      await expect(
        runGenerate({ target, features: "permissions", check: true }),
      ).rejects.toMatchObject({ code: 1 });

      await runGenerate({ target, features: "permissions" });
      const written = JSON.parse(await readFileContent(filePath));
      if (v2) {
        expect(written.permissions).toEqual([
          { action: "read*", resource: "*", effect: "allow" },
          { action: "read", resource: "**/.ssh/**", effect: "deny" },
        ]);
      } else {
        expect(Object.keys(written.permission)).toEqual(["read*", "read"]);
        expect(written.permission.read).toEqual({ "**/.ssh/**": "deny" });
      }

      await runGenerate({ target, features: "permissions", check: true });
    },
  );

  // A key written before the `*` key yielded to its catch-all deny, so its
  // ask decides nothing there: restated into a key written after `*` as an
  // ask, it would override that deny for `~/.ssh` instead.
  it.each([
    { target: "opencodev1", file: ["opencode.jsonc"] },
    { target: "mimocode", file: [".mimocode", "mimocode.jsonc"] },
    { target: "kilo", file: ["kilo.jsonc"] },
  ])(
    "should restate a $target ask of a key written before the all-tools deny as a deny",
    async ({ target, file }) => {
      const testDir = getTestDir();
      await writeFileContent(
        join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
        JSON.stringify({
          permission: {
            "read*": { "**/.ssh/**": "ask" },
            "*": { "*": "deny" },
            read: { "src/**": "allow" },
          },
        }),
      );

      await runGenerate({ target, features: "permissions" });

      const written = JSON.parse(await readFileContent(join(testDir, ...file)));
      expect(written.permission.read).toEqual({ "src/**": "allow", "**/.ssh/**": "deny" });
    },
  );

  it("should rewrite copilot URL auto-approvals held in an unsafe order", async () => {
    const testDir = getTestDir();
    // VS Code applies the first matching URL pattern, so the `false` entry
    // has to come before the broader `true` one.
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: { webfetch: { "https://*": "allow", "https://evil.example/*": "deny" } },
      }),
    );
    const filePath = join(testDir, ".vscode", "settings.json");
    await writeFileContent(
      filePath,
      [
        "{",
        "  // Kept.",
        '  "editor.tabSize": 2,',
        '  "chat.tools.urls.autoApprove": { "https://*": true, "https://evil.example/*": false }',
        "}",
      ].join("\n"),
    );

    await expect(
      runGenerate({ target: "copilot", features: "permissions", check: true }),
    ).rejects.toMatchObject({ code: 1 });

    await runGenerate({ target: "copilot", features: "permissions" });
    const written = await readFileContent(filePath);
    expect(written).toContain("// Kept.");
    expect(Object.entries(parseJsonc(written)["chat.tools.urls.autoApprove"])).toEqual([
      ["https://evil.example/*", false],
      ["https://*", true],
    ]);

    await runGenerate({ target: "copilot", features: "permissions", check: true });
  });

  it("should rewrite a deepcode file holding equally specific rules in an unsafe order", async () => {
    const testDir = getTestDir();
    // `git *` and `*push` are equally specific to DeepCode, so their order in
    // the file decides `git push`: the deny has to come last.
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { bash: { "git *": "deny", "*push": "ask" } } }),
    );
    const filePath = join(testDir, "deepcode_config.json");
    await writeFileContent(
      filePath,
      JSON.stringify({ security: { permissions: { bash: { "git *": "deny", "*push": "ask" } } } }),
    );

    await expect(
      runGenerate({ target: "deepcode", features: "permissions", check: true }),
    ).rejects.toMatchObject({ code: 1 });

    await runGenerate({ target: "deepcode", features: "permissions" });
    const written = JSON.parse(await readFileContent(filePath));
    expect(Object.entries(written.security.permissions.bash)).toEqual([
      ["*push", "ask"],
      ["git *", "deny"],
    ]);

    await runGenerate({ target: "deepcode", features: "permissions", check: true });
  });

  it("should keep a permissions file whose order carries no meaning up to date in any key order", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { bash: { "*": "ask", "git *": "allow" } } }),
    );
    await runGenerate({ target: "opencode", features: "permissions" });
    const filePath = join(testDir, "opencode.jsonc");
    const generated = JSON.parse(await readFileContent(filePath));
    // OpenCode 2.x reads the ordered `permissions` array, not object key order.
    const reordered = {
      permissions: generated.permissions.map((rule: Record<string, string>) =>
        Object.fromEntries(Object.entries(rule).toReversed()),
      ),
    };
    await writeFileContent(filePath, `// A comment.\n${JSON.stringify(reordered)}\n`);

    await runGenerate({ target: "opencode", features: "permissions", check: true });
  });

  it("should apply a tool-scoped {toolname}.permission block only to that tool", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow" },
            read: { ".env": "deny" },
          },
          claudecode: {
            // Replaces the shared `bash` category for Claude Code only.
            permission: { bash: { "rm *": "deny" } },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "claudecode", features: "permissions" });
    await runGenerate({ target: "opencode", features: "permissions" });

    // Claude Code sees the tool-scoped bash category (replaced wholesale)
    // plus the untouched shared read category.
    const claude = JSON.parse(await readFileContent(join(testDir, ".claude", "settings.json")));
    expect(claude.permissions.deny).toContain("Bash(rm *)");
    expect(claude.permissions.deny).toContain("Read(.env)");
    expect(claude.permissions.allow ?? []).not.toContain("Bash(git *)");

    // OpenCode still sees the shared bash category.
    const opencode = JSON.parse(await readFileContent(join(testDir, "opencode.jsonc")));
    expect(opencode.permissions).toContainEqual({
      action: "shell",
      resource: "git *",
      effect: "allow",
    });
  });

  it("should generate permissions from permissions.jsonc (preferred over permissions.json)", async () => {
    const testDir = getTestDir();

    // The stale .json variant must lose to the .jsonc variant.
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_LEGACY_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { bash: { "npm *": "allow" } } }),
    );
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      `{
        // JSONC source with comments and trailing commas
        "permission": {
          "bash": { "git *": "allow", },
        },
      }`,
    );

    await runGenerate({ target: "claudecode", features: "permissions" });

    const content = JSON.parse(await readFileContent(join(testDir, ".claude", "settings.json")));
    expect(content.permissions.allow).toContain("Bash(git *)");
    expect(content.permissions.allow).not.toContain("Bash(npm *)");
  });

  it("should not write zed permissions into the project .zed/settings.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { bash: { "rm *": "deny" } } }, null, 2),
    );

    await runGenerate({ target: "zed", features: "permissions" });

    // Zed reads no `agent` key from project settings, so permissions are
    // global-only and nothing is written to the project file.
    expect(await fileExists(join(testDir, ".zed", "settings.json"))).toBe(false);
  });

  it("should generate amp permissions into .amp/settings.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            edit_file: { "*": "deny" },
            "builtin:Bash": { "*": "deny" },
            read_file: { "*": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "amp", features: "permissions" });

    const content = JSON.parse(await readFileContent(join(testDir, ".amp", "settings.json")));
    // Whole-tool deny rules map to disabled tool names verbatim (including the
    // `builtin:` prefix); Amp removed `amp.permissions`, so it is not written.
    expect(content["amp.tools.disable"]).toEqual(["builtin:Bash", "edit_file"]);
    expect(content["amp.permissions"]).toBeUndefined();

    // Every rule is enforced by the rulesync-owned plugin's tool.call handler.
    const plugin = await readFileContent(
      join(testDir, ".amp", "plugins", "rulesync-permissions.ts"),
    );
    expect(plugin).toContain('amp.on("tool.call"');
    expect(plugin).toContain('"tool": "read_file"');
    expect(plugin).toContain('"tool": "edit_file"');
  });

  it("should generate and import Kimi Code project permissions in .kimi-code/local.toml", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {
          bash: { "git status *": "allow", "rm *": "deny" },
          read: { "*": "allow" },
        },
      }),
    );
    await writeFileContent(
      join(testDir, ".kimi-code", "local.toml"),
      '[workspace]\nadditional_dir = ["/tmp/shared"]\n',
    );

    await runGenerate({ target: "kimi-code", features: "permissions" });

    const generated = smolToml.parse(
      await readFileContent(join(testDir, ".kimi-code", "local.toml")),
    );
    expect(generated).toEqual({
      workspace: { additional_dir: ["/tmp/shared"] },
      permission: {
        rules: [
          { decision: "deny", pattern: "Bash(rm *)", scope: "project" },
          { decision: "allow", pattern: "Bash(git status *)", scope: "project" },
          { decision: "allow", pattern: "Read", scope: "project" },
        ],
      },
    });
    expect(await fileExists(join(testDir, ".kimi-code", "config.toml"))).toBe(false);

    await runImport({ target: "kimi-code", features: "permissions" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(imported["kimi-code"].rules).toEqual([
      { decision: "deny", pattern: "Bash(rm *)", scope: "project" },
      { decision: "allow", pattern: "Bash(git status *)", scope: "project" },
      { decision: "allow", pattern: "Read", scope: "project" },
    ]);
  });

  it("should generate devin permissions into .devin/config.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            read: { "src/**": "allow" },
            write: { "*.lock": "deny" },
            bash: { git: "allow", "rm *": "deny", "*": "ask" },
            webfetch: { "https://api.github.com/*": "allow" },
            websearch: { "*": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "devin", features: "permissions" });

    const content = JSON.parse(await readFileContent(join(testDir, ".devin", "config.json")));
    // Canonical categories map to Devin scope matchers; `*` collapses to the bare scope.
    expect(content.permissions.allow).toContain("Read(src/**)");
    expect(content.permissions.allow).toContain("Exec(git)");
    expect(content.permissions.allow).toContain("Fetch(https://api.github.com/*)");
    expect(content.permissions.deny).toContain("Write(*.lock)");
    expect(content.permissions.deny).toContain("Exec(rm *)");
    // `websearch` maps to Devin's bare `web_search` tool name, which has no matcher.
    expect(content.permissions.deny).toContain("web_search");
    expect(content.permissions.ask).toContain("Exec");
  });

  it("should generate codexcli permissions into .codex/config.toml", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git status": "allow", "npm publish": "ask", "rm -rf": "deny" },
            read: {
              "**/*.tf": "deny",
              "src/**": "allow",
              "/workspace/project/**": "allow",
              "/workspace/project/.env": "deny",
            },
            write: { "docs/**": "allow", "/workspace/project/src/**": "allow" },
            webfetch: { "github.com": "allow", "example.com": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "codexcli", features: "permissions" });

    const parsed = smolToml.parse(await readFileContent(join(testDir, ".codex", "config.toml")));
    const table = toTable(parsed);
    expect(table.default_permissions).toBe("rulesync");
    expect(table.approval_policy).toBe("on-request");
    expect(table.approvals_reviewer).toBe("auto_review");
    const permissions = toTable(table.permissions);
    const rulesyncProfile = toTable(permissions.rulesync);
    expect(rulesyncProfile.extends).toBe(":workspace");
    const filesystem = toTable(rulesyncProfile.filesystem);
    const network = toTable(rulesyncProfile.network);
    const domains = toTable(network.domains);
    const workspaceRoots = toTable(filesystem[":workspace_roots"]);
    expect(filesystem[":minimal"]).toBe("read");
    expect(filesystem["/workspace/project/**"]).toBe("read");
    expect(filesystem["/workspace/project/src/**"]).toBe("write");
    expect(filesystem.glob_scan_max_depth).toBe(8);
    expect(workspaceRoots["**/*.tf"]).toBe("deny");
    expect(workspaceRoots["src/**"]).toBe("read");
    expect(workspaceRoots["docs/**"]).toBe("write");
    // Default `.git` carve-out (suppressed only by codexcli.git_write_rules: false).
    expect(workspaceRoots[".git/**"]).toBe("write");
    expect(workspaceRoots[".git/config"]).toBeUndefined();
    expect(domains["github.com"]).toBe("allow");

    const rulesContent = await readFileContent(join(testDir, ".codex", "rules", "rulesync.rules"));
    expect(rulesContent).toContain('pattern = ["git", "status"]');
    expect(rulesContent).toContain('decision = "allow"');
    expect(rulesContent).toContain('pattern = ["npm", "publish"]');
    expect(rulesContent).toContain('decision = "prompt"');
    expect(rulesContent).toContain('pattern = ["rm", "-rf"]');
    expect(rulesContent).toContain('decision = "forbidden"');
  });

  it("should round-trip a codexcli profile without a base, its glob depth and its network", async () => {
    const testDir = getTestDir();
    const permissionsPath = join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
    const source = {
      permission: {
        read: { ".": "allow", "**/*.pem": "deny" },
        edit: { ".": "allow", "**/*.pem": "deny" },
      },
      codexcli: {
        approval_policy: "on-request",
        approvals_reviewer: "auto_review",
        base_permission_profile: "none",
        glob_scan_max_depth: 256,
        network_enabled: true,
      },
    };
    await writeFileContent(permissionsPath, JSON.stringify(source));

    await runGenerate({ target: "codexcli", features: "permissions" });

    const configPath = join(testDir, ".codex", "config.toml");
    const generated = await readFileContent(configPath);
    expect(toTable(toTable(smolToml.parse(generated)).permissions).rulesync).toEqual({
      filesystem: {
        ":minimal": "read",
        glob_scan_max_depth: 256,
        ":workspace_roots": { ".": "write", "**/*.pem": "deny" },
      },
      network: { enabled: true },
    });

    await removeFile(permissionsPath);
    await runImport({ target: "codexcli", features: "permissions" });
    expect(JSON.parse(await readFileContent(permissionsPath))).toEqual(source);

    await runGenerate({ target: "codexcli", features: "permissions" });
    expect(await readFileContent(configPath)).toBe(generated);
  });

  it("should generate Codex-only settings from JSONC when shared permissions are empty", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, ".codex", "config.toml"),
      `model = "gpt-5"

[features]
web_search_request = true
`,
    );
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      `{
  "$schema": "${RULESYNC_PERMISSIONS_SCHEMA_URL}",
  "permission": {},
  "codexcli": {
    "base_permission_profile": ":danger-full-access",
    "approvals_reviewer": "auto_review",
    "approval_policy": "on-request",
  }
}
`,
    );

    await runGenerate({ target: "codexcli", features: "permissions" });

    const parsed = smolToml.parse(await readFileContent(join(testDir, ".codex", "config.toml")));
    const table = toTable(parsed);
    expect(table.default_permissions).toBe(":danger-full-access");
    expect(table.approval_policy).toBe("on-request");
    expect(table.approvals_reviewer).toBe("auto_review");
    expect(table.model).toBe("gpt-5");
    expect(toTable(table.features).web_search_request).toBe(true);
    expect(table.permissions).toBeUndefined();
  });

  it("should generate cursor permissions into .cursor/cli.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm -rf *": "deny" },
            read: { "src/**": "allow" },
            webfetch: { "github.com": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "cursor", features: "permissions" });

    const generated = JSON.parse(await readFileContent(join(testDir, ".cursor", "cli.json")));
    expect(generated.permissions.allow).toEqual(
      expect.arrayContaining(["Shell(git *)", "Read(src/**)", "WebFetch(github.com)"]),
    );
    expect(generated.permissions.deny).toEqual(expect.arrayContaining(["Shell(rm -rf *)"]));
  });

  it("should generate the cursor IDE allowlists into .cursor/permissions.json when opted in", async () => {
    const testDir = getTestDir();
    const permissionsJsonPath = join(testDir, ".cursor", "permissions.json");

    // A hand-written autoRun block must survive, and repeated runs must be stable.
    await writeFileContent(
      permissionsJsonPath,
      JSON.stringify({ autoRun: { block_instructions: ["Review deletes."] } }, null, 2),
    );
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "git push *": "ask", "pnpm *": "allow" },
            mcp__github__list_issues: { "*": "allow" },
          },
          cursor: { ideAllowlists: true },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "cursor", features: "permissions" });
    const first = await readFileContent(permissionsJsonPath);
    await runGenerate({ target: "cursor", features: "permissions" });
    expect(await readFileContent(permissionsJsonPath)).toBe(first);

    expect(JSON.parse(first)).toEqual({
      autoRun: { block_instructions: ["Review deletes."] },
      terminalAllowlist: ["pnpm"],
      mcpAllowlist: ["github:list_issues"],
    });
    const cliJson = JSON.parse(await readFileContent(join(testDir, ".cursor", "cli.json")));
    expect(cliJson.ideAllowlists).toBeUndefined();
  });

  it("should generate copilotcli permissions into .github/copilot/settings.json", async () => {
    const testDir = getTestDir();

    // Pre-existing repository settings owned by the user must survive the merge.
    await writeFileContent(
      join(testDir, ".github", "copilot", "settings.json"),
      JSON.stringify({ model: "claude-sonnet-4.5" }, null, 2),
    );

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            webfetch: {
              "https://evil.example.com/*": "deny",
              // Repository settings accept no `allowedUrls`, so this is dropped
              // with a warning instead of being written to an ignored key.
              "https://docs.example.com/*": "allow",
            },
            bash: { "git *": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "copilotcli", features: "permissions" });

    const generated = JSON.parse(
      await readFileContent(join(testDir, ".github", "copilot", "settings.json")),
    );
    expect(generated.deniedUrls).toEqual(["https://evil.example.com/*"]);
    expect(generated.allowedUrls).toBeUndefined();
    expect(generated.model).toBe("claude-sonnet-4.5");
  });

  it("should generate codebuddy permissions into .codebuddy/settings.json", async () => {
    const testDir = getTestDir();

    // Pre-existing settings owned by the user (and by the hooks feature) must
    // survive the merge, including the siblings of the rule lists.
    await writeFileContent(
      join(testDir, ".codebuddy", "settings.json"),
      JSON.stringify(
        {
          model: "gpt-5",
          hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] },
          permissions: { defaultMode: "acceptEdits", allow: ["Bash(stale)", "WebSearch"] },
        },
        null,
        2,
      ),
    );

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git:*": "allow", "rm -rf *": "deny", "npm publish *": "ask" },
            read: { "*": "allow" },
            write: { ".env*": "deny" },
            webfetch: { "domain:docs.example.com": "allow" },
            mcp: { "*": "deny" },
            mcp__github: { "*": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "codebuddy", features: "permissions" });

    const generated = JSON.parse(
      await readFileContent(join(testDir, ".codebuddy", "settings.json")),
    );
    expect(generated.model).toBe("gpt-5");
    expect(generated.hooks.Stop).toHaveLength(1);
    expect(generated.permissions).toEqual({
      defaultMode: "acceptEdits",
      allow: [
        "WebSearch",
        "Bash(git:*)",
        "Read",
        "WebFetch(domain:docs.example.com)",
        "mcp__github",
      ],
      ask: ["Bash(npm publish *)"],
      deny: ["Bash(rm -rf *)", "Write(.env*)", "mcp__*"],
    });
  });

  it("should generate commandcode permissions into .commandcode/settings.json", async () => {
    const testDir = getTestDir();

    // Pre-existing settings owned by the user (and by the hooks feature) must
    // survive the merge, including the siblings of `permissions` itself.
    await writeFileContent(
      join(testDir, ".commandcode", "settings.json"),
      JSON.stringify(
        {
          model: "gpt-5",
          hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] },
          permissions: { defaultMode: "acceptEdits", allow: ["Shell(stale *)", "edit_file"] },
        },
        null,
        2,
      ),
    );

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm -rf *": "deny", "npm publish *": "ask" },
            read: { "*": "allow" },
            write: { ".env*": "deny" },
            webfetch: { "https://docs.example.com/*": "allow" },
            mcp__github__get_issue: { "*": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "commandcode", features: "permissions" });

    const generated = JSON.parse(
      await readFileContent(join(testDir, ".commandcode", "settings.json")),
    );
    expect(generated.model).toBe("gpt-5");
    expect(generated.hooks.Stop).toHaveLength(1);
    expect(generated.permissions).toEqual({
      defaultMode: "acceptEdits",
      allow: [
        "Read",
        "Shell(git *)",
        "WebFetch(https://docs.example.com/*)",
        "edit_file",
        "mcp__github__get_issue",
      ],
      ask: ["Shell(npm publish *)"],
      deny: ["Shell(rm -rf *)", "Write(.env*)"],
    });
  });

  it("should generate lettacode permissions into .letta/settings.json", async () => {
    const testDir = getTestDir();

    // Pre-existing settings owned by the user (and by the hooks feature) must
    // survive the merge, including the siblings of the rule lists.
    await writeFileContent(
      join(testDir, ".letta", "settings.json"),
      JSON.stringify(
        {
          model: "auto",
          hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] },
          permissions: { mode: "acceptEdits", allow: ["Bash(stale:*)", "Task"] },
        },
        null,
        2,
      ),
    );

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm -rf *": "deny", "npm publish": "ask" },
            read: { "*": "allow" },
            write: { ".env*": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "lettacode", features: "permissions" });

    const generated = JSON.parse(await readFileContent(join(testDir, ".letta", "settings.json")));
    expect(generated.model).toBe("auto");
    expect(generated.hooks.Stop).toHaveLength(1);
    // Canonical `ask` lands in `alwaysAsk`, which Letta Code checks before `allow`.
    expect(generated.permissions).toEqual({
      mode: "acceptEdits",
      allow: ["Task", "Bash(git:*)", "Read"],
      alwaysAsk: ["Bash(npm publish)"],
      deny: ["Bash(rm -rf:*)", "Write(.env*)"],
    });
  });

  it("should generate qoder permissions into .qoder/settings.json", async () => {
    const testDir = getTestDir();

    // Pre-existing settings owned by the user (and by the hooks feature) must
    // survive the merge, including the siblings of the rule lists.
    await writeFileContent(
      join(testDir, ".qoder", "settings.json"),
      JSON.stringify(
        {
          model: "auto",
          hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] },
          permissions: {
            additionalDirectories: ["../shared"],
            allow: ["Bash(stale:*)", "NotebookEdit"],
          },
        },
        null,
        2,
      ),
    );

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm -rf *": "deny", "npm publish": "ask" },
            read: { "*": "allow" },
            write: { ".env*": "deny" },
            mcp__github__create_issue: { "*": "ask" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "qoder", features: "permissions" });

    const generated = JSON.parse(await readFileContent(join(testDir, ".qoder", "settings.json")));
    expect(generated.model).toBe("auto");
    expect(generated.hooks.Stop).toHaveLength(1);
    // A path-scoped `write` rule is written as `Edit(path)`, the form Qoder's
    // file-write checks match.
    expect(generated.permissions).toEqual({
      additionalDirectories: ["../shared"],
      allow: ["NotebookEdit", "Bash(git *)", "Read"],
      ask: ["Bash(npm publish)", "mcp__github__create_issue"],
      deny: ["Bash(rm -rf *)", "Edit(.env*)"],
    });
  });

  it("should generate copilot permissions into .vscode/settings.json", async () => {
    const testDir = getTestDir();

    // Pre-existing unrelated VS Code settings must survive the merge.
    await writeFileContent(
      join(testDir, ".vscode", "settings.json"),
      JSON.stringify({ "editor.tabSize": 2 }, null, 2),
    );

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm -rf *": "deny", "npm *": "ask" },
            // Non-terminal categories have no autoApprove representation.
            read: { "src/**": "allow" },
          },
          copilot: { defaultPermissionMode: "autoApprove" },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "copilot", features: "permissions" });

    const generated = JSON.parse(await readFileContent(join(testDir, ".vscode", "settings.json")));
    // `ask` is written as `false` too, so no broader `true` entry can
    // auto-approve it.
    expect(generated["chat.tools.terminal.autoApprove"]).toEqual({
      "git *": true,
      "rm -rf *": false,
      "npm *": false,
    });
    expect(generated["chat.permissions.default"]).toBe("autoApprove");
    expect(generated["chat.defaultConfiguration"]).toEqual({ approvals: "allowAll" });
    expect(generated["editor.tabSize"]).toBe(2);
  });

  it("should generate zoocode permissions into .vscode/settings.json", async () => {
    const testDir = getTestDir();

    // A pre-existing unrelated setting, a Copilot-owned key and the archived
    // Roo lineage's own pair must all survive: the three targets share
    // `.vscode/settings.json` and own disjoint keys in it.
    await writeFileContent(
      join(testDir, ".vscode", "settings.json"),
      JSON.stringify(
        {
          "editor.tabSize": 2,
          "chat.tools.terminal.autoApprove": { "git status": true },
          "roo-cline.allowedCommands": ["npm run "],
        },
        null,
        2,
      ),
    );

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git ": "allow", "rm -rf": "deny", "npm ": "ask" },
            // Zoo Code gates terminal commands only; other categories have no
            // workspace-settable counterpart.
            read: { "src/**": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "zoocode", features: "permissions" });

    const generated = JSON.parse(await readFileContent(join(testDir, ".vscode", "settings.json")));
    expect(generated["zoo-code.allowedCommands"]).toEqual(["git "]);
    expect(generated["zoo-code.deniedCommands"]).toEqual(["rm -rf"]);
    expect(generated["roo-cline.allowedCommands"]).toEqual(["npm run "]);
    expect(generated["editor.tabSize"]).toBe(2);
    expect(generated["chat.tools.terminal.autoApprove"]).toEqual({ "git status": true });
  });

  it("should generate roo permissions into .vscode/settings.json", async () => {
    const testDir = getTestDir();

    // Both other owners of this file must survive untouched: Copilot's
    // `chat.tools.*` key and Zoo Code's `zoo-code.*` pair, which spells the same
    // two lists for the post-fork lineage.
    await writeFileContent(
      join(testDir, ".vscode", "settings.json"),
      JSON.stringify(
        {
          "editor.tabSize": 2,
          "chat.tools.terminal.autoApprove": { "git status": true },
          "zoo-code.allowedCommands": ["npm run "],
        },
        null,
        2,
      ),
    );

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git ": "allow", "rm -rf": "deny", "npm ": "ask" },
            // Roo Code gates terminal commands only; other categories have no
            // workspace-settable counterpart.
            read: { "src/**": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "roo", features: "permissions" });

    const generated = JSON.parse(await readFileContent(join(testDir, ".vscode", "settings.json")));
    expect(generated["roo-cline.allowedCommands"]).toEqual(["git "]);
    expect(generated["roo-cline.deniedCommands"]).toEqual(["rm -rf"]);
    expect(generated["zoo-code.allowedCommands"]).toEqual(["npm run "]);
    expect(generated["editor.tabSize"]).toBe(2);
    expect(generated["chat.tools.terminal.autoApprove"]).toEqual({ "git status": true });
  });

  it("should generate kiro permissions into .kiro/agents/default.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm *": "deny" },
            read: { "src/**": "allow" },
            write: { "docs/**": "allow" },
            webfetch: { "*": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "kiro", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, ".kiro", "agents", "default.json")),
    );
    expect(content.toolsSettings.shell.allowedCommands).toContain("git *");
    expect(content.toolsSettings.shell.deniedCommands).toContain("rm *");
    expect(content.toolsSettings.read.allowedPaths).toContain("src/**");
    expect(content.toolsSettings.write.allowedPaths).toContain("docs/**");
    expect(content.allowedTools).toContain("web_fetch");
    // The deprecated alias stays on the CLI 2.x format.
    expect(content.permissions).toBeUndefined();
  });

  it("should generate kilo permissions into kilo.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "ask", "git *": "allow" },
            read: { ".env": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "kilo", features: "permissions" });

    const content = JSON.parse(await readFileContent(join(testDir, "kilo.jsonc")));
    expect(content.permission.bash["git *"]).toBe("allow");
    expect(content.permission.read[".env"]).toBe("deny");
  });

  it("should generate antigravity-ide permissions into .antigravity/settings.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm *": "deny" },
            read: { "src/**": "allow" },
            write: { "src/**": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "antigravity-ide", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, ".antigravity", "settings.json")),
    );
    expect(content.permissions.allow).toEqual(
      expect.arrayContaining(["command(git)", "read_file(src)", "write_file(src)"]),
    );
    expect(content.permissions.deny).toContain("command(rm)");
  });

  it("should import antigravity-ide permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".antigravity", "settings.json"),
      JSON.stringify(
        {
          permissions: {
            allow: ["command(git)", "read_file(src)"],
            deny: ["command(rm)"],
          },
        },
        null,
        2,
      ),
    );

    await runImport({ target: "antigravity-ide", features: "permissions" });

    const config = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(config.permission.bash["git *"]).toBe("allow");
    expect(config.permission.bash["rm *"]).toBe("deny");
    expect(config.permission.read["src"]).toBe("allow");
  });

  it("should generate augmentcode permissions into .augment/settings.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm *": "deny" },
            read: { "*": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "augmentcode", features: "permissions" });

    const content = JSON.parse(await readFileContent(join(testDir, ".augment", "settings.json")));
    const entries = augmentToolPermissionsOf(content);
    expect(
      entries.some(
        (e) =>
          e.toolName === "launch-process" &&
          e.shellInputRegex === "^git .*$" &&
          e.permission.type === "allow",
      ),
    ).toBe(true);
    expect(
      entries.some(
        (e) =>
          e.toolName === "launch-process" &&
          e.shellInputRegex === "^rm .*$" &&
          e.permission.type === "deny",
      ),
    ).toBe(true);
    expect(entries.some((e) => e.toolName === "view" && e.permission.type === "allow")).toBe(true);
  });

  it("should generate cline permissions into .cline/command-permissions.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm *": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "cline", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, ".cline", "command-permissions.json")),
    );
    expect(content.allow).toContain("git *");
    expect(content.deny).toContain("rm *");
    expect(content.allowRedirects).toBe(false);
  });

  it("should generate factorydroid permissions into .factory/settings.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm *": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "factorydroid", features: "permissions" });

    const content = JSON.parse(await readFileContent(join(testDir, ".factory", "settings.json")));
    expect(content.commandAllowlist).toContain("git *");
    expect(content.commandDenylist).toContain("rm *");
  });

  it("should generate qwencode permissions into .qwen/settings.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm *": "deny" },
            read: { ".env": "deny" },
            webfetch: { "github.com": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "qwencode", features: "permissions" });

    const content = JSON.parse(await readFileContent(join(testDir, ".qwen", "settings.json")));
    expect(content.permissions.allow).toContain("Bash(git *)");
    expect(content.permissions.allow).toContain("WebFetch(github.com)");
    expect(content.permissions.deny).toContain("Bash(rm *)");
    expect(content.permissions.deny).toContain("Read(.env)");
  });

  it("should generate crush permissions into crush.json tool lists", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "allow" },
            read: { "*": "allow" },
            webfetch: { "*": "deny" },
          },
        },
        null,
        2,
      ),
    );
    // Unrelated top-level keys of the shared config file must survive.
    await writeFileContent(
      join(testDir, "crush.json"),
      JSON.stringify({ options: { debug: true } }, null, 2),
    );

    await runGenerate({ target: "crush", features: "permissions" });

    // Crush has tool-wide lists only: catch-all allows become
    // `permissions.allowed_tools`, catch-all denies `options.disabled_tools`.
    const content = JSON.parse(await readFileContent(join(testDir, "crush.json")));
    expect(content.permissions.allowed_tools).toEqual(["bash", "view"]);
    expect(content.options.disabled_tools).toEqual(["fetch"]);
    expect(content.options.debug).toBe(true);
  });

  it("should generate zcode permissions into .zcode/config.json tool lists", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            read: { "*": "allow" },
            webfetch: { "*": "deny" },
          },
          zcode: { mode: "edit" },
        },
        null,
        2,
      ),
    );
    // The MCP servers in the shared config file must survive.
    await writeFileContent(
      join(testDir, ".zcode", "config.json"),
      JSON.stringify({ mcp: { servers: { a: { type: "stdio", command: "x" } } } }, null, 2),
    );

    await runGenerate({ target: "zcode", features: "permissions" });

    const content = JSON.parse(await readFileContent(join(testDir, ".zcode", "config.json")));
    expect(content).toEqual({
      mcp: { servers: { a: { type: "stdio", command: "x" } } },
      permission: { mode: "edit", allowedTools: ["Read"], disallowedTools: ["WebFetch"] },
    });
  });

  it("should generate crush bash pattern rules into crush.json command lists", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: {
              "go build": "allow",
              "kubectl get": "allow",
              "kubectl *": "deny",
              "helm *": "ask",
            },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "crush", features: "permissions" });

    // An exact allow becomes a safe command unless an ask/deny covers it
    // (`kubectl get` is withheld by `kubectl *`); a whole-command deny becomes a
    // blocked command; an ask is skipped, since blocking would refuse the
    // command's read-only forms outright.
    const content = JSON.parse(await readFileContent(join(testDir, "crush.json")));
    expect(content.permissions).toEqual({
      safe_commands: ["go build"],
      blocked_commands: ["kubectl"],
    });
  });

  it("should generate pool permissions into .poolside/settings.yaml", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm -rf *": "deny" },
            read: { "src/**": "allow", ".env": "deny" },
            edit: { "src/**": "allow" },
          },
        },
        null,
        2,
      ),
    );
    // Unrelated top-level keys of the shared settings file must survive.
    await writeFileContent(join(testDir, ".poolside", "settings.yaml"), "pool:\n  model: gpt\n");

    await runGenerate({ target: "pool", features: "permissions" });

    // Tool rules become `tools.<name>` allow/deny lists; file rules become
    // `paths` entries (read-only unless `write: true`).
    const content = load(await readFileContent(join(testDir, ".poolside", "settings.yaml")));
    expect(content).toEqual({
      pool: { model: "gpt" },
      tools: { shell: { allow: ["git *"], deny: ["rm -rf *"] } },
      paths: { allow: [{ path: "src/**", write: true }], deny: [{ path: ".env" }] },
    });
  });

  it("should generate tabnine permissions into .tabnine/agent/settings.json", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm -rf *": "deny" },
            read: { "*": "allow" },
            webfetch: { "*": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "tabnine", features: "permissions" });

    // Tabnine CLI only has tool-level allow/exclude lists; shell rules become
    // `run_shell_command(<prefix>)` entries and other categories map to tool names.
    const content = JSON.parse(
      await readFileContent(join(testDir, ".tabnine", "agent", "settings.json")),
    );
    expect(content.tools.allowed).toContain("run_shell_command(git)");
    expect(content.tools.allowed).toContain("read_file");
    expect(content.tools.exclude).toContain("run_shell_command(rm -rf)");
    expect(content.tools.exclude).toContain("web_fetch");
  });

  it("should generate vibe permissions into .vibe/config.toml and preserve MCP config", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".vibe", "config.toml"),
      ["[[mcp_servers]]", 'name = "existing"', 'transport = "stdio"', 'command = "node"'].join(
        "\n",
      ),
    );
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "ask", "git *": "allow", "rm *": "deny" },
            read: { "*": "allow" },
            edit: { "*": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "vibe", features: "permissions" });

    const parsed = toTable(
      smolToml.parse(await readFileContent(join(testDir, ".vibe", "config.toml"))),
    );
    const tools = toTable(parsed.tools);
    const bash = toTable(tools.bash);
    const readFile = toTable(tools.read_file);
    expect(toTableArray(parsed.mcp_servers)).toMatchObject([{ name: "existing", command: "node" }]);
    expect(bash.permission).toBe("ask");
    expect(bash.allowlist).toEqual(["git *"]);
    expect(bash.denylist).toEqual(["rm *"]);
    expect(readFile.permission).toBe("always");
    // The canonical `edit` category targets Vibe's `edit` tool; `write_file` is
    // a separate, create-only tool.
    expect(parsed.disabled_tools).toContain("edit");
  });

  it("should generate reasonix permissions into reasonix.toml and preserve MCP plugins", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, "reasonix.toml"),
      [
        'default_model = "deepseek"',
        "",
        "[[plugins]]",
        'name = "filesystem"',
        'command = "npx"',
      ].join("\n"),
    );
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "ask", "git *": "allow", "rm -rf *": "deny" },
            edit: { "docs/**": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "reasonix", features: "permissions" });

    const parsed = toTable(smolToml.parse(await readFileContent(join(testDir, "reasonix.toml"))));
    const permissions = toTable(parsed.permissions);
    expect(permissions.allow).toContain("Bash(git *)");
    expect(permissions.allow).toContain("Edit(docs/**)");
    expect(permissions.ask).toContain("Bash");
    expect(permissions.deny).toContain("Bash(rm -rf *)");
    // The MCP [[plugins]] table (written by the MCP adapter) must survive.
    expect(toTableArray(parsed.plugins)).toMatchObject([{ name: "filesystem", command: "npx" }]);
    expect(parsed.default_model).toBe("deepseek");
  });

  it("should generate omp permissions into .omp/config.yml and import them back", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".omp", "config.yml"),
      ["theme:", "  dark: titanium", "tools:", "  approvalMode: write", ""].join("\n"),
    );
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm -rf *": "deny" },
            read: { "*": "allow" },
            agent: { "*": "ask" },
          },
          omp: { restrictedFolders: ["~/secrets"] },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "omp", features: "permissions" });

    const parsed = load(await readFileContent(join(testDir, ".omp", "config.yml")));
    expect(parsed).toEqual({
      theme: { dark: "titanium" },
      tools: {
        approvalMode: "write",
        restrictedFolders: ["~/secrets"],
        approval: { read: "allow", task: "prompt" },
      },
      bash: {
        patterns: [
          { match: "rm -rf *", approval: "deny" },
          { match: "git *", approval: "allow" },
        ],
      },
    });

    await runImport({ target: "omp", features: "permissions" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(imported.permission).toEqual({
      bash: { "rm -rf *": "deny", "git *": "allow" },
      read: { "*": "allow" },
      agent: { "*": "ask" },
    });
    expect(imported.omp).toEqual({ approvalMode: "write", restrictedFolders: ["~/secrets"] });
  });

  it("should generate pi permissions into .pi/settings.json and preserve unrelated keys", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".pi", "settings.json"),
      JSON.stringify({ theme: "dark", defaultModel: "sonnet" }, null, 2),
    );
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: {}, pi: { defaultTools: ["bash", "edit"] } }, null, 2),
    );

    await runGenerate({ target: "pi", features: "permissions" });

    const parsed = JSON.parse(await readFileContent(join(testDir, ".pi", "settings.json")));
    expect(parsed.defaultTools).toEqual(["bash", "edit"]);
    // The hand-edited settings file carries many unrelated keys.
    expect(parsed.theme).toBe("dark");
    expect(parsed.defaultModel).toBe("sonnet");
  });

  it("should generate the pi deny extension under pi.enforceDeny and delete it without", async () => {
    const testDir = getTestDir();
    const extensionPath = join(testDir, ".pi", "extensions", "rulesync-permissions.ts");
    const hooksPath = join(testDir, ".pi", "extensions", "rulesync-hooks.ts");
    const writeSource = (pi: Record<string, unknown>) =>
      writeFileContent(
        join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
        JSON.stringify({ permission: { read: { ".env": "deny" } }, pi }, null, 2),
      );
    await writeFileContent(hooksPath, "export default function () {}\n");

    await writeSource({ enforceDeny: true });
    await runGenerate({ target: "pi", features: "permissions", deleteFiles: true });
    expect(await readFileContent(extensionPath)).toContain('"read: \\".env\\""');
    await runGenerate({ target: "pi", features: "permissions", deleteFiles: true, check: true });

    await writeSource({});
    await runGenerate({ target: "pi", features: "permissions", deleteFiles: true });
    expect(await fileExists(extensionPath)).toBe(false);
    expect(await fileExists(hooksPath)).toBe(true);
  });

  it("should generate grokbuild permissions into .grok/config.toml and preserve MCP config", async () => {
    const testDir = getTestDir();

    // Pre-seed the project config.toml with an [mcp_servers] table (written by
    // the MCP adapter) to verify the fine-grained [permission] arrays coexist
    // with it in the same shared file without clobbering.
    await writeFileContent(
      join(testDir, ".grok", "config.toml"),
      ["[mcp_servers.example]", 'command = "echo"'].join("\n"),
    );
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm *": "deny" },
            read: { "src/**": "ask" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "grokbuild", features: "permissions" });

    const parsed = toTable(
      smolToml.parse(await readFileContent(join(testDir, ".grok", "config.toml"))),
    );
    const permission = toTable(parsed.permission);
    expect(permission.allow).toContain("Bash(git *)");
    expect(permission.deny).toContain("Bash(rm *)");
    expect(permission.ask).toContain("Read(src/**)");
    // The coarse [ui] permission_mode is a user-level UI toggle, so it is not
    // written in project scope (Grok limits project configs to MCP servers,
    // plugins, and permission rules).
    expect(parsed.ui).toBeUndefined();
    // The MCP [mcp_servers] table (written by the MCP adapter) must survive.
    expect(toTable(toTable(parsed.mcp_servers).example).command).toBe("echo");
  });

  it("should import grokbuild permissions from the verbose [[permission.rules]] form", async () => {
    const testDir = getTestDir();

    // A config written entirely in the verbose form: no allow/deny/ask arrays,
    // and a coarse `permission_mode` that must NOT win over the rules.
    await writeFileContent(
      join(testDir, ".grok", "config.toml"),
      [
        "[ui]",
        'permission_mode = "always-approve"',
        "",
        "[[permission.rules]]",
        'action = "allow"',
        'tool = "bash"',
        'pattern = "git *"',
        "",
        "[[permission.rules]]",
        'action = "deny"',
        'tool = "bash"',
        'pattern = "rm -rf *"',
        "",
        "[[permission.rules]]",
        'action = "ask"',
        'tool = "read"',
        "",
      ].join("\n"),
    );

    await runImport({ target: "grokbuild", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash["git *"]).toBe("allow");
    expect(content.permission.bash["rm -rf *"]).toBe("deny");
    expect(content.permission.read["*"]).toBe("ask");
  });

  it("should generate deepcode permissions into deepcode_config.json and import them back", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, "deepcode_config.json"),
      JSON.stringify({
        security: { accessPreset: "ask" },
        mcpServers: { local: { type: "stdio", command: "srv" } },
      }),
    );
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "ask", "git *": "allow", "git push*": "deny" },
            webfetch: { "*": "ask" },
            edit: { "secrets/**": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "deepcode", features: "permissions" });

    const parsed = JSON.parse(await readFileContent(join(testDir, "deepcode_config.json")));
    // The bash catch-all also restricts code mode, and the path-specific edit
    // deny also restricts the other file tools (DeepCode 2.5.0 matches
    // apply_patch against the files a patch names).
    expect(parsed.security).toEqual({
      accessPreset: "ask",
      permissions: {
        bash: { "*": "ask", "git *": "allow", "git push*": "deny" },
        web_fetch: { "*": "ask" },
        edit: { "secrets/**": "deny" },
        notebook_edit: { "secrets/**": "deny" },
        apply_patch: { "secrets/**": "deny" },
        code: { "*": "ask" },
      },
    });
    expect(parsed.mcpServers).toEqual({ local: { type: "stdio", command: "srv" } });

    await runImport({ target: "deepcode", features: "permissions" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(imported.permission.bash).toEqual({ "*": "ask", "git *": "allow", "git push*": "deny" });
    expect(imported.permission.webfetch).toEqual({ "*": "ask" });
    expect(imported.permission.edit).toEqual({ "secrets/**": "deny" });
    // The `apply_patch` and `code` rules are what a generate of the shared
    // rules writes, so they stay out of a `deepcode` block rather than freeze
    // a copy of them there.
    expect(imported.deepcode).toBeUndefined();
  });

  // DeepCode derives `apply_patch`, `code` and `notebook_edit` from `edit`,
  // `write` and `bash`. Loosening those in the file but not the derived keys
  // must not drop the derived restrictions from the next generate.
  it("should keep DeepCode's derived restrictions when an import loosens their sources", async () => {
    const testDir = getTestDir();
    const configPath = join(testDir, "deepcode_config.json");
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {
          edit: { "*": "ask", ".env": "deny" },
          write: { "*": "ask", ".env": "deny" },
          bash: { "*": "ask", "rm *": "deny" },
        },
      }),
    );
    await runGenerate({ target: "deepcode", features: "permissions" });
    const config = JSON.parse(await readFileContent(configPath));
    const derived = {
      apply_patch: config.security.permissions.apply_patch,
      code: config.security.permissions.code,
      notebook_edit: config.security.permissions.notebook_edit,
    };
    for (const key of ["edit", "write", "bash"]) {
      config.security.permissions[key] = { "*": "allow" };
    }
    await writeFileContent(configPath, JSON.stringify(config, null, 2));

    await runImport({ target: "deepcode", features: "permissions" });
    await runGenerate({ target: "deepcode", features: "permissions" });

    const regenerated = JSON.parse(await readFileContent(configPath)).security.permissions;
    expect(derived.apply_patch).toEqual({ "*": "ask", ".env": "deny" });
    expect(regenerated).toMatchObject(derived);
  });

  // OpenCode V1 restates an all-tools `*` restriction into `bash`. Loosening
  // `*` in the file must not drop the `bash` rule the file still has.
  it("should keep an OpenCode V1 rule restated from a `*` restriction the import loosens", async () => {
    const testDir = getTestDir();
    const configPath = join(testDir, "opencode.jsonc");
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: { "*": { "*": "allow", "/home/u/.ssh/*": "deny" }, bash: { "*": "ask" } },
      }),
    );
    await runGenerate({ target: "opencodev1", features: "permissions" });
    const config = JSON.parse(await readFileContent(configPath));
    expect(config.permission.bash).toEqual({ "*": "ask", "/home/u/.ssh/*": "deny" });
    config.permission["*"] = "allow";
    await writeFileContent(configPath, JSON.stringify(config, null, 2));

    await runImport({ target: "opencodev1", features: "permissions" });
    await runGenerate({ target: "opencodev1", features: "permissions" });

    const regenerated = JSON.parse(await readFileContent(configPath)).permission;
    expect(regenerated.bash).toEqual({ "*": "ask", "/home/u/.ssh/*": "deny" });
  });

  // These tools apply the last matching rule, so a rule the file overrides
  // with a later catch-all must not come back to life in the document's order.
  it.each([
    { target: "opencodev1", file: "opencode.jsonc" },
    { target: "mimocode", file: join(".mimocode", "mimocode.jsonc") },
    { target: "kilo", file: "kilo.jsonc" },
  ] as const)(
    "should keep rules overridden by a later catch-all overridden when importing $target",
    async ({ target, file }) => {
      const testDir = getTestDir();
      const sourcePath = join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
      const configPath = join(testDir, file);
      await writeFileContent(
        sourcePath,
        JSON.stringify({
          permission: {
            "*": { "*": "ask" },
            read: { "*": "allow" },
            edit: { "*": "ask", "docs/*": "allow" },
          },
          [target]: { permission: { skill: "allow" } },
        }),
      );
      await writeFileContent(
        configPath,
        JSON.stringify({
          permission: {
            read: "allow",
            skill: "allow",
            "*": "ask",
            edit: { "docs/*": "allow", "*": "ask" },
          },
        }),
      );

      await runImport({ target, features: "permissions" });

      const imported = JSON.parse(await readFileContent(sourcePath));
      expect(Object.keys(imported.permission)).toEqual(["read", "*", "edit"]);
      expect(Object.keys(imported.permission.edit)).toEqual(["docs/*", "*"]);
      expect(imported[target]).toEqual({ permission: { skill: "ask" } });

      await runGenerate({ target, features: "permissions" });
      const { permission } = JSON.parse(await readFileContent(configPath));
      expect(Object.keys(permission)[0]).toBe("*");
      expect(permission.read).toEqual({ "*": "ask" });
      expect(permission.skill).toBe("ask");
      expect(Object.entries(permission.edit)).toEqual([
        ["docs/*", "allow"],
        ["*", "ask"],
      ]);
      await runGenerate({ target, features: "permissions", check: true });

      // Nothing changed in the tool's file: the document stays as it is.
      const settled = await readFileContent(sourcePath);
      await runImport({ target, features: "permissions" });
      expect(await readFileContent(sourcePath)).toBe(settled);
    },
  );

  it("should generate kimchi permissions into .kimchi/permissions.json and import them back", async () => {
    const testDir = getTestDir();
    const permissionsPath = join(testDir, ".kimchi", "permissions.json");
    const sourcePath = join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);

    await writeFileContent(
      permissionsPath,
      JSON.stringify({ defaultMode: "default", allow: ["lsp_rename"] }),
    );
    await writeFileContent(
      sourcePath,
      JSON.stringify({
        permission: {
          bash: { "git *": "allow", "git push *": "ask", "npm test": "allow", "rm -rf *": "deny" },
          read: { ".env": "deny" },
        },
      }),
    );

    await runGenerate({ target: "kimchi", features: "permissions" });

    // No `ask` key: Kimchi rejects the whole file over one it does not know.
    // `git *` is withheld, since it would auto-approve `git push`.
    expect(JSON.parse(await readFileContent(permissionsPath))).toEqual({
      defaultMode: "default",
      allow: ["lsp_rename", "bash(npm test)"],
      deny: ["bash(rm -rf *)", "read(.env)", "read(**/.env)", "read(*(.|/)**/.env)"],
    });

    await removeFile(sourcePath);
    await runImport({ target: "kimchi", features: "permissions" });
    expect(JSON.parse(await readFileContent(sourcePath)).permission).toEqual({
      bash: { "npm test": "allow", "rm -rf *": "deny" },
      read: { ".env": "deny" },
    });
  });

  it("should generate maki permissions into .maki/permissions.toml and import them back", async () => {
    const testDir = getTestDir();
    const permissionsPath = join(testDir, ".maki", "permissions.toml");

    // A `[write]` allow list saved by Maki's own prompt survives the generate.
    await writeFileContent(permissionsPath, '[write]\nallow = ["/home/me/project/**"]\n');
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "ask", "git *": "allow", "rm -rf *": "deny" },
            mcp__deepwiki__search: { "*": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "maki", features: "permissions" });

    expect(smolToml.parse(await readFileContent(permissionsPath))).toEqual({
      write: { allow: ["/home/me/project/**"] },
      bash: { default: "prompt", allow: ["git *"], deny: ["rm -rf *"] },
      mcp: { deepwiki: { allow: ["search"] } },
    });

    await runImport({ target: "maki", features: "permissions" });

    const imported = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(imported.permission.bash).toEqual({ "*": "ask", "git *": "allow", "rm -rf *": "deny" });
    expect(imported.permission.mcp__deepwiki__search).toEqual({ "*": "allow" });
  });

  it("should import reasonix permissions from reasonix.toml", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, "reasonix.toml"),
      [
        "[permissions]",
        'allow = ["Bash(git *)", "Edit(docs/**)"]',
        'deny = ["Bash(rm -rf *)"]',
      ].join("\n"),
    );

    await runImport({ target: "reasonix", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash["git *"]).toBe("allow");
    expect(content.permission.bash["rm -rf *"]).toBe("deny");
    expect(content.permission.edit["docs/**"]).toBe("allow");
  });

  it("should generate takt permissions into .takt/config.yaml", async () => {
    const testDir = getTestDir();

    // Pre-seed config.yaml with an active provider and unrelated keys to verify
    // the non-destructive merge and that the mode is written under the active
    // provider profile.
    await writeFileContent(
      join(testDir, ".takt", "config.yaml"),
      ["provider: codex", "model: gpt-5", "provider_profiles:", "  codex: {}"].join("\n"),
    );
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "takt", features: "permissions" });

    const parsed = toTable(load(await readFileContent(join(testDir, ".takt", "config.yaml"))));
    // Active provider preserved; only-bash allow collapses to the `full` mode.
    expect(parsed.provider).toBe("codex");
    expect(parsed.model).toBe("gpt-5");
    const profiles = toTable(parsed.provider_profiles);
    expect(toTable(profiles.codex).default_permission_mode).toBe("full");
  });

  it("should import takt permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".takt", "config.yaml"),
      [
        "provider: claude",
        "provider_profiles:",
        "  claude:",
        "    default_permission_mode: edit",
      ].join("\n"),
    );

    await runImport({ target: "takt", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    // `edit` mode imports back to an `edit` allow catch-all.
    expect(content.permission.edit["*"]).toBe("allow");
  });

  it("should remove denied Kiro web tools from existing allowedTools", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            webfetch: { "*": "deny" },
            websearch: { "*": "deny" },
          },
        },
        null,
        2,
      ),
    );
    await writeFileContent(
      join(testDir, ".kiro", "agents", "default.json"),
      JSON.stringify(
        {
          allowedTools: ["web_fetch", "web_search", "read"],
        },
        null,
        2,
      ),
    );

    await runGenerate({ target: "kiro", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, ".kiro", "agents", "default.json")),
    );
    expect(content.allowedTools).toEqual(["read"]);
  });
});

describe("E2E: permissions (import)", () => {
  const { getTestDir } = useTestDirectory();

  // Rules one of these tools cannot take as written: each must still hold, and
  // neither a second generate nor an import may change anything.
  it.each([
    {
      target: "augmentcode",
      file: join(".augment", "settings.json"),
      permission: { "github_*": { "*": "deny" }, "read*": { "*": "allow" } },
      expected: {
        toolPermissions: [
          { toolName: "github_*", permission: { type: "deny" } },
          { toolName: "read*", permission: { type: "allow" } },
        ],
      },
    },
    {
      target: "mimocode",
      file: join(".mimocode", "mimocode.jsonc"),
      permission: { agent: { "*": "deny" } },
      expected: { permission: { actor: { "*": "deny" }, task: { "*": "deny" } } },
    },
    {
      target: "opencode",
      file: "opencode.jsonc",
      permission: { webfetch: { "*": "allow", "*.evil.com": "deny" } },
      expected: {
        permissions: [
          { action: "webfetch", resource: "*", effect: "allow" },
          { action: "webfetch", resource: "*://*.evil.com", effect: "deny" },
          { action: "webfetch", resource: "*://*.evil.com/*", effect: "deny" },
          { action: "webfetch", resource: "*://*.evil.com:*", effect: "deny" },
        ],
      },
    },
    {
      target: "opencodev1",
      file: "opencode.jsonc",
      permission: { "*": { "*": "allow" }, "mcp__*": { "*": "ask" } },
      expected: {
        permission: {
          "*": { "*": "allow" },
          "*_*": { "*": "ask" },
          external_directory: { "*": "allow" },
          "mcp__*": { "*": "ask" },
        },
      },
    },
  ] as const)(
    "should keep restrictions $target has no direct form for, and settle after one generate",
    async ({ target, file, permission, expected }) => {
      const testDir = getTestDir();
      const sourcePath = join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
      const source = JSON.stringify({ permission }, null, 2);
      await writeFileContent(sourcePath, source);

      await runGenerate({ target, features: "permissions" });
      const generated = await readFileContent(join(testDir, file));
      expect(JSON.parse(generated)).toMatchObject(expected);

      await runGenerate({ target, features: "permissions" });
      expect(await readFileContent(join(testDir, file))).toBe(generated);
      await runGenerate({ target, features: "permissions", check: true });

      await runImport({ target, features: "permissions" });
      expect(JSON.parse(await readFileContent(sourcePath))).toEqual({ permission });
    },
  );

  // MiMo Code asks for `actor` when it starts a subagent, and `task` is its
  // task list: an import must neither drop a rule of one nor give it to the other.
  it.each([
    {
      name: "both denied beside a block that has task",
      block: { task: "deny" },
      file: { read: "allow", actor: "deny", task: "deny" },
      expected: { actor: "deny", task: "deny" },
    },
    {
      name: "both denied beside a block that has actor",
      block: { actor: "ask" },
      file: { read: "allow", actor: "deny", task: "deny" },
      expected: { actor: "deny", task: "deny" },
    },
    {
      name: "task allowed alone under an all-tools ask",
      block: { skill: "ask" },
      file: { "*": "ask", read: "allow", task: "allow", skill: "ask" },
      expected: { "*": { "*": "ask" }, task: "allow" },
    },
    {
      name: "actor denied and task allowed",
      block: { task: "allow" },
      file: { read: "allow", actor: "deny", task: "allow" },
      expected: { actor: "deny", task: "allow" },
    },
    {
      name: "actor allowed beside a block that has task and a shared deny",
      shared: { agent: { "*": "deny" } },
      block: { task: "allow" },
      file: { read: "allow", actor: "allow", task: "deny" },
      expected: { actor: "allow", task: "deny" },
    },
    {
      name: "both allowed beside a block that has task and a shared deny",
      shared: { "*": { "*": "ask" }, agent: { "*": "deny" } },
      block: { task: "allow" },
      file: { "*": "ask", task: "allow", actor: "allow" },
      expected: { actor: { "*": "allow" }, task: "allow" },
    },
    {
      name: "actor loosened beside a block that has it",
      block: { actor: "deny", task: "deny" },
      file: { read: "allow", actor: "allow", task: "deny" },
      expected: { actor: "allow", task: "deny" },
    },
  ])("should keep MiMo Code's actor and task apart when importing $name", async (testCase) => {
    const testDir = getTestDir();
    const sourcePath = join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
    const configPath = join(testDir, ".mimocode", "mimocode.jsonc");
    await writeFileContent(
      sourcePath,
      JSON.stringify({
        permission: { read: { "*": "allow" }, ...("shared" in testCase && testCase.shared) },
        mimocode: { permission: testCase.block },
      }),
    );
    await writeFileContent(configPath, JSON.stringify({ permission: testCase.file }));

    await runImport({ target: "mimocode", features: "permissions" });
    await runGenerate({ target: "mimocode", features: "permissions" });

    const { permission } = JSON.parse(await readFileContent(configPath));
    expect(permission).toMatchObject(testCase.expected);
    expect(Object.hasOwn(permission, "actor")).toBe(Object.hasOwn(testCase.file, "actor"));
    // What MiMo Code may start says nothing to the other tools.
    if ("shared" in testCase) {
      const source = JSON.parse(await readFileContent(sourcePath));
      expect(source.permission.agent).toEqual({ "*": "deny" });
    }
  });

  // A key of the author's own can look like one generate writes for a
  // wildcard-server MCP category: dropping it on import would loosen the config.
  it.each([
    {
      name: "the block's *_*",
      document: {
        permission: { "*": { "*": "allow" }, "mcp__*": { "*": "deny" } },
        opencodev1: { permission: { "*_*": "deny" } },
      },
      generatesFirst: true,
      file: { read: { ".env": "deny" } },
      expected: { "*_*": "deny" },
      denied: "external_directory",
    },
    {
      name: "a hand-written *_* without a document",
      file: { "*": "allow", "*_*": "deny", "mcp__*": "deny" },
      expected: { "*_*": "deny" },
      denied: "external_directory",
    },
    {
      name: "a hand-written server prefix key beside a server the document names",
      document: {
        permission: {
          "*": { "*": "allow" },
          "mcp__git_*": { "*": "deny" },
          mcp__git__push: { "*": "ask" },
        },
      },
      generatesFirst: true,
      file: { "git_*_*": "deny" },
      expected: { "git_*_*": "deny" },
      denied: "git_create_branch",
    },
    {
      name: "a *_* that has lost a built-in key generate wrote with it",
      document: {
        permission: {
          "*": { "*": "ask" },
          "mcp__*": { "*": "deny" },
          mcp__git__push: { "*": "deny" },
        },
      },
      file: {
        "*": "ask",
        "*_*": "deny",
        doom_loop: "ask",
        git_push: "deny",
        "mcp__*": "deny",
        "mcp__git_*": "ask",
      },
      expected: { "*_*": "deny" },
      denied: "external_directory",
    },
  ])("should keep $name when importing opencodev1 permissions", async (testCase) => {
    const testDir = getTestDir();
    const configPath = join(testDir, "opencode.jsonc");
    if (testCase.document !== undefined) {
      await writeFileContent(
        join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
        JSON.stringify(testCase.document),
      );
    }
    if (testCase.generatesFirst) {
      await runGenerate({ target: "opencodev1", features: "permissions" });
    }
    const generated = testCase.generatesFirst
      ? JSON.parse(await readFileContent(configPath)).permission
      : {};
    await writeFileContent(
      configPath,
      JSON.stringify({ permission: { ...generated, ...testCase.file } }),
    );

    await runImport({ target: "opencodev1", features: "permissions" });
    await runGenerate({ target: "opencodev1", features: "permissions" });

    const { permission } = JSON.parse(await readFileContent(configPath));
    expect(permission).toMatchObject(testCase.expected);
    // The last key that matches the tool decides.
    const deciding = Object.keys(permission).findLast((key) =>
      new RegExp(`^${key.replaceAll("*", ".*")}$`).test(testCase.denied),
    );
    expect(permission[deciding!]).toEqual("deny");
  });

  it("should import opencode permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, "opencode.json"),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "ask", "npm *": "allow" },
            read: { ".env": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runImport({ target: "opencode", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash["npm *"]).toBe("allow");
    expect(content.permission.read[".env"]).toBe("deny");
  });

  it("should import amp permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".amp", "settings.json"),
      JSON.stringify(
        {
          "amp.tools.disable": ["edit_file", "builtin:Bash", "*"],
        },
        null,
        2,
      ),
    );

    await runImport({ target: "amp", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    // Each disabled tool name becomes a category with `{ "*": "deny" }`,
    // preserving `builtin:` prefixes and the `*` glob verbatim.
    expect(content.permission.edit_file["*"]).toBe("deny");
    expect(content.permission["builtin:Bash"]["*"]).toBe("deny");
    expect(content.permission["*"]["*"]).toBe("deny");
  });

  // An Amp import must not take from Amp the shared restrictions it already
  // got: a `path` reject on every tool keeps its rule under the all-tools key
  // and leaves `bash`, `glob` and the shared `*` rules to Amp.
  it("should keep the shared restrictions in Amp's plugin after an Amp import of a path reject on every tool", async () => {
    const testDir = getTestDir();
    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {
          bash: { "rm *": "deny" },
          glob: { "**/secret/**": "deny" },
          "*": { "curl *": "deny" },
        },
      }),
    );
    await writeFileContent(
      join(testDir, ".amp", "settings.json"),
      JSON.stringify({
        "amp.permissions": [
          { tool: "*", action: "reject", matches: { path: "*/.env" } },
          { tool: "Bash", action: "allow", matches: { cmd: "git *" } },
        ],
      }),
    );

    await runImport({ target: "amp", features: "permissions" });
    await runGenerate({ target: "amp", features: "permissions" });

    const plugin = await readFileContent(
      join(testDir, ".amp", "plugins", "rulesync-permissions.ts"),
    );
    expect(plugin).toContain('"rm *"');
    expect(plugin).toContain('"**/secret/**"');
    expect(plugin).toContain('"curl *"');
    expect(plugin).toContain('"*/.env"');
  });

  // Amp kept itself from `~/.ssh/id_rsa` with the `*/.ssh/*` reject. The
  // allow beside it, on every tool, on the tool a tool glob restricts, or on
  // a glob of the tool's canonical name, must not let Claude Code or OpenCode
  // read that file unasked, nor make Codex CLI deny the reads in the project.
  it.each([
    {
      name: "an all-tools allow",
      existing: undefined,
      permissions: [
        { tool: "Read", action: "reject", matches: { path: "*/.ssh/*" } },
        { tool: "*", action: "allow" },
      ],
    },
    {
      name: "a reject on a tool glob",
      existing: undefined,
      permissions: [
        { tool: "Re*", action: "reject", matches: { path: "*/.ssh/*" } },
        { tool: "Read", action: "allow" },
      ],
    },
    {
      name: "a reject on every tool",
      existing: undefined,
      permissions: [
        { tool: "*", action: "reject", matches: { path: "*/.ssh/*" } },
        { tool: "*", action: "allow" },
      ],
    },
    {
      name: "an allow on a glob of the canonical name",
      existing: { permission: { "*": { "*": "allow" }, read: { ".env": "deny" } } },
      permissions: [
        { tool: "Read", action: "reject", matches: { path: "*/.ssh/*" } },
        { tool: "read*", action: "allow" },
      ],
    },
  ])(
    "should not pre-approve reading outside the project after an Amp import with $name",
    async ({ existing, permissions }) => {
      const testDir = getTestDir();
      if (existing !== undefined) {
        await writeFileContent(
          join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
          JSON.stringify(existing),
        );
      }
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({ "amp.permissions": permissions }),
      );

      await runImport({ target: "amp", features: "permissions" });
      await runGenerate({ target: "claudecode", features: "permissions" });
      await runGenerate({ target: "opencode", features: "permissions" });
      await runGenerate({ target: "codexcli", features: "permissions" });

      const claude = JSON.parse(await readFileContent(join(testDir, ".claude", "settings.json")));
      expect(claude.permissions.allow ?? []).not.toContain("Read");
      expect(claude.permissions.allow ?? []).not.toContain("read*");
      expect(claude.permissions.deny).toContain("Read(**/.ssh/**)");

      // OpenCode V2 applies the last rule whose action and resource globs
      // match; reading a file outside the project asks `external_directory`
      // (default ask) and `read` (default allow).
      const rules: Array<{ action: string; resource: string; effect: string }> = JSON.parse(
        await readFileContent(join(testDir, "opencode.jsonc")),
      ).permissions;
      const effectFor = (action: string, resource: string, fallback: string) =>
        rules.findLast(
          (rule) =>
            opencodeWildcardMatches(rule.action, action) &&
            opencodeWildcardMatches(rule.resource, resource),
        )?.effect ?? fallback;
      const outsideFile = "/home/user/.ssh/id_rsa";
      const preApproved =
        effectFor("external_directory", "/home/user/.ssh", "ask") === "allow" &&
        effectFor("read", outsideFile, "allow") === "allow";
      expect(preApproved).toBe(false);

      // Codex CLI does not read the all-tools key, so the import must not
      // turn into a deny of every read in the project there.
      // It still keeps Codex CLI from the files the reject names in the project.
      const codex = await readFileContent(join(testDir, ".codex", "config.toml"));
      expect(codex).not.toMatch(/^"\*" = "deny"$/m);
      expect(codex).toMatch(/^"\*\*\/\.ssh\/\*\*" = "deny"$/m);
    },
  );

  // OpenCode checks `external_directory` before a tool touches a file outside
  // the project; for `grep`, whose resource is the search pattern, it is the
  // only check. An allow on a glob matching it, imported later, must not
  // override the ask the first import wrote.
  it("should not let a later Amp tool-glob allow pre-approve files outside the project in OpenCode", async () => {
    const testDir = getTestDir();
    const settingsPath = join(testDir, ".amp", "settings.json");
    const reject = { tool: "Grep", action: "reject", matches: { path: "*/.ssh/*" } };
    await writeFileContent(
      settingsPath,
      JSON.stringify({ "amp.permissions": [reject, { tool: "*", action: "allow" }] }),
    );
    await runImport({ target: "amp", features: "permissions" });
    await writeFileContent(
      settingsPath,
      JSON.stringify({
        "amp.permissions": [
          reject,
          { tool: "e*", action: "allow" },
          { tool: "*_*", action: "allow" },
          // `?` in place of the first letter of `external_directory`.
          { tool: `?${"external_directory".slice(1)}`, action: "allow" },
          { tool: "*", action: "allow" },
        ],
      }),
    );
    await runImport({ target: "amp", features: "permissions" });
    await runGenerate({ target: "opencode", features: "permissions" });

    const rules: Array<{ action: string; resource: string; effect: string }> = JSON.parse(
      await readFileContent(join(testDir, "opencode.jsonc")),
    ).permissions;
    const lastForOutside = rules.findLast(({ action }) =>
      opencodeWildcardMatches(action, "external_directory"),
    );
    expect(lastForOutside?.effect).toBe("ask");
  });

  // OpenCode (and Kilo and MiMo Code) reads a trailing ` *` as optional, so an
  // allow on `external_directory *`, `e* *` or `* *` grants
  // `external_directory` there too, and one on `?ead *` grants `read`, whether
  // in the first import or added by a later one. Each check is an OpenCode
  // action, the resource of a file Amp rejected, and OpenCode's default.
  const outsideDirectory = {
    action: "external_directory",
    resource: "/home/user/.ssh/*",
    fallback: "ask",
  };
  const outsideRead = { action: "read", resource: "/home/user/.ssh/id_rsa", fallback: "allow" };
  it.each<{
    name: string;
    reject: string;
    steps: Array<Array<{ tool: string; action: string }>>;
    checks: Array<typeof outsideDirectory>;
  }>([
    {
      name: "external_directory *",
      reject: "Grep",
      steps: [[{ tool: "external_directory *", action: "allow" }]],
      checks: [outsideDirectory],
    },
    {
      name: "e* *",
      reject: "Grep",
      steps: [[{ tool: "e* *", action: "allow" }]],
      checks: [outsideDirectory],
    },
    {
      name: "* *",
      reject: "Grep",
      steps: [[{ tool: "* *", action: "allow" }]],
      checks: [outsideDirectory],
    },
    {
      name: "e* * added by a later import",
      reject: "Grep",
      steps: [
        [{ tool: "*", action: "allow" }],
        [
          { tool: "*", action: "allow" },
          { tool: "e* *", action: "allow" },
        ],
      ],
      checks: [outsideDirectory],
    },
    {
      name: "?ead * added by a later import",
      reject: "Read",
      steps: [
        [{ tool: "*", action: "allow" }],
        [
          { tool: "?ead *", action: "allow" },
          { tool: "*", action: "allow" },
        ],
      ],
      checks: [outsideDirectory, outsideRead],
    },
  ])(
    "should not let an Amp allow on $name pre-approve files outside the project in OpenCode",
    async ({ reject, steps, checks }) => {
      const testDir = getTestDir();
      const rejection = { tool: reject, action: "reject", matches: { path: "*/.ssh/*" } };
      for (const allows of steps) {
        await writeFileContent(
          join(testDir, ".amp", "settings.json"),
          JSON.stringify({ "amp.permissions": [rejection, ...allows] }),
        );
        await runImport({ target: "amp", features: "permissions" });
      }
      await runGenerate({ target: "opencode", features: "permissions" });

      // OpenCode V2 applies the last rule whose action and resource globs match.
      const rules: Array<{ action: string; resource: string; effect: string }> = JSON.parse(
        await readFileContent(join(testDir, "opencode.jsonc")),
      ).permissions;
      const effects = checks.map(
        ({ action, resource, fallback }) =>
          rules.findLast(
            (rule) =>
              opencodeWildcardMatches(rule.action, action) &&
              opencodeWildcardMatches(rule.resource, resource),
          )?.effect ?? fallback,
      );
      expect(effects).not.toContain("allow");
    },
  );

  // The `external_directory` ask the Amp import adds for an all-tools allow
  // must not replace a stricter rule the document has there.
  it.each([{ "*": "deny" }, { "*": "deny", "/tmp/*": "allow" }])(
    "should keep the document's external_directory rules %j through an Amp import",
    async (rules) => {
      const testDir = getTestDir();
      const permissionsPath = join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
      await writeFileContent(
        permissionsPath,
        JSON.stringify({ permission: { external_directory: rules, bash: { "*": "ask" } } }),
      );
      await writeFileContent(
        join(testDir, ".amp", "settings.json"),
        JSON.stringify({
          "amp.permissions": [
            { tool: "Grep", action: "reject", matches: { path: "*/.ssh/*" } },
            { tool: "*", action: "allow" },
          ],
        }),
      );

      await runImport({ target: "amp", features: "permissions" });

      const content = JSON.parse(await readFileContent(permissionsPath));
      expect(content.permission.external_directory).toEqual(rules);
    },
  );

  // Amp's settings never hold the shared restrictions an import copied into
  // `amp.permission`, so a repeated import must keep them in Amp's plugin, and
  // a shared restriction added since must reach it.
  it("should keep the shared restrictions in Amp's plugin over repeated Amp imports", async () => {
    const testDir = getTestDir();
    const permissionsPath = join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
    await writeFileContent(
      permissionsPath,
      JSON.stringify({ permission: { "*": { "curl *": "deny" }, bash: { "*": "ask" } } }),
    );
    await writeFileContent(
      join(testDir, ".amp", "settings.json"),
      JSON.stringify({
        "amp.permissions": [
          { tool: "*", action: "reject", matches: { path: "*/.ssh/*" } },
          { tool: "*", action: "allow" },
        ],
      }),
    );

    await runImport({ target: "amp", features: "permissions" });
    await runImport({ target: "amp", features: "permissions" });
    const content = JSON.parse(await readFileContent(permissionsPath));
    content.permission["*"]["wget *"] = "deny";
    await writeFileContent(permissionsPath, JSON.stringify(content));
    await runImport({ target: "amp", features: "permissions" });
    await runGenerate({ target: "amp", features: "permissions" });

    const plugin = await readFileContent(
      join(testDir, ".amp", "plugins", "rulesync-permissions.ts"),
    );
    expect(plugin).toContain('"curl *"');
    expect(plugin).toContain('"wget *"');
  });

  // Generate removes the legacy `amp.permissions` and writes the rules into a
  // plugin that cannot be read back, so an import after it must keep the
  // entries and Amp's own rules the first import put in the `amp` block.
  it("should keep Amp's own entries and rules through generate, import and generate", async () => {
    const testDir = getTestDir();
    const settingsPath = join(testDir, ".amp", "settings.json");
    const pluginPath = join(testDir, ".amp", "plugins", "rulesync-permissions.ts");
    const permissionsPath = join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
    const reject = {
      tool: "Read",
      action: "reject",
      matches: { path: "*/.env" },
      message: "Do not read .env files.",
    };

    await writeFileContent(
      settingsPath,
      JSON.stringify({ "amp.permissions": [reject, { tool: "Read", action: "allow" }] }),
    );
    await runImport({ target: "amp", features: "permissions" });
    const first = JSON.parse(await readFileContent(permissionsPath));
    // The other tools get the project-relative pattern covering Amp's glob,
    // under `read` too, and no allow, since that glob also matched files
    // outside the project; Amp keeps its entry and its own rules.
    expect(first.permission).toEqual({
      Read: { "*": "ask", "**/.env": "deny" },
      read: { "**/.env": "deny" },
    });
    expect(first.amp).toEqual({ permissions: [reject], permission: { Read: { "*": "allow" } } });

    await runGenerate({ target: "amp", features: "permissions" });
    expect(JSON.parse(await readFileContent(settingsPath))["amp.permissions"]).toBeUndefined();

    await runImport({ target: "amp", features: "permissions" });
    const second = JSON.parse(await readFileContent(permissionsPath));
    expect(second.permission).toEqual(first.permission);
    expect(second.amp).toEqual(first.amp);

    await runGenerate({ target: "amp", features: "permissions" });
    const plugin = await readFileContent(pluginPath);
    expect(plugin).toContain('"*/.env"');
    expect(plugin).toContain("Do not read .env files.");
    expect(
      JSON.parse(await readFileContent(settingsPath))["amp.tools.disable"] ?? [],
    ).not.toContain("Read");
  });

  // A tool's format can lose shared rules (Claude Code reads a `write` path
  // rule back as `edit`, Cursor and Roo Code cannot write `*: ask`): an import
  // right after a generate must not take that loss for a change.
  it.each(["claudecode", "cursor", "roo"])(
    "should leave .rulesync/permissions.jsonc unchanged on a %s generate and import",
    async (target) => {
      const testDir = getTestDir();
      const permissionsPath = join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
      const document = {
        permission: {
          bash: { "*": "ask", "git *": "allow", "rm *": "deny" },
          read: { "*": "allow", "**/.env": "deny" },
          edit: { "*": "ask" },
          write: { ".env": "deny" },
        },
        [target]: { permission: { webfetch: { "*": "deny" } } },
      };
      await writeFileContent(permissionsPath, JSON.stringify(document, null, 2));

      await runGenerate({ target, features: "permissions" });
      await runImport({ target, features: "permissions" });

      expect(JSON.parse(await readFileContent(permissionsPath))).toEqual(document);
    },
  );

  // A key the import writes into the block itself (OpenCode-only `skill`) is
  // not one the user shaped the tool with: a new native allow is shared.
  it("should share a new OpenCode allow beside a skill key its import created", async () => {
    const testDir = getTestDir();
    const permissionsPath = join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
    await writeFileContent(
      permissionsPath,
      JSON.stringify({
        permission: { bash: { "rm *": "deny" } },
        opencode: { permission: { skill: { "*": "allow" } } },
      }),
    );
    await runGenerate({ target: "opencode", features: "permissions" });
    const configPath = join(testDir, "opencode.jsonc");
    const config = JSON.parse(await readFileContent(configPath));
    config.permissions.push({ action: "bash", resource: "git *", effect: "allow" });
    await writeFileContent(configPath, JSON.stringify(config, null, 2));

    await runImport({ target: "opencode", features: "permissions" });

    expect(JSON.parse(await readFileContent(permissionsPath))).toEqual({
      permission: { bash: { "git *": "allow", "rm *": "deny" } },
      opencode: { permission: { skill: { "*": "allow" } } },
    });
  });

  // A tool-only key such as `external_directory` reads back from the shared
  // rule as the tool's own key; keeping it in the block would freeze it there.
  it.each(["opencode", "opencodev1", "kilo", "mimocode", "deepcode"])(
    "should leave a shared external_directory rule unchanged through generate and import for %s",
    async (target) => {
      const testDir = getTestDir();
      const permissionsPath = join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
      const document = {
        permission: { bash: { "rm *": "deny" }, external_directory: { "*": "ask" } },
      };
      await writeFileContent(permissionsPath, JSON.stringify(document));

      await runGenerate({ target, features: "permissions" });
      await runImport({ target, features: "permissions" });

      expect(JSON.parse(await readFileContent(permissionsPath))).toEqual(document);
    },
  );

  // A block key loosens a shared restriction for one tool on purpose, and a
  // shared restriction must not override it on the way back.
  it.each(["opencode", "opencodev1", "kilo", "mimocode", "deepcode"])(
    "should leave a skill block key of %s that loosens a shared restriction unchanged on a generate and import",
    async (target) => {
      const testDir = getTestDir();
      const permissionsPath = join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
      const document = {
        permission: { bash: { "rm *": "deny" }, skill: { "*": "ask", "internal-*": "deny" } },
        [target]: { permission: { skill: { "*": "allow" } } },
      };
      await writeFileContent(permissionsPath, JSON.stringify(document));

      await runGenerate({ target, features: "permissions" });
      await runImport({ target, features: "permissions" });

      expect(JSON.parse(await readFileContent(permissionsPath))).toEqual(document);
    },
  );

  it("should keep a native OpenCode loosening of a shared skill restriction", async () => {
    const testDir = getTestDir();
    const permissionsPath = join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
    await writeFileContent(
      permissionsPath,
      JSON.stringify({ permission: { bash: { "rm *": "deny" }, skill: { "*": "deny" } } }),
    );
    await runGenerate({ target: "opencode", features: "permissions" });
    const configPath = join(testDir, "opencode.jsonc");
    const config = JSON.parse(await readFileContent(configPath));
    // OpenCode V2 reads the ordered `permissions` list.
    config.permissions = config.permissions.map((rule: { action: string }) =>
      rule.action === "skill" ? { ...rule, effect: "allow" } : rule,
    );
    await writeFileContent(configPath, JSON.stringify(config, null, 2));

    await runImport({ target: "opencode", features: "permissions" });

    const content = JSON.parse(await readFileContent(permissionsPath));
    expect(content.permission.skill).toEqual({ "*": "deny" });
    expect(content.opencode.permission.skill).toEqual({ "*": "allow" });
  });

  it("should keep a native change to an OpenCode-scoped category in the opencode block", async () => {
    const testDir = getTestDir();
    const permissionsPath = join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
    await writeFileContent(
      permissionsPath,
      JSON.stringify({
        permission: { bash: { "rm *": "deny" } },
        opencode: { permission: { bash: { "git *": "allow" } } },
      }),
    );
    await runGenerate({ target: "opencode", features: "permissions" });
    const configPath = join(testDir, "opencode.jsonc");
    const config = JSON.parse(await readFileContent(configPath));
    config.permissions.push({ action: "bash", resource: "npm *", effect: "allow" });
    await writeFileContent(configPath, JSON.stringify(config, null, 2));

    await runImport({ target: "opencode", features: "permissions" });

    const content = JSON.parse(await readFileContent(permissionsPath));
    expect(content.permission).toEqual({ bash: { "rm *": "deny" } });
    expect(content.opencode.permission.bash).toMatchObject({ "git *": "allow", "npm *": "allow" });
  });

  it("should import codexcli permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".codex", "config.toml"),
      `
default_permissions = "rulesync"

[permissions.rulesync]
extends = ":read-only"

[permissions.rulesync.filesystem]
"/workspace/project/**" = "read"
"/workspace/project/src/**" = "write"
"/workspace/project/.env" = "deny"

[permissions.rulesync.network]
enabled = true

[permissions.rulesync.network.domains]
"github.com" = "allow"
"example.com" = "deny"
`,
    );

    await runImport({ target: "codexcli", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.read["/workspace/project/**"]).toBe("allow");
    expect(content.permission.edit["/workspace/project/src/**"]).toBe("allow");
    expect(content.permission.read["/workspace/project/.env"]).toBe("deny");
    expect(content.permission.webfetch["github.com"]).toBe("allow");
    expect(content.permission.webfetch["example.com"]).toBe("deny");
    expect(content.codexcli.base_permission_profile).toBe(":read-only");
  });

  it("should narrow the kilo sandbox block to tighten-only keys at project scope", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {},
        kilo: {
          sandbox: { enabled: true, network: "deny", allowed_hosts: ["example.com"] },
        },
      }),
    );

    await runGenerate({ target: "kilo", features: "permissions" });

    // `allowed_hosts` is honored from the global config only, so a project
    // config that states it would be config Kilo ignores.
    const content = JSON.parse(await readFileContent(join(testDir, "kilo.jsonc")));
    expect(content.sandbox).toEqual({ enabled: true, network: "deny" });
  });

  it("should import kilo permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, "kilo.jsonc"),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "ask", "git *": "allow" },
            read: { ".env": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runImport({ target: "kilo", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash["git *"]).toBe("allow");
    expect(content.permission.read[".env"]).toBe("deny");
  });

  it("should import augmentcode permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".augment", "settings.json"),
      JSON.stringify(
        {
          toolPermissions: [
            {
              toolName: "launch-process",
              shellInputRegex: "^git .*$",
              permission: { type: "allow" },
            },
            {
              toolName: "view",
              permission: { type: "deny" },
            },
            {
              toolName: "save-file",
              permission: { type: "ask-user" },
            },
          ],
        },
        null,
        2,
      ),
    );

    await runImport({ target: "augmentcode", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash["git *"]).toBe("allow");
    expect(content.permission.read["*"]).toBe("deny");
    expect(content.permission.write["*"]).toBe("ask");
  });

  it("should import cline permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".cline", "command-permissions.json"),
      JSON.stringify(
        {
          allow: ["git *", "npm *"],
          deny: ["rm -rf *"],
        },
        null,
        2,
      ),
    );

    await runImport({ target: "cline", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash["git *"]).toBe("allow");
    expect(content.permission.bash["npm *"]).toBe("allow");
    expect(content.permission.bash["rm -rf *"]).toBe("deny");
  });

  it("should import qwencode permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".qwen", "settings.json"),
      JSON.stringify(
        {
          permissions: {
            allow: ["Bash(git *)", "Read(src/**)"],
            ask: ["Bash(git push *)"],
            deny: ["Bash(rm -rf *)"],
          },
        },
        null,
        2,
      ),
    );

    await runImport({ target: "qwencode", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash["git *"]).toBe("allow");
    expect(content.permission.bash["git push *"]).toBe("ask");
    expect(content.permission.bash["rm -rf *"]).toBe("deny");
    expect(content.permission.read["src/**"]).toBe("allow");
  });

  it("should import crush permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, "crush.json"),
      JSON.stringify(
        {
          permissions: {
            allowed_tools: ["bash", "view", "edit:write"],
            safe_commands: ["go build"],
            blocked_commands: ["kubectl"],
          },
          options: { disabled_tools: ["fetch"] },
        },
        null,
        2,
      ),
    );

    await runImport({ target: "crush", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash["*"]).toBe("allow");
    expect(content.permission.bash["go build"]).toBe("allow");
    expect(content.permission.bash.kubectl).toBe("deny");
    expect(content.permission.bash["kubectl *"]).toBe("deny");
    expect(content.permission.read["*"]).toBe("allow");
    expect(content.permission.webfetch["*"]).toBe("deny");
    // `tool:action` entries are narrower than a tool-wide rule and are not imported.
    expect(content.permission.edit).toBeUndefined();
  });

  it("should import pool permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".poolside", "settings.yaml"),
      [
        "tools:",
        "  shell:",
        "    allow: ['git *']",
        "    deny: ['rm -rf *']",
        "  web_fetch:",
        "    disabled: true",
        "paths:",
        "  allow:",
        "    - path: src/**",
        "      write: true",
        "  deny:",
        "    - path: .env",
        "",
      ].join("\n"),
    );

    await runImport({ target: "pool", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash).toEqual({ "git *": "allow", "rm -rf *": "deny" });
    // A disabled tool never runs, so it reads as a catch-all deny.
    expect(content.permission.webfetch).toEqual({ "*": "deny" });
    expect(content.permission.read).toEqual({ "src/**": "allow", ".env": "deny" });
    expect(content.permission.edit).toEqual({ "src/**": "allow", ".env": "deny" });
    expect(content.permission.write).toEqual({ "src/**": "allow", ".env": "deny" });
  });

  it("should import tabnine permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".tabnine", "agent", "settings.json"),
      JSON.stringify(
        {
          tools: {
            allowed: ["run_shell_command(git)", "read_file"],
            exclude: ["run_shell_command(rm -rf)", "web_fetch"],
          },
        },
        null,
        2,
      ),
    );

    await runImport({ target: "tabnine", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash["git *"]).toBe("allow");
    expect(content.permission.bash["rm -rf *"]).toBe("deny");
    expect(content.permission.read["*"]).toBe("allow");
    expect(content.permission.webfetch["*"]).toBe("deny");
  });

  it("should import kiro permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".kiro", "agents", "default.json"),
      JSON.stringify(
        {
          allowedTools: ["web_fetch"],
          toolsSettings: {
            shell: {
              allowedCommands: ["git *"],
              deniedCommands: ["rm *"],
            },
            read: {
              allowedPaths: ["src/**"],
              deniedPaths: [".env"],
            },
          },
        },
        null,
        2,
      ),
    );

    await runImport({ target: "kiro", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash["git *"]).toBe("allow");
    expect(content.permission.bash["rm *"]).toBe("deny");
    expect(content.permission.read["src/**"]).toBe("allow");
    expect(content.permission.read[".env"]).toBe("deny");
    expect(content.permission.webfetch["*"]).toBe("allow");
  });

  it("should import vibe permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".vibe", "config.toml"),
      [
        'enabled_tools = ["read_file"]',
        'disabled_tools = ["edit"]',
        "",
        "[tools.bash]",
        'permission = "ask"',
        'allow = ["git *"]',
        'deny = ["rm *"]',
      ].join("\n"),
    );

    await runImport({ target: "vibe", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    // `enabled_tools` is Vibe's exclusive allowlist, so it round-trips through
    // the vibe override instead of importing as `"*": "allow"` grants.
    expect(content.permission.read).toBeUndefined();
    expect(content.vibe.enabled_tools).toEqual(["read_file"]);
    expect(content.permission.edit["*"]).toBe("deny");
    expect(content.permission.bash["*"]).toBe("ask");
    expect(content.permission.bash["git *"]).toBe("allow");
    expect(content.permission.bash["rm *"]).toBe("deny");
  });

  it("should import copilotcli permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".github", "copilot", "settings.json"),
      JSON.stringify(
        {
          model: "claude-sonnet-4.5",
          deniedUrls: ["https://evil.example.com/*"],
        },
        null,
        2,
      ),
    );

    await runImport({ target: "copilotcli", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.webfetch["https://evil.example.com/*"]).toBe("deny");
  });

  it("should import codebuddy permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".codebuddy", "settings.json"),
      JSON.stringify(
        {
          model: "gpt-5",
          permissions: {
            defaultMode: "acceptEdits",
            allow: ["Bash(git:*)", "Read", "mcp__github"],
            ask: ["Bash(npm publish *)"],
            deny: ["Write(.env*)", "mcp__*"],
          },
        },
        null,
        2,
      ),
    );

    await runImport({ target: "codebuddy", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash).toEqual({ "git:*": "allow", "npm publish *": "ask" });
    expect(content.permission.read).toEqual({ "*": "allow" });
    expect(content.permission.write).toEqual({ ".env*": "deny" });
    expect(content.permission.mcp).toEqual({ "*": "deny" });
    expect(content.permission.mcp__github).toEqual({ "*": "allow" });
  });

  it("should import commandcode permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".commandcode", "settings.json"),
      JSON.stringify(
        {
          model: "gpt-5",
          permissions: {
            defaultMode: "acceptEdits",
            allow: ["Shell(git *)", "Read", "mcp__github__get_issue"],
            ask: ["Bash(npm publish *)"],
            deny: ["Write(.env*)", "edit_*"],
          },
        },
        null,
        2,
      ),
    );

    await runImport({ target: "commandcode", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash).toEqual({ "git *": "allow", "npm publish *": "ask" });
    expect(content.permission.read).toEqual({ "*": "allow" });
    expect(content.permission.write).toEqual({ ".env*": "deny" });
    expect(content.permission.mcp__github__get_issue).toEqual({ "*": "allow" });
  });

  it("should import lettacode permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".letta", "settings.json"),
      JSON.stringify(
        {
          permissions: {
            mode: "default",
            allow: ["Bash(git:*)", "Read", "Task"],
            alwaysAsk: ["Bash(npm publish)"],
            deny: ["Write(.env*)"],
          },
        },
        null,
        2,
      ),
    );

    await runImport({ target: "lettacode", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash).toEqual({ "git *": "allow", "npm publish": "ask" });
    expect(content.permission.read).toEqual({ "*": "allow" });
    expect(content.permission.write).toEqual({ ".env*": "deny" });
  });

  it("should import qoder permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".qoder", "settings.json"),
      JSON.stringify(
        {
          permissions: {
            trustDirectories: ["~/work"],
            allow: ["Bash(git log:*)", "Read", "mcp__context7__*"],
            ask: ["WebFetch"],
            deny: ["Edit(/.git/**)"],
          },
        },
        null,
        2,
      ),
    );

    await runImport({ target: "qoder", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash).toEqual({ "git log:*": "allow" });
    expect(content.permission.read).toEqual({ "*": "allow" });
    expect(content.permission.webfetch).toEqual({ "*": "ask" });
    expect(content.permission.edit).toEqual({ "/.git/**": "deny" });
    expect(content.permission["mcp__context7__*"]).toEqual({ "*": "allow" });
  });

  it("should import copilot permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".vscode", "settings.json"),
      JSON.stringify(
        {
          "editor.tabSize": 2,
          "chat.tools.terminal.autoApprove": { "git *": true, "rm -rf *": false },
        },
        null,
        2,
      ),
    );

    await runImport({ target: "copilot", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash["git *"]).toBe("allow");
    expect(content.permission.bash["rm -rf *"]).toBe("deny");
  });

  it("should import zoocode permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".vscode", "settings.json"),
      JSON.stringify(
        {
          "editor.tabSize": 2,
          "zoo-code.allowedCommands": ["git "],
          "zoo-code.deniedCommands": ["rm -rf"],
        },
        null,
        2,
      ),
    );

    await runImport({ target: "zoocode", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash["git "]).toBe("allow");
    expect(content.permission.bash["rm -rf"]).toBe("deny");
  });

  it("should import roo permissions into .rulesync/permissions.jsonc", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".vscode", "settings.json"),
      JSON.stringify(
        {
          "editor.tabSize": 2,
          "roo-cline.allowedCommands": ["git "],
          "roo-cline.deniedCommands": ["rm -rf"],
          // The other lineage's pair in the same file must not be imported by
          // this target.
          "zoo-code.allowedCommands": ["curl "],
        },
        null,
        2,
      ),
    );

    await runImport({ target: "roo", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(content.permission.bash["git "]).toBe("allow");
    expect(content.permission.bash["rm -rf"]).toBe("deny");
    expect(content.permission.bash["curl "]).toBeUndefined();
  });

  it("should merge successive imports from different tools per category", async () => {
    const testDir = getTestDir();

    await writeFileContent(
      join(testDir, ".claude", "settings.json"),
      JSON.stringify(
        {
          permissions: {
            allow: ["Bash(git *)", "Edit(src/**)"],
            deny: ["Read(.env)"],
          },
        },
        null,
        2,
      ),
    );
    await writeFileContent(
      join(testDir, ".vscode", "settings.json"),
      JSON.stringify({ "roo-cline.allowedCommands": ["npm "] }, null, 2),
    );

    await runImport({ target: "claudecode", features: "permissions" });
    await runImport({ target: "roo", features: "permissions" });

    const content = JSON.parse(
      await readFileContent(join(testDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    // Roo Code maps only shell commands, so the categories the Claude Code
    // import produced stay in place. Its `bash` adds `npm `; the `git *` glob
    // allow is literal text in Roo Code, which its import never reads back,
    // so its absence there is no change made in Roo Code, and it stays.
    expect(content.permission.bash).toEqual({ "npm ": "allow", "git *": "allow" });
    expect(content.permission.edit).toEqual({ "src/**": "allow" });
    expect(content.permission.read).toEqual({ ".env": "deny" });
  });
});

describe("E2E: permissions (global mode)", () => {
  const { getProjectDir, getHomeDir } = useGlobalTestDirectories();

  it("global matrix must cover every native global permissions tool target", () => {
    assertGenerateMatrixCoversTargets({
      processor: PermissionsProcessor,
      testedTargets: permissionsGlobalTargets,
      global: true,
    });
  });

  it.each([
    { target: "devin", outputPath: join(".config", "devin", "config.json") },
    { target: "factorydroid", outputPath: join(".factory", "settings.json") },
    { target: "junie", outputPath: join(".junie", "allowlist.json") },
  ])(
    "should generate $target permissions in home directory with --global",
    async ({ target, outputPath }) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();

      await writeFileContent(
        join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
        JSON.stringify(
          {
            root: true,
            permission: {
              bash: { "git status *": "allow", "rm *": "deny" },
            },
          },
          null,
          2,
        ),
      );

      await runGenerate({
        target,
        features: "permissions",
        global: true,
        env: { HOME_DIR: homeDir },
      });

      // Event mapping/serialization differs per tool, so assert the canonical
      // command patterns survive somewhere in the generated file.
      const generated = await readFileContent(join(homeDir, outputPath));
      expect(generated).toContain("git status *");
      expect(generated).toContain("rm *");
    },
  );

  // Junie has no `deny` (it writes `ask`) and no `webfetch`: an import right
  // after a generate must not take that for a change.
  it("should leave ~/.rulesync/permissions.jsonc unchanged on a junie generate and import", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const document = {
      permission: {
        bash: { "git *": "allow", "rm *": "deny" },
        read: { "**/.env": "deny" },
        edit: { "*": "ask" },
      },
      junie: { permission: { webfetch: { "*": "deny" } } },
    };
    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(document, null, 2),
    );
    const homePermissionsPath = join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
    await writeFileContent(homePermissionsPath, JSON.stringify(document, null, 2));

    await runGenerate({
      target: "junie",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });
    await runImport({
      target: "junie",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    expect(JSON.parse(await readFileContent(homePermissionsPath))).toEqual(document);
  });

  it("should generate and import bob permissions in ~/.bob/settings/settings.json (global-only)", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const settingsPath = join(homeDir, ".bob", "settings", "settings.json");

    // Bob keeps its other settings (and the hooks feature's `hooks` key) in
    // the same file, and the `approval` block carries group switches rulesync
    // does not author.
    await writeFileContent(
      settingsPath,
      JSON.stringify({
        locale: "en",
        approval: { allowed_permissions: ["read", "execute"] },
      }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git status": "allow", "git push": "ask", rm: "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "bob",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    expect(JSON.parse(await readFileContent(settingsPath))).toEqual({
      locale: "en",
      approval: {
        allowed_permissions: ["read", "execute"],
        allowedExecutors: [
          { toolId: "execute_command", approvedCommands: ["git status"], deniedCommands: ["rm"] },
        ],
      },
    });

    await runImport({
      target: "bob",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // A global import writes the user-level canonical file. Bob has no ask
    // tier, so the `ask` rule was never written and does not come back.
    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(imported.permission).toEqual({
      // A prefix deny keeps its reach as globs on import: `rm *` for the
      // command with arguments, and `rm*` for every command Bob's prefix match
      // blocks, `rmdir x` included.
      bash: { "git status": "allow", rm: "deny", "rm *": "deny", "rm*": "deny" },
    });
    // The whole-group switches round-trip through the `bob` override block.
    expect(imported.bob).toEqual({ approval: { allowed_permissions: ["read", "execute"] } });
  });

  it("should write bob group switches from the bob override block", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {},
          bob: {
            approval: { allowed_permissions: ["read", "todo"] },
            autoApprove: { skills: true },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "bob",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    expect(
      JSON.parse(await readFileContent(join(homeDir, ".bob", "settings", "settings.json"))),
    ).toEqual({
      approval: { allowed_permissions: ["read", "todo"] },
      autoApprove: { skills: true },
    });
  });

  it("should not create ~/.bob/settings/settings.json when no bash category is stated", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { read: { "*": "allow" } } }, null, 2),
    );

    await runGenerate({
      target: "bob",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    expect(await fileExists(join(homeDir, ".bob", "settings", "settings.json"))).toBe(false);
  });

  it.each([{ target: "kiro-cli" }, { target: "kiro-ide" }])(
    "should generate and import $target permissions in ~/.kiro/settings/permissions.yaml with --global",
    async ({ target }) => {
      const projectDir = getProjectDir();
      const homeDir = getHomeDir();
      const permissionsPath = join(homeDir, ".kiro", "settings", "permissions.yaml");

      // A rule Kiro (or the user) wrote for a capability rulesync does not map
      // must survive generation.
      await writeFileContent(
        permissionsPath,
        'rules:\n  - capability: mcp\n    match: ["github/*"]\n    effect: allow\n',
      );
      await writeFileContent(
        join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
        JSON.stringify(
          {
            permission: {
              bash: { "git status *": "allow", "git push *": "ask", "rm *": "deny" },
              read: { "*": "allow" },
            },
          },
          null,
          2,
        ),
      );

      await runGenerate({
        target,
        features: "permissions",
        global: true,
        env: { HOME_DIR: homeDir },
      });

      expect(load(await readFileContent(permissionsPath))).toEqual({
        rules: [
          { capability: "mcp", match: ["github/*"], effect: "allow" },
          { capability: "shell", match: ["git status *"], effect: "allow" },
          { capability: "shell", match: ["git push *"], effect: "ask" },
          { capability: "shell", match: ["rm *"], effect: "deny" },
          { capability: "fs_read", effect: "allow" },
        ],
      });

      await runImport({
        target,
        features: "permissions",
        global: true,
        env: { HOME_DIR: homeDir },
      });

      const imported = JSON.parse(
        await readFileContent(join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
      );
      expect(imported.permission).toEqual({
        bash: { "git status *": "allow", "git push *": "ask", "rm *": "deny" },
        read: { "*": "allow" },
      });
    },
  );

  it("should generate and import codewhale permissions in ~/.codewhale/permissions.toml (global-only)", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const permissionsPath = join(homeDir, ".codewhale", "permissions.toml");

    // A grant Codewhale's approval card remembered for one repository survives
    // the regenerate; the plain rule is replaced by the canonical block.
    await writeFileContent(
      permissionsPath,
      smolToml.stringify({
        rules: [
          { tool: "exec_shell", command: "make", action: "ask" },
          {
            tool: "exec_shell",
            command: "cargo test",
            command_exact: true,
            workspace: "/home/me/project",
            action: "allow",
          },
        ],
      }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git status": "allow", "git push *": "ask", "rm *": "deny" },
            read: { ".env": "deny" },
            edit: { "*": "ask" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "codewhale",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    expect(smolToml.parse(await readFileContent(permissionsPath))).toEqual({
      rules: [
        { tool: "exec_shell", command: "rm", action: "deny" },
        { tool: "read_file", path: ".env", action: "deny" },
        { tool: "apply_patch", action: "ask" },
        { tool: "edit_file", action: "ask" },
        { tool: "exec_shell", command: "git push", action: "ask" },
        { tool: "exec_shell", command: "git status", command_exact: true, action: "allow" },
        {
          tool: "exec_shell",
          command: "cargo test",
          command_exact: true,
          workspace: "/home/me/project",
          action: "allow",
        },
      ],
    });

    await runImport({
      target: "codewhale",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(imported.permission).toEqual({
      bash: { "git status": "allow", "git push *": "ask", "rm *": "deny" },
      read: { ".env": "deny" },
      edit: { "*": "ask" },
    });
    expect(imported.codewhale).toEqual({
      rules: [
        {
          tool: "exec_shell",
          command: "cargo test",
          command_exact: true,
          workspace: "/home/me/project",
          action: "allow",
        },
      ],
    });
  });

  it("should not create ~/.codewhale/permissions.toml when no category maps to Codewhale", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { webfetch: { "*": "allow" } } }, null, 2),
    );

    await runGenerate({
      target: "codewhale",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    expect(await fileExists(join(homeDir, ".codewhale", "permissions.toml"))).toBe(false);
  });

  it("should generate copilotcli permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            webfetch: {
              "https://docs.example.com/*": "allow",
              "https://evil.example.com/*": "deny",
              "https://ask.example.com/*": "ask",
            },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "copilotcli",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(await readFileContent(join(homeDir, ".copilot", "settings.json")));
    // User scope is the only scope that accepts an allow list.
    expect(generated.allowedUrls).toEqual(["https://docs.example.com/*"]);
    expect(generated.deniedUrls).toEqual(["https://evil.example.com/*"]);
  });

  it("should fail only the copilotcli target on an unknown sandbox key, also under --silent and --check", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const settingsPath = join(homeDir, ".copilot", "settings.json");
    const settings = JSON.stringify({ sandbox: { enabled: true } }, null, 2);
    await writeFileContent(settingsPath, settings);
    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: { bash: { "git *": "allow" } },
        copilotcli: {
          sandbox: {
            userPolicy: { filesystem: { readwritePaths: ["/data"], deniedPath: ["~/.ssh"] } },
          },
        },
      }),
    );
    const generate = (...flags: string[]) =>
      execFileAsync(
        rulesyncCmd,
        [
          ...rulesyncArgs,
          "generate",
          "--targets",
          "copilotcli,claudecode",
          "--features",
          "permissions",
          "--global",
          ...flags,
        ],
        { env: { ...process.env, HOME_DIR: homeDir, NODE_ENV: "e2e" } },
      );
    const failure = {
      code: 1,
      stderr: expect.stringContaining('"copilotcli.sandbox.userPolicy.filesystem.deniedPath"'),
    };

    await expect(generate("--silent")).rejects.toMatchObject(failure);

    // The other target is generated, and Copilot CLI's file is untouched.
    const claude = JSON.parse(await readFileContent(join(homeDir, ".claude", "settings.json")));
    expect(claude.permissions.allow).toEqual(["Bash(git *)"]);
    expect(await readFileContent(settingsPath)).toBe(settings);
    await expect(generate("--check")).rejects.toMatchObject(failure);
    await expect(generate("--check", "--silent")).rejects.toMatchObject(failure);
  });

  it("should generate codebuddy permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: { bash: { "git:*": "allow", "rm -rf *": "deny" }, websearch: { "*": "ask" } },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "codebuddy",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".codebuddy", "settings.json")),
    );
    expect(generated.permissions).toEqual({
      allow: ["Bash(git:*)"],
      ask: ["WebSearch"],
      deny: ["Bash(rm -rf *)"],
    });
  });

  it("should generate commandcode permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: { bash: { "git *": "allow", "rm -rf *": "deny" }, websearch: { "*": "ask" } },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "commandcode",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".commandcode", "settings.json")),
    );
    expect(generated.permissions).toEqual({
      allow: ["Shell(git *)"],
      ask: ["WebSearch"],
      deny: ["Shell(rm -rf *)"],
    });
  });

  it("should generate lettacode permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { bash: { "git *": "allow", "rm -rf *": "deny" } } }, null, 2),
    );

    await runGenerate({
      target: "lettacode",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(await readFileContent(join(homeDir, ".letta", "settings.json")));
    expect(generated.permissions).toEqual({
      allow: ["Bash(git:*)"],
      deny: ["Bash(rm -rf:*)"],
    });
  });

  it("should generate qoder permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { bash: { "git *": "allow", "rm -rf *": "deny" } } }, null, 2),
    );

    await runGenerate({
      target: "qoder",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(await readFileContent(join(homeDir, ".qoder", "settings.json")));
    expect(generated.permissions).toEqual({
      allow: ["Bash(git *)"],
      deny: ["Bash(rm -rf *)"],
    });
  });

  it("should generate qodercn permissions into ~/.qoder-cn/settings.json with --global, reading the qoder block", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: { bash: { "ls *": "allow" } },
          // The tool-scoped category replaces the shared one for qoder/qodercn.
          qoder: { permission: { bash: { "git *": "allow", "rm -rf *": "deny" } } },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "qodercn",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".qoder-cn", "settings.json")),
    );
    expect(generated.permissions).toEqual({
      allow: ["Bash(git *)"],
      deny: ["Bash(rm -rf *)"],
    });
    // Qoder's own user settings are left untouched.
    expect(await fileExists(join(homeDir, ".qoder", "settings.json"))).toBe(false);
  });

  it("should generate trae permissions into ~/.trae/permission/global.json (global-only)", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm -rf *": "deny" },
            "mcp__github__*": { "*": "ask" },
            webfetch: { "github.com": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "trae",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".trae", "permission", "global.json")),
    );
    expect(generated).toEqual({
      customProfiles: {
        defaultCustomProfile: {
          approval: {
            commandRules: {
              "git *": { approval: "allow" },
              "rm -rf *": { approval: "deny" },
            },
            mcpRules: { "github__*": { approval: "ask" } },
          },
        },
      },
      resourceAuthorization: { network: { allow: ["github.com"] } },
    });
  });

  it("should generate junie permissions as AllowListRuleSet objects (global-only)", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git ": "allow", "rm *": "deny" },
            edit: { "src/**": "allow" },
          },
          junie: {
            ruleDefaults: { executables: "ask" },
            readSecretFile: { rules: [{ pattern: "**/.env", action: "ask" }] },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "junie",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const content = JSON.parse(await readFileContent(join(homeDir, ".junie", "allowlist.json")));
    // Every rule group is Junie's AllowListRuleSet object ({ default?, rules }),
    // never a bare array — Junie rejects the array form for the whole file.
    // Canonical deny downgrades to ask (Junie has no deny).
    expect(content.rules.executables).toEqual({
      default: "ask",
      // Junie is first-match-wins, so restrictions are written ahead of allows.
      rules: [
        { pattern: "rm *", action: "ask" },
        { prefix: "git ", action: "allow" },
      ],
    });
    expect(content.rules.fileEditing).toEqual({ rules: [{ pattern: "src/**", action: "allow" }] });
    expect(content.rules.readSecretFile).toEqual({
      rules: [{ pattern: "**/.env", action: "ask" }],
    });
  });

  it("should generate Kimi Code permissions in the shared user config", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {
          bash: { "git status *": "allow", "rm *": "deny" },
          read: { "*": "allow" },
        },
        "kimi-code": {
          defaultPermissionMode: "manual",
          skills: { config: [{ name: "review-pr", enabled: false }] },
        },
      }),
    );

    await runGenerate({
      target: "kimi-code",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = smolToml.parse(
      await readFileContent(join(homeDir, ".kimi-code", "config.toml")),
    );
    expect(generated.default_permission_mode).toBe("manual");
    expect(generated.skills).toEqual({ config: [{ name: "review-pr", enabled: false }] });
    expect(generated.permission).toEqual({
      rules: [
        { decision: "deny", pattern: "Bash(rm *)", scope: "user" },
        { decision: "allow", pattern: "Bash(git status *)", scope: "user" },
        { decision: "allow", pattern: "Read", scope: "user" },
      ],
    });

    await runImport({
      target: "kimi-code",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(imported["kimi-code"]).toEqual({
      defaultPermissionMode: "manual",
      rules: [
        { decision: "deny", pattern: "Bash(rm *)", scope: "user" },
        { decision: "allow", pattern: "Bash(git status *)", scope: "user" },
        { decision: "allow", pattern: "Read", scope: "user" },
      ],
      skills: { config: [{ name: "review-pr", enabled: false }] },
    });
  });

  it("should generate and import continue permissions in ~/.continue/permissions.yaml (global-only)", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git status *": "allow", "git push *": "ask", "rm -rf *": "deny" },
            read: { ".env": "deny" },
            webfetch: { "*": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "continue",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Continue CLI policies are `Tool(pattern)` strings in three lists; the
    // canonical `deny` action is Continue's `exclude`.
    const generated = toTable(
      load(await readFileContent(join(homeDir, ".continue", "permissions.yaml"))),
    );
    expect(generated.allow).toEqual(["Bash(git status *)", "Fetch"]);
    expect(generated.ask).toEqual(["Bash(git push *)"]);
    expect(generated.exclude).toEqual(["Bash(rm -rf *)", "Read(.env)"]);

    await runImport({
      target: "continue",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(imported.permission.bash).toEqual({
      "git status *": "allow",
      "git push *": "ask",
      "rm -rf *": "deny",
    });
    expect(imported.permission.read).toEqual({ ".env": "deny" });
    expect(imported.permission.webfetch).toEqual({ "*": "allow" });
  });

  it("should generate and import the Kimi Code global tool switch", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    // `[tools]` is a second enforcement layer beside `[[permission.rules]]`: a
    // rule prompts, this removes the tool from every agent in every session.
    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: { bash: { "git status *": "allow" } },
        "kimi-code": {
          tools: { enabled: ["Bash", "Read"], disabled: ["mcp__github__*"] },
        },
      }),
    );

    await runGenerate({
      target: "kimi-code",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = smolToml.parse(
      await readFileContent(join(homeDir, ".kimi-code", "config.toml")),
    );
    expect(generated.tools).toEqual({ enabled: ["Bash", "Read"], disabled: ["mcp__github__*"] });

    await runImport({
      target: "kimi-code",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(imported["kimi-code"].tools).toEqual({
      enabled: ["Bash", "Read"],
      disabled: ["mcp__github__*"],
    });
  });

  it("should keep Kimi Code permission rules fail-closed and avoid broadening MCP grants", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {
          bash: { "*": "allow", "rm -rf *": "deny" },
          mcp: { "*": "allow" },
          mcp__github__create_issue: {
            "safe-input-*": "allow",
            "dangerous-input-*": "deny",
            "*": "ask",
          },
        },
      }),
    );

    await runGenerate({
      target: "kimi-code",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = smolToml.parse(
      await readFileContent(join(homeDir, ".kimi-code", "config.toml")),
    );
    expect(generated.permission).toEqual({
      rules: [
        { decision: "deny", pattern: "Bash(rm -rf *)", scope: "user" },
        { decision: "deny", pattern: "mcp__github__create_issue", scope: "user" },
        { decision: "ask", pattern: "mcp__github__create_issue", scope: "user" },
        { decision: "allow", pattern: "Bash", scope: "user" },
        { decision: "allow", pattern: "mcp__*", scope: "user" },
      ],
    });
  });

  it("should import Kimi Code permissions from the shared user config", async () => {
    const homeDir = getHomeDir();

    await writeFileContent(
      join(homeDir, ".kimi-code", "config.toml"),
      [
        'default_permission_mode = "auto"',
        "",
        "[[permission.rules]]",
        'decision = "allow"',
        'pattern = "Bash(git *)"',
        "",
        "[[permission.rules]]",
        'decision = "deny"',
        'pattern = "CustomTool"',
        'scope = "project"',
        'reason = "Project policy"',
      ].join("\n"),
    );

    await runImport({
      target: "kimi-code",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(imported.permission).toEqual({});
    expect(imported["kimi-code"]).toEqual({
      defaultPermissionMode: "auto",
      rules: [
        {
          decision: "allow",
          pattern: "Bash(git *)",
        },
        {
          decision: "deny",
          pattern: "CustomTool",
          scope: "project",
          reason: "Project policy",
        },
      ],
    });

    await runGenerate({
      target: "kimi-code",
      features: "permissions",
      global: true,
      inputRoots: [join(homeDir, RULESYNC_RELATIVE_DIR_PATH)],
      env: { HOME_DIR: homeDir },
    });
    const regenerated = smolToml.parse(
      await readFileContent(join(homeDir, ".kimi-code", "config.toml")),
    );
    expect(regenerated.permission).toEqual({
      rules: [
        { decision: "allow", pattern: "Bash(git *)" },
        {
          decision: "deny",
          pattern: "CustomTool",
          scope: "project",
          reason: "Project policy",
        },
      ],
    });
  });

  it("should preserve fully canonical Kimi Code permission order on import", async () => {
    const homeDir = getHomeDir();

    await writeFileContent(
      join(homeDir, ".kimi-code", "config.toml"),
      [
        "[[permission.rules]]",
        'decision = "deny"',
        'pattern = "Bash(git *)"',
        "",
        "[[permission.rules]]",
        'decision = "allow"',
        'pattern = "Bash(git status *)"',
      ].join("\n"),
    );

    await runImport({
      target: "kimi-code",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(imported.permission).toEqual({});
    expect(imported["kimi-code"]).toEqual({
      rules: [
        { decision: "deny", pattern: "Bash(git *)" },
        { decision: "allow", pattern: "Bash(git status *)" },
      ],
    });

    await runGenerate({
      target: "kimi-code",
      features: "permissions",
      global: true,
      inputRoots: [join(homeDir, RULESYNC_RELATIVE_DIR_PATH)],
      env: { HOME_DIR: homeDir },
    });

    const regenerated = smolToml.parse(
      await readFileContent(join(homeDir, ".kimi-code", "config.toml")),
    );
    expect(regenerated.permission).toEqual({
      rules: [
        { decision: "deny", pattern: "Bash(git *)" },
        { decision: "allow", pattern: "Bash(git status *)" },
      ],
    });
  });

  it("should merge Kimi Code hooks and permissions without clobbering user config", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(join(homeDir, ".kimi-code", "config.toml"), "telemetry = false\n");
    await writeFileContent(
      join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({
        version: 1,
        hooks: {
          preToolUse: [{ matcher: "Bash", command: "security-check" }],
        },
      }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {
          bash: { "git *": "allow" },
        },
      }),
    );

    await runGenerate({
      target: "kimi-code",
      features: "hooks,permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = smolToml.parse(
      await readFileContent(join(homeDir, ".kimi-code", "config.toml")),
    );
    expect(generated.telemetry).toBe(false);
    expect(generated.hooks).toEqual([
      {
        event: "PreToolUse",
        matcher: "Bash",
        command: expect.stringContaining("security-check"),
      },
    ]);
    expect((generated.hooks as Array<{ command: string }>)[0]?.command).toContain(projectDir);
    expect(generated.permission).toEqual({
      rules: [{ decision: "allow", pattern: "Bash(git *)", scope: "user" }],
    });
  });

  it("should merge Codewhale hooks and permissions into the user config.toml without clobbering each other", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const configPath = join(homeDir, ".codewhale", "config.toml");

    await writeFileContent(
      configPath,
      ['model = "deepseek-v4"', "", "[hooks]", "default_timeout_secs = 20", ""].join("\n"),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_HOOKS_RELATIVE_FILE_PATH),
      JSON.stringify({
        version: 1,
        hooks: { stop: [{ command: ".rulesync/hooks/audit.sh" }] },
      }),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: { bash: { "git status": "allow" } },
        codewhale: {
          approval_policy: "on-request",
          auto_review: { review_all_shell: true },
        },
      }),
    );

    await runGenerate({
      target: "codewhale",
      features: "hooks,permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = smolToml.parse(await readFileContent(configPath));
    // Each feature writes only the keys it owns, so the hooks table, the
    // permissions keys and the unrelated user setting all survive one run.
    expect(generated.model).toBe("deepseek-v4");
    expect(generated.hooks).toEqual({
      default_timeout_secs: 20,
      hooks: [{ event: "turn_end", command: ".rulesync/hooks/audit.sh" }],
    });
    expect(generated.approval_policy).toBe("on-request");
    expect(generated.auto_review).toEqual({ review_all_shell: true });
    // Shell rules go to the separate permissions.toml, not config.toml.
    expect(
      smolToml.parse(await readFileContent(join(homeDir, ".codewhale", "permissions.toml"))),
    ).toEqual({
      rules: [{ tool: "exec_shell", command: "git status", command_exact: true, action: "allow" }],
    });

    // A second run is stable: neither feature drops what the other wrote.
    await runGenerate({
      target: "codewhale",
      features: "hooks,permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });
    expect(smolToml.parse(await readFileContent(configPath))).toEqual(generated);
  });

  it("should generate claudecode permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git status *": "allow" },
            read: { ".env": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await writeFileContent(
      join(homeDir, ".claude", "settings.json"),
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo test" }] }],
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "claudecode",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(await readFileContent(join(homeDir, ".claude", "settings.json")));
    expect(Object.keys(generated)[0]).toBe("$schema");
    expect(generated.$schema).toBe(CLAUDECODE_SETTINGS_SCHEMA_URL);
    expect(generated.permissions.allow).toContain("Bash(git status *)");
    expect(generated.permissions.deny).toContain("Read(.env)");
    expect(generated.hooks).toEqual({
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo test" }] }],
    });
  });

  it("should generate opencode permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          root: true,
          permission: {
            bash: { "*": "ask", "git status *": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "opencode",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".config", "opencode", "opencode.jsonc")),
    );
    expect(generated.permissions).toContainEqual({
      action: "shell",
      resource: "git status *",
      effect: "allow",
    });
  });

  it("should generate opencodev1 permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          root: true,
          permission: {
            bash: { "*": "ask", "git status *": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "opencodev1",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".config", "opencode", "opencode.jsonc")),
    );
    expect(generated.permission.bash["git status *"]).toBe("allow");
  });

  it("should generate mimocode permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          root: true,
          permission: {
            bash: { "*": "ask", "git status *": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "mimocode",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".config", "mimocode", "mimocode.jsonc")),
    );
    expect(generated.permission.bash["git status *"]).toBe("allow");
  });

  it("should generate codexcli permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "pnpm lint": "allow" },
            read: { "/workspace/project/**": "allow" },
            webfetch: { "github.com": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "codexcli",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const parsed = smolToml.parse(await readFileContent(join(homeDir, ".codex", "config.toml")));
    const table = toTable(parsed);
    expect(table.default_permissions).toBe("rulesync");
    const permissions = toTable(table.permissions);
    const rulesyncProfile = toTable(permissions.rulesync);
    const filesystem = toTable(rulesyncProfile.filesystem);
    const network = toTable(rulesyncProfile.network);
    const domains = toTable(network.domains);
    expect(filesystem["/workspace/project/**"]).toBe("read");
    expect(domains["github.com"]).toBe("allow");

    const rulesContent = await readFileContent(join(homeDir, ".codex", "rules", "rulesync.rules"));
    expect(rulesContent).toContain('pattern = ["pnpm", "lint"]');
    expect(rulesContent).toContain('decision = "allow"');
  });

  it("should generate cursor permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git status *": "allow", "rm -rf *": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "cursor",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".cursor", "cli-config.json")),
    );
    expect(generated.permissions.allow).toContain("Shell(git status *)");
    expect(generated.permissions.deny).toContain("Shell(rm -rf *)");
  });

  it("should generate kilo permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "ask", "git status *": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "kilo",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".config", "kilo", "kilo.jsonc")),
    );
    expect(generated.permission.bash["git status *"]).toBe("allow");
  });

  it("should write every kilo sandbox key with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({
        permission: {},
        kilo: {
          sandbox: {
            enabled: true,
            network: "deny",
            allowed_hosts: ["example.com:443"],
            writable_paths: ["/tmp"],
          },
        },
      }),
    );

    await runGenerate({
      target: "kilo",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".config", "kilo", "kilo.jsonc")),
    );
    expect(generated.sandbox).toEqual({
      enabled: true,
      network: "deny",
      allowed_hosts: ["example.com:443"],
      writable_paths: ["/tmp"],
    });
  });

  it("should generate augmentcode permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git status *": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "augmentcode",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(await readFileContent(join(homeDir, ".augment", "settings.json")));
    const entries = augmentToolPermissionsOf(generated);
    expect(
      entries.some(
        (e) =>
          e.toolName === "launch-process" &&
          e.shellInputRegex === "^git status .*$" &&
          e.permission.type === "allow",
      ),
    ).toBe(true);
  });

  it("should generate qwencode permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git status *": "allow" },
            read: { ".env": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "qwencode",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(await readFileContent(join(homeDir, ".qwen", "settings.json")));
    expect(generated.permissions.allow).toContain("Bash(git status *)");
    expect(generated.permissions.deny).toContain("Read(.env)");
  });

  it("should generate crush permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            read: { "*": "allow" },
            webfetch: { "*": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "crush",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".config", "crush", "crush.json")),
    );
    expect(generated.permissions.allowed_tools).toEqual(["view"]);
    expect(generated.options.disabled_tools).toEqual(["fetch"]);
  });

  it("should generate zcode permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { bash: { "*": "deny" } } }, null, 2),
    );

    await runGenerate({
      target: "zcode",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".zcode", "cli", "config.json")),
    );
    expect(generated).toEqual({ permission: { disallowedTools: ["Bash", "js"] } });
  });

  it("should generate pool permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow" },
            read: { "~/.ssh/**": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "pool",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = load(
      await readFileContent(join(homeDir, ".config", "poolside", "settings.yaml")),
    );
    expect(generated).toEqual({
      tools: { shell: { allow: ["git *"] } },
      paths: { deny: [{ path: "~/.ssh/**" }] },
    });
  });

  it("should generate tabnine permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git status *": "allow" },
            webfetch: { "*": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "tabnine",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".tabnine", "agent", "settings.json")),
    );
    expect(generated.tools.allowed).toContain("run_shell_command(git status)");
    expect(generated.tools.exclude).toContain("web_fetch");
  });

  it("should generate antigravity-cli permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: {
              "git status *": "allow",
              "npm run test:*": "allow",
              "rm -rf *": "deny",
              "git push * --force": "deny",
            },
            read: { "src/**": "allow", "~/.ssh/**": "deny" },
            webfetch: { "https://example.com/*": "allow" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "antigravity-cli",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // The Antigravity CLI uses Claude-Code-style `permissions.allow/deny`
    // arrays over the Fine-Grained Permissions Engine action vocabulary
    // (`command`/`read_file`/`write_file`/`read_url`/...). Permissions are
    // global-scope only, so there is no project-mode equivalent.
    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".gemini", "antigravity-cli", "settings.json")),
    );
    expect(generated.permissions.allow).toContain("command(git status)");
    // agy matches word by word, so a glob inside a word is a per-word regex
    // and a `*` that spans words has no spelling. Such a deny is widened to
    // its leading literal words, so it still blocks what it was meant to.
    expect(generated.permissions.allow).toContain("command(regex:^npm$ ^run$ ^test:.*$)");
    // agy does not expand `~`, so a `~/` path is written with the absolute
    // home directory; the file lives in that home and is never shared.
    expect(generated.permissions.deny).toEqual([
      "command(git push)",
      "command(rm -rf)",
      `read_file(${homeDir.replaceAll("\\", "/")}/.ssh)`,
    ]);
    expect(generated.permissions.allow).toContain("read_file(src)");
    expect(generated.permissions.allow).toContain("read_url(example.com)");
  });

  it("should generate warp permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git status .*": "allow", "rm -rf .*": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "warp",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Warp's settings.toml lives in a platform-specific directory and exposes
    // command permissions as regex allow/deny lists under [agents.profiles].
    // Permissions are global-scope only, so there is no project-mode equivalent.
    const warpDir =
      process.platform === "darwin"
        ? ".warp"
        : process.platform === "win32"
          ? join("AppData", "Local", "warp", "Warp", "config")
          : join(".config", "warp-terminal");
    const generated = await readFileContent(join(homeDir, warpDir, "settings.toml"));
    expect(generated).toContain("agent_mode_command_execution_allowlist");
    expect(generated).toContain("git status .*");
    expect(generated).toContain("rm -rf .*");
  });

  it("should generate warpcli permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git status .*": "allow", "rm -rf .*": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "warpcli",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // The Warp Agent CLI keeps its own platform-specific settings.toml and
    // always runs the `default` execution profile, so the command lists land
    // there directly — no legacy [agents.profiles] keys.
    const generated = smolToml.parse(
      await readFileContent(join(homeDir, warpcliConfigDir(), "settings.toml")),
    );
    expect(generated).toEqual({
      agents: {
        execution_profiles: {
          default: { command_allowlist: ["git status .*"], command_denylist: ["rm -rf .*"] },
        },
      },
    });
  });

  it("should generate deepagents permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", ls: "allow", "rm -rf *": "deny" },
          },
          deepagents: {
            startup: { mode: "auto" },
            mcp: { disabled_project_servers: ["filesystem"] },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "deepagents",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // dcode auto-approves a command whose executable name is in
    // `[shell].allow_list` of the user config and asks about everything else,
    // so allow rules are reduced to their executable and deny rules have no
    // counterpart. Permissions are global-scope only: dcode reads no
    // project-level config file.
    const generated = smolToml.parse(
      await readFileContent(join(homeDir, ".deepagents", "config.toml")),
    );
    const shell = generated.shell as Record<string, unknown>;
    expect(shell.allow_list).toEqual(["git", "ls"]);
    expect(generated.startup).toEqual({ mode: "auto" });
    expect(generated.mcp).toEqual({ disabled_project_servers: ["filesystem"] });
  });

  it("should generate gitlabduo permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git status": "allow", "npm run *": "allow", "rm -rf *": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "gitlabduo",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // GitLab Duo CLI reads the `permissions` setting only from the user
    // settings file and enforces only `allow` statements, so the deny rule is
    // reported rather than written.
    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".gitlab", "duo", "settings.json")),
    );
    expect(generated).toEqual({
      permissions: [
        { action: "run_command", resource: "git status", effect: "allow" },
        { action: "run_command", resource: "npm run *", effect: "allow" },
      ],
    });
  });

  it("should rewrite an fx settings file holding the generated rules in an unsafe order", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { bash: { "rm *": "deny", "*": "allow" } } }),
    );
    const generate = (check: boolean) =>
      runGenerate({
        target: "fx",
        features: "permissions",
        global: true,
        check,
        env: { HOME_DIR: homeDir },
      });
    const filePath = join(homeDir, ".fx", "settings.json");
    await generate(false);
    const generated = await readFileContent(filePath);
    // fx applies the last matching rule: the catch-all allow last lets `rm` run.
    const bash = JSON.parse(generated).permission.bash;
    await writeFileContent(
      filePath,
      JSON.stringify({
        permission: { bash: Object.fromEntries(Object.entries(bash).toReversed()) },
      }),
    );

    await expect(generate(true)).rejects.toMatchObject({ code: 1 });

    await generate(false);
    expect(await readFileContent(filePath)).toBe(generated);
    await generate(true);
  });

  it("should not loosen the source when importing Vibe config.d fragments", async () => {
    const homeDir = getHomeDir();
    const sourcePath = join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
    const fragment = join(homeDir, ".vibe", "config.d", "10-a.toml");
    const run = {
      target: "vibe",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    } as const;
    const source = {
      permission: { external_directory: { "*": "deny" }, bash: { "*": "deny" } },
    };
    await writeFileContent(sourcePath, JSON.stringify(source));
    await writeFileContent(
      join(homeDir, ".vibe", "config.toml"),
      '[tools.bash]\npermission = "always"\n',
    );

    // The fragment's ask is no reason to drop the source's deny, and its
    // disabled bash keeps the deny the config.toml alone would loosen.
    await writeFileContent(fragment, 'outside_workdir = "ask"\ndisabled_tools = ["bash"]\n');
    await runImport(run);
    expect(JSON.parse(await readFileContent(sourcePath)).permission).toEqual(source.permission);

    // Without a fragment it can read, the import does not go on without it.
    await writeFileContent(fragment, "disabled_tools = [");
    await runImport(run).catch(() => undefined);
    expect(JSON.parse(await readFileContent(sourcePath)).permission).toEqual(source.permission);
  });

  it("should not freeze the rules fx generation restated when importing an edited fx file", async () => {
    const homeDir = getHomeDir();
    // A global import writes the user-level source, so generate reads it too.
    const sourcePath = join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
    const settingsPath = join(homeDir, ".fx", "settings.json");
    const run = { target: "fx", features: "permissions", global: true, env: { HOME_DIR: homeDir } };
    const canonical = {
      "*": { "*": "ask", ".env": "deny" },
      read: { "src/**": "allow" },
      mcp__x: { "*": "deny" },
      mcp__x__t: { "*": "allow" },
    };
    await writeFileContent(sourcePath, JSON.stringify({ permission: canonical }));
    await runGenerate({ ...run, inputRoots: [join(homeDir, RULESYNC_RELATIVE_DIR_PATH)] });
    const edited = JSON.parse(await readFileContent(settingsPath));
    edited.permission.bash = { "npm *": "allow" };
    await writeFileContent(settingsPath, JSON.stringify(edited));

    // Only the edit comes back, not the denies restated into `read` and the
    // MCP keys, and a second round changes nothing.
    await runImport(run);
    const imported = await readFileContent(sourcePath);
    expect(JSON.parse(imported)).toEqual({
      permission: { ...canonical, bash: { "npm *": "allow" } },
    });
    await runGenerate({ ...run, inputRoots: [join(homeDir, RULESYNC_RELATIVE_DIR_PATH)] });
    await runImport(run);
    expect(await readFileContent(sourcePath)).toBe(imported);

    // So loosening the source loosens fx everywhere.
    await writeFileContent(
      sourcePath,
      JSON.stringify({ permission: { read: { "*": "allow" }, mcp__x: { "*": "allow" } } }),
    );
    await runGenerate({ ...run, inputRoots: [join(homeDir, RULESYNC_RELATIVE_DIR_PATH)] });
    expect(JSON.parse(await readFileContent(settingsPath)).permission).toEqual({
      read: { "*": "allow" },
      "mcp_x_*": { "*": "allow" },
    });
  });

  it("should generate and import fx permissions in ~/.fx/settings.json with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git *": "allow", "rm *": "deny" },
            read: { "**/.env": "deny" },
            webfetch: { "domain:docs.rs": "allow" },
          },
        },
        null,
        2,
      ),
    );
    // fx keeps every user preference and the per-workspace entries in the
    // same file, so they must survive the merge.
    await writeFileContent(
      join(homeDir, ".fx", "settings.json"),
      JSON.stringify({
        permission_mode: "ask",
        workspaces: { "/work/app": { permission: { bash: { "make *": "allow" } } } },
      }),
    );

    await runGenerate({
      target: "fx",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const settings = JSON.parse(await readFileContent(join(homeDir, ".fx", "settings.json")));
    expect(settings.permission_mode).toBe("ask");
    expect(settings.workspaces).toEqual({
      "/work/app": { permission: { bash: { "make *": "allow" } } },
    });
    expect(settings.permission).toEqual({
      bash: { "git *": "allow", "rm *": "deny", rm: "deny" },
      read: { "**/.env": "deny", ".env": "deny" },
      web_fetch: { "domain:docs.rs": "allow" },
    });

    await runImport({
      target: "fx",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(imported.permission).toEqual({
      bash: { "git *": "allow", "rm *": "deny" },
      read: { "**/.env": "deny" },
      webfetch: { "domain:docs.rs": "allow" },
    });
  });

  it("should generate zed permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "ask", "git status *": "allow", "rm -rf *": "deny" },
            read: { ".env": "deny" },
          },
        },
        null,
        2,
      ),
    );

    // Pre-seed the shared global settings with unrelated user config to verify
    // the non-destructive merge into `~/.config/zed/settings.json`.
    await writeFileContent(
      join(homeDir, getZedGlobalDir(), "settings.json"),
      JSON.stringify(
        {
          theme: "One Dark",
          context_servers: { my_server: { command: "x" } },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "zed",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, getZedGlobalDir(), "settings.json")),
    );
    const tools = generated.agent.tool_permissions.tools;
    // `bash` → `terminal`, `*` → per-tool default, `ask` → `confirm`.
    expect(tools.terminal.default).toBe("confirm");
    expect(tools.terminal.always_allow).toEqual([
      { pattern: "git status *", case_sensitive: false },
    ]);
    expect(tools.terminal.always_deny).toEqual([{ pattern: "rm -rf *", case_sensitive: false }]);
    // `read` maps to a tool Zed does not gate, so no inert entry is written.
    expect(tools.read_file).toBeUndefined();
    // Unrelated user settings preserved by the non-destructive merge.
    expect(generated.theme).toBe("One Dark");
    expect(generated.context_servers.my_server.command).toBe("x");
  });

  it("should generate and import the zed override and tool_permissions with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: { bash: { "*": "ask", "npm *": "allow", "rm *": "deny" } },
          zed: {
            sandbox_permissions: { network_hosts: ["*.github.com"], write_paths: ["/tmp/build"] },
            profiles: { review: { name: "Review", tools: { terminal: false } } },
            default_profile: "review",
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "zed",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const agent = JSON.parse(
      await readFileContent(join(homeDir, getZedGlobalDir(), "settings.json")),
    ).agent;
    expect(agent.sandbox_permissions).toEqual({
      network_hosts: ["*.github.com"],
      write_paths: ["/tmp/build"],
    });
    expect(agent.profiles).toEqual({ review: { name: "Review", tools: { terminal: false } } });
    expect(agent.default_profile).toBe("review");
    // The canonical block still owns tool_permissions.
    expect(agent.tool_permissions.tools.terminal.always_deny).toEqual([
      { pattern: "rm *", case_sensitive: false },
    ]);

    await runImport({
      target: "zed",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    // `terminal` → `bash`, `confirm` → `ask`.
    expect(imported.permission.bash).toEqual({ "*": "ask", "npm *": "allow", "rm *": "deny" });
    expect(imported.zed.default_profile).toBe("review");
    expect(imported.zed.profiles).toEqual({
      review: { name: "Review", tools: { terminal: false } },
    });
  });

  it("should generate amp permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            edit_file: { "*": "deny" },
            "builtin:Bash": { "*": "deny" },
          },
        },
        null,
        2,
      ),
    );

    // Pre-seed the shared global settings with unrelated config (e.g. MCP) to
    // verify the non-destructive merge into `~/.config/amp/settings.json`.
    await writeFileContent(
      join(homeDir, ".config", "amp", "settings.json"),
      JSON.stringify(
        {
          "amp.mcpServers": { my_server: { command: "x" } },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "amp",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const generated = JSON.parse(
      await readFileContent(join(homeDir, ".config", "amp", "settings.json")),
    );
    expect(generated["amp.tools.disable"]).toEqual(["builtin:Bash", "edit_file"]);
    // Unrelated user settings preserved by the non-destructive merge.
    expect(generated["amp.mcpServers"].my_server.command).toBe("x");
  });

  it("should generate vibe permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          root: true,
          permission: {
            bash: { "*": "ask", "git status": "allow" },
            edit: { "*": "deny" },
          },
        },
        null,
        2,
      ),
    );

    await runGenerate({
      target: "vibe",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const parsed = toTable(
      smolToml.parse(await readFileContent(join(homeDir, ".vibe", "config.toml"))),
    );
    const tools = toTable(parsed.tools);
    const bash = toTable(tools.bash);
    expect(bash.permission).toBe("ask");
    expect(bash.allowlist).toEqual(["git status"]);
    expect(parsed.disabled_tools).toContain("edit");
  });

  it("should generate rovodev permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "ask", "git status": "allow", "rm *": "deny" },
            read: { "*": "allow" },
            edit: { "*": "deny" },
          },
        },
        null,
        2,
      ),
    );

    // Pre-seed config.yml with unrelated user settings to verify the
    // non-destructive merge into ~/.rovodev/config.yml.
    await writeFileContent(
      join(homeDir, ".rovodev", "config.yml"),
      "agent:\n  model: claude\nsessions:\n  retention: 30\n",
    );

    await runGenerate({
      target: "rovodev",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const parsed = load(await readFileContent(join(homeDir, ".rovodev", "config.yml")));
    const root = toTable(parsed);
    const toolPermissions = toTable(root.toolPermissions);
    const bash = toTable(toolPermissions.bash);
    // `bash` catch-all -> bash.default; other patterns -> bash.commands, where
    // Rovo Dev expects regular expressions.
    expect(bash.default).toBe("ask");
    expect(bash.commands).toEqual([
      { command: "^rm( [\\s\\S]*)?$", permission: "deny" },
      { command: "git status", permission: "allow" },
    ]);
    // `read` -> inspection tools, `edit` -> mutation tools, nested under
    // `toolPermissions.tools` where Rovo Dev reads them.
    const tools = toTable(toolPermissions.tools);
    expect(tools.open_files).toBe("allow");
    expect(tools.create_file).toBe("deny");
    // Unrelated user settings preserved by the non-destructive merge.
    expect(toTable(root.agent).model).toBe("claude");
    expect(toTable(root.sessions).retention).toBe(30);

    await runImport({
      target: "rovodev",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });
    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(imported.permission.bash).toEqual({
      "*": "ask",
      "git status": "allow",
      "rm *": "deny",
    });
  });

  it("should generate and import rovo permissions in ~/.rovo/config.yml next to the mcp block", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    // `rovo` reads the `rovodev` block.
    const rovodevBlock = { permission: { read: { "*": "allow" } } };
    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        { permission: { bash: { "*": "ask", "git status": "allow" } }, rovodev: rovodevBlock },
        null,
        2,
      ),
    );
    await writeFileContent(
      join(projectDir, RULESYNC_MCP_RELATIVE_FILE_PATH),
      JSON.stringify({ mcpServers: { "test-server": { command: "echo", args: ["hi"] } } }),
    );
    // Rovo CLI's own settings, including a user key inside the `mcp` block.
    await writeFileContent(
      join(homeDir, ".rovo", "config.yml"),
      [
        "version: 1",
        "agent:",
        "  modelId: claude",
        "mcp:",
        "  allowedMcpServers:",
        "    - keep-me",
        "",
      ].join("\n"),
    );

    await runGenerate({
      target: "rovo",
      features: "mcp,permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const root = toTable(load(await readFileContent(join(homeDir, ".rovo", "config.yml"))));
    const toolPermissions = toTable(root.toolPermissions);
    expect(toTable(toolPermissions.bash)).toEqual({
      default: "ask",
      commands: [{ command: "git status", permission: "allow" }],
    });
    expect(toTable(toolPermissions.tools).open_files).toBe("allow");
    expect(root.version).toBe(1);
    expect(toTable(root.agent).modelId).toBe("claude");
    // Both features wrote the shared file: the MCP pointer sits next to the
    // user's own `mcp` key.
    expect(toTable(root.mcp)).toEqual({
      allowedMcpServers: ["keep-me"],
      mcpConfigPath: "~/.rovo/mcp.json",
    });
    expect(await readFileContent(join(homeDir, ".rovo", "mcp.json"))).toContain("test-server");
    // Rovo CLI does not read ~/.rovodev, so nothing is written there.
    expect(await fileExists(join(homeDir, ".rovodev", "config.yml"))).toBe(false);

    // A global import merges into the user-level canonical file, whose
    // `rovodev` block Rovo Dev CLI's own import owns.
    await writeFileContent(
      join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { webfetch: { "*": "ask" } }, rovodev: rovodevBlock }, null, 2),
    );
    await runImport({
      target: "rovo",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    // The shared block scopes read. While it exists the import also holds
    // back the looser git status allow.
    expect(imported.permission).toEqual({
      bash: { "*": "ask" },
      webfetch: { "*": "ask" },
    });
    expect(imported.rovodev).toEqual(rovodevBlock);
  });

  it("should generate goose permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "allow" },
            edit: { "*": "ask" },
            webfetch: { "*": "deny" },
          },
        },
        null,
        2,
      ),
    );

    // Pre-seed permission.yaml with a smart_approve LLM cache to verify the
    // non-destructive merge into ~/.config/goose/permission.yaml.
    await writeFileContent(
      join(homeDir, ".config", "goose", "permission.yaml"),
      [
        "smart_approve:",
        "  always_allow:",
        "    - shell",
        "  ask_before: []",
        "  never_allow: []",
      ].join("\n"),
    );

    await runGenerate({
      target: "goose",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Goose persists per-tool permission overrides under the `user` key of the
    // global ~/.config/goose/permission.yaml, with allow/ask/deny mapped onto
    // always_allow/ask_before/never_allow lists of tool names. Permissions are
    // global-scope only, so there is no project-mode equivalent.
    const parsed = load(
      await readFileContent(join(homeDir, ".config", "goose", "permission.yaml")),
    );
    const root = toTable(parsed);
    const user = toTable(root.user);
    expect(user.always_allow).toEqual(["shell"]);
    expect(user.ask_before).toEqual(["edit"]);
    expect(user.never_allow).toEqual(["webfetch"]);
    // The smart_approve LLM cache is preserved by the non-destructive merge.
    const smartApprove = toTable(root.smart_approve);
    expect(smartApprove.always_allow).toEqual(["shell"]);
  });

  it("should generate grokbuild permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "allow", "rm *": "deny" },
          },
        },
        null,
        2,
      ),
    );

    // Pre-seed config.toml with an existing [mcp_servers] table to verify the
    // non-destructive merge into ~/.grok/config.toml. The coarse
    // `permission_mode` is only kept in sync when the file already sets it.
    await writeFileContent(
      join(homeDir, ".grok", "config.toml"),
      [
        "[mcp_servers.example]",
        'command = "echo"',
        "",
        "[ui]",
        'theme = "dark"',
        'permission_mode = "always-approve"',
      ].join("\n"),
    );

    await runGenerate({
      target: "grokbuild",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // The coarse `[ui] permission_mode` toggle in the global
    // ~/.grok/config.toml is a user-level setting. A `deny` rule collapses the
    // lossy mapping to `ask`.
    const content = await readFileContent(join(homeDir, ".grok", "config.toml"));
    expect(content).toContain('permission_mode = "ask"');
    // The existing MCP server config and other [ui] keys are preserved.
    expect(content).toContain("[mcp_servers.example]");
    expect(content).toContain('theme = "dark"');
  });

  it("should generate takt permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "*": "allow", "rm *": "deny" },
          },
        },
        null,
        2,
      ),
    );

    // Pre-seed config.yaml with unrelated user settings to verify the
    // non-destructive merge into ~/.takt/config.yaml.
    await writeFileContent(
      join(homeDir, ".takt", "config.yaml"),
      ["provider: claude", "model: claude-sonnet"].join("\n"),
    );

    await runGenerate({
      target: "takt",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Takt gates tools with the coarse `default_permission_mode` under
    // `provider_profiles.<provider>` in the global ~/.takt/config.yaml. A `deny`
    // rule collapses the lossy mapping to `readonly`.
    const parsed = toTable(load(await readFileContent(join(homeDir, ".takt", "config.yaml"))));
    const profiles = toTable(parsed.provider_profiles);
    expect(toTable(profiles.claude).default_permission_mode).toBe("readonly");
    // Unrelated user settings preserved by the non-destructive merge.
    expect(parsed.model).toBe("claude-sonnet");
  });

  it("should generate hermesagent permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          permission: {
            bash: { "git status *": "allow", "rm -rf *": "deny" },
          },
        },
        null,
        2,
      ),
    );

    // Pre-seed config.yaml with unrelated user settings to verify the
    // non-destructive merge into ~/.hermes/config.yaml.
    await writeFileContent(
      join(homeDir, getHermesagentGlobalDir(), "config.yaml"),
      ["model: hermes-large", "terminal: tmux"].join("\n"),
    );

    await runGenerate({
      target: "hermesagent",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    // Hermes Agent has no project-scoped permissions location; permissions are
    // merged into the shared global ~/.hermes/config.yaml. Allow rules are also
    // surfaced as a flat `command_allowlist`, and the canonical map is preserved
    // under `permissions.rulesync` for round-tripping.
    const parsed = toTable(
      load(await readFileContent(join(homeDir, getHermesagentGlobalDir(), "config.yaml"))),
    );
    expect(parsed.command_allowlist).toEqual(["git status *"]);
    // The bash deny reaches Hermes's hard denylist (previously silently dropped),
    // with the bare command, which Hermes's matcher does not read into ` *`.
    expect(toTable(parsed.approvals).deny).toEqual(["rm -rf *", "rm -rf"]);
    const permissions = toTable(parsed.permissions);
    const rulesyncProfile = toTable(permissions.rulesync);
    const permissionMap = toTable(rulesyncProfile.permission);
    const bash = toTable(permissionMap.bash);
    expect(bash["git status *"]).toBe("allow");
    expect(bash["rm -rf *"]).toBe("deny");
    // Unrelated user settings preserved by the non-destructive merge.
    expect(parsed.model).toBe("hermes-large");
    expect(parsed.terminal).toBe("tmux");
  });

  it("should manage its own approvals.tools rows of hermesagent and keep the user's", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();
    const sourcePath = join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH);
    const configPath = join(homeDir, getHermesagentGlobalDir(), "config.yaml");
    const generateWith = async (permission: Record<string, unknown>) => {
      await writeFileContent(sourcePath, JSON.stringify({ permission }));
      await runGenerate({
        target: "hermesagent",
        features: "permissions",
        global: true,
        env: { HOME_DIR: homeDir },
      });
      return toTable(toTable(load(await readFileContent(configPath))).approvals).tools;
    };
    await writeFileContent(
      configPath,
      ["approvals:", "  tools:", "    send_message: ask", "    web_search: ask"].join("\n"),
    );

    expect(await generateWith({ read: { "*": "ask" }, websearch: { "*": "deny" } })).toEqual({
      send_message: "ask",
      web_search: "deny",
      read_file: "ask",
    });

    expect(await generateWith({ bash: { "git *": "allow" } })).toEqual({
      send_message: "ask",
      web_search: "ask",
    });
  });

  it("should import native Hermes permission settings without private provenance", async () => {
    const homeDir = getHomeDir();
    await writeFileContent(
      join(homeDir, getHermesagentGlobalDir(), "config.yaml"),
      [
        "model: hermes-large",
        'command_allowlist: ["git *", "pnpm *"]',
        "approvals:",
        '  deny: ["rm -rf *"]',
        "  mode: smart",
        "security:",
        "  allow_private_urls: false",
        "  website_blocklist:",
        "    enabled: true",
        "    domains: [evil.example.com]",
        "skills:",
        "  write_approval: true",
        "memory:",
        "  write_approval: false",
      ].join("\n"),
    );

    await runImport({
      target: "hermesagent",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const imported = JSON.parse(
      await readFileContent(join(homeDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH)),
    );
    expect(imported.permission).toEqual({
      bash: {
        "git *": "allow",
        "pnpm *": "allow",
        "rm -rf *": "deny",
      },
      webfetch: { "evil.example.com": "deny" },
    });
    expect(imported.hermes).toEqual({
      approvals: { mode: "smart" },
      security: { allow_private_urls: false },
      skills: { write_approval: true },
      memory: { write_approval: false },
    });
    expect(imported.model).toBeUndefined();
  });

  it("should generate omp permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { bash: { "*": "allow" } } }, null, 2),
    );
    await writeFileContent(
      join(homeDir, ".omp", "agent", "config.yml"),
      ["tools:", "  approval:", "    eval: prompt", ""].join("\n"),
    );

    await runGenerate({
      target: "omp",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const parsed = load(await readFileContent(join(homeDir, ".omp", "agent", "config.yml")));
    expect(parsed).toEqual({ tools: { approval: { eval: "prompt", bash: "allow" } } });
  });

  it("should generate pi permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: {}, pi: { defaultTools: ["bash"] } }, null, 2),
    );
    await writeFileContent(
      join(homeDir, ".pi", "agent", "settings.json"),
      JSON.stringify({ theme: "light" }, null, 2),
    );

    await runGenerate({
      target: "pi",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const parsed = JSON.parse(
      await readFileContent(join(homeDir, ".pi", "agent", "settings.json")),
    );
    expect(parsed.defaultTools).toEqual(["bash"]);
    expect(parsed.theme).toBe("light");
  });

  it("should generate deepcode permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ root: true, permission: { bash: { "rm -rf *": "deny" } } }, null, 2),
    );
    await writeFileContent(
      join(homeDir, ".deepcode", "deepcode_config.json"),
      JSON.stringify({ security: { accessPreset: "ask" } }),
    );

    await runGenerate({
      target: "deepcode",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const parsed = JSON.parse(
      await readFileContent(join(homeDir, ".deepcode", "deepcode_config.json")),
    );
    expect(parsed.security).toEqual({
      accessPreset: "ask",
      permissions: { bash: { "rm -rf *": "deny" } },
    });
  });

  it("should generate kimchi permissions in the user config directory with --global", async () => {
    const homeDir = getHomeDir();
    await writeFileContent(
      join(getProjectDir(), RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ permission: { bash: { "sudo *": "deny" } } }),
    );

    await runGenerate({
      target: "kimchi",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    expect(
      JSON.parse(
        await readFileContent(join(homeDir, ".config", "kimchi", "harness", "permissions.json")),
      ),
    ).toEqual({ deny: ["bash(sudo *)"] });
  });

  it("should generate maki permissions in the user config directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify({ root: true, permission: { bash: { "*": "allow", "sudo *": "deny" } } }),
    );

    await runGenerate({
      target: "maki",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    expect(
      smolToml.parse(
        await readFileContent(join(homeDir, makiGlobalConfigDir(), "permissions.toml")),
      ),
    ).toEqual({ bash: { default: "allow", deny: ["sudo *"] } });
  });

  it("should generate reasonix permissions in home directory with --global", async () => {
    const projectDir = getProjectDir();
    const homeDir = getHomeDir();

    await writeFileContent(
      join(projectDir, RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH),
      JSON.stringify(
        {
          root: true,
          permission: {
            bash: { "git status *": "allow" },
            read: { ".env": "deny" },
          },
        },
        null,
        2,
      ),
    );

    // Pre-seed ~/.reasonix/config.toml with the MCP [[plugins]] table to verify
    // the non-destructive merge into the shared global config.
    await writeFileContent(
      join(homeDir, ".reasonix", "config.toml"),
      ["[[plugins]]", 'name = "existing"', 'command = "node"'].join("\n"),
    );

    await runGenerate({
      target: "reasonix",
      features: "permissions",
      global: true,
      env: { HOME_DIR: homeDir },
    });

    const parsed = toTable(
      smolToml.parse(await readFileContent(join(homeDir, ".reasonix", "config.toml"))),
    );
    const permissions = toTable(parsed.permissions);
    expect(permissions.allow).toContain("Bash(git status *)");
    expect(permissions.deny).toContain("read_file(.env)");
    expect(toTableArray(parsed.plugins)).toMatchObject([{ name: "existing", command: "node" }]);
  });
});

type AugmentEntry = {
  toolName: string;
  shellInputRegex?: string;
  permission: { type: string };
};

function augmentToolPermissionsOf(value: unknown): AugmentEntry[] {
  if (!value || typeof value !== "object") {
    return [];
  }
  const record: Record<string, unknown> = { ...value };
  const entries = record.toolPermissions;
  if (!Array.isArray(entries)) {
    return [];
  }
  return entries.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") {
      return [];
    }
    const e: Record<string, unknown> = { ...entry };
    const toolName = typeof e.toolName === "string" ? e.toolName : null;
    const rawPermission = e.permission;
    if (!rawPermission || typeof rawPermission !== "object") {
      return [];
    }
    const permission: Record<string, unknown> = { ...rawPermission };
    if (!toolName || typeof permission.type !== "string") {
      return [];
    }
    const shellInputRegex = typeof e.shellInputRegex === "string" ? e.shellInputRegex : undefined;
    return [{ toolName, shellInputRegex, permission: { type: permission.type } }];
  });
}

function toTable(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return { ...value };
  }
  return {};
}

function toTableArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map(toTable);
}
