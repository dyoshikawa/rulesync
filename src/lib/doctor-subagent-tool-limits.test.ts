import { join, relative } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ConfigResolver } from "../config/config-resolver.js";
import { RULESYNC_CONFIG_SCHEMA_URL } from "../constants/rulesync-paths.js";
import { toolSubagentFactories } from "../features/subagents/subagents-processor.js";
import { createMockLogger } from "../test-utils/mock-logger.js";
import { setupTestDirectory } from "../test-utils/test-directories.js";
import { CLIError } from "../types/json-output.js";
import { writeFileContent } from "../utils/file.js";
import { ConsoleLogger } from "../utils/logger.js";
import { checkSubagentToolLimits } from "./doctor-subagent-tool-limits.js";
import { doctorCommand } from "./doctor.js";

const CODE = "subagents/tool-limits-not-carried";

describe("checkSubagentToolLimits", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  const toDisplayPath = (absolutePath: string) => relative(testDir, absolutePath);

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const writeConfig = async (config: Record<string, unknown>) => {
    await writeFileContent(
      join(testDir, "rulesync.jsonc"),
      JSON.stringify({ $schema: RULESYNC_CONFIG_SCHEMA_URL, features: ["subagents"], ...config }),
    );
  };

  /** Frontmatter values are written as JSON, which YAML reads as is. */
  const writeSubagent = async (
    frontmatter: Record<string, unknown>,
    relativeFilePath = "reviewer.md",
  ) => {
    const fields = { name: "reviewer", description: "Reviews code.", ...frontmatter };
    const yaml = Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
    await writeFileContent(
      join(testDir, ".rulesync", "subagents", relativeFilePath),
      `---\n${yaml.join("\n")}\n---\n\nReview the code.\n`,
    );
  };

  const check = async () =>
    checkSubagentToolLimits({
      config: await ConfigResolver.resolve(
        { silent: true },
        { logger: new ConsoleLogger({ silent: true }) },
      ),
      toDisplayPath,
    });

  /** The targets a report is made about, in config order. */
  const reportedTargets = async () =>
    (await check()).map(({ code, message }) => {
      expect(code).toBe(CODE);
      return /so on '([^']+)' it runs/.exec(message)?.[1];
    });

  it("names the subagent, the limit and each target without one", async () => {
    // As after `import --targets claudecode`: the limit is in a section of a
    // target the config does not enable.
    await writeConfig({ targets: ["opencode", "codexcli", "qwencode"] });
    await writeSubagent({
      targets: ["*"],
      claudecode: { disallowedTools: "Write, Edit, Bash" },
    });

    const diagnostics = await check();
    expect(diagnostics).toHaveLength(3);
    expect(diagnostics[0]).toEqual({
      severity: "warning",
      code: CODE,
      file: join(".rulesync", "subagents", "reviewer.md"),
      message: expect.stringContaining(
        "Subagent 'reviewer' sets tool limits for 'claudecode' ('disallowedTools'), but the subagent rulesync generates for 'opencode' carries none",
      ),
      hint: expect.stringContaining("Set one for 'opencode'"),
    });
    expect(await reportedTargets()).toEqual(["opencode", "codexcli", "qwencode"]);
  });

  it.each([
    ["claudecode", { tools: ["Read"] }],
    ["claudecode", { permissionMode: "plan" }],
    ["claudecode", { permissionMode: "dontAsk" }],
    ["codexcli", { sandbox_mode: "read-only" }],
    ["cursor", { readonly: true }],
    ["opencode", { tools: { write: false } }],
    ["opencode", { permission: { bash: { "*": "deny" } } }],
    ["devin", { permissions: { deny: ["exec"] } }],
    ["vibe", { disabled_tools: ["bash"] }],
    ["codewhale", { permissions: { allow_shell: false } }],
    ["roo", { groups: ["read"] }],
    ["fx", { tools: ["*", "!shell"] }],
    ["reasonix", { "read-only": true }],
    ["mimocode", { tool_allowlist: ["read"] }],
    ["codexcli", { default_permissions: ":read-only" }],
    ["openbitfun", { readonly: true }],
    ["openbitfun", { kind: "mode", tools: ["Read"] }],
  ])("sees a limit in the %s section: %j", async (section, value) => {
    await writeConfig({ targets: ["qwencode"] });
    await writeSubagent({ [section]: value });

    expect(await reportedTargets()).toEqual(["qwencode"]);
  });

  it.each([
    ["claudecode", { model: "opus" }],
    ["claudecode", { tools: "*" }],
    ["claudecode", { tools: "", disallowedTools: [] }],
    ["claudecode", { permissionMode: "default" }],
    ["claudecode", { permissionMode: "bypassPermissions" }],
    ["claudecode", { permissionMode: "acceptEdits" }],
    ["codexcli", { sandbox_mode: "workspace-write" }],
    ["cursor", { readonly: false }],
    ["reasonix", { "read-only": false }],
    ["codexcli", { default_permissions: ":workspace" }],
    ["opencode", { permission: { bash: { "git diff": "allow" } } }],
    ["roo", { groups: ["read", "edit", "command", "mcp"] }],
    ["kiro", { allowedTools: ["read"] }],
    // A subagent has no tools, or read-only ones, there unless it lists more.
    ["gitlabduo", { tools: ["read_file"] }],
    ["openhands", { tools: ["terminal"] }],
    ["zero", { tools: ["read-only", "edit"] }],
    ["openbitfun", { tools: ["Read", "Write"] }],
    // These targets read another section.
    ["agentsmd", { tools: ["read"] }],
    ["claudecode-plugin", { tools: ["Read"] }],
    // The format ignores the key.
    ["goose", { tools: ["read"] }],
  ])("reports nothing when the %s section restricts nothing: %j", async (section, value) => {
    await writeConfig({ targets: ["qwencode"] });
    await writeSubagent({ [section]: value });

    expect(await check()).toEqual([]);
  });

  it.each([
    ["amp", { model: "anthropic/claude-sonnet-4-6", tools: { exclude: ["edit_file"] } }],
    ["augmentcode", { disabled_tools: ["launch-process"] }],
    ["bob", { groups: ["read"] }],
    ["codexcli", { sandbox_mode: "read-only" }],
    ["codewhale", { tools: { posture: "read-only" } }],
    ["copilot", { tools: ["read"] }],
    ["cursor", { readonly: true }],
    ["deepcode", { "disallowed-tools": ["shell"] }],
    ["devin", { "allowed-tools": ["read"] }],
    ["fx", { tools: ["read_file"] }],
    ["grokbuild", { permission_mode: "plan" }],
    ["kilo", { permission: { bash: "deny" } }],
    ["kimchi", { disallowed_tools: ["bash"] }],
    ["kiro-cli", undefined],
    ["lettacode", { sandbox: "read-only" }],
    ["mimocode", { tool_allowlist: ["read"] }],
    ["opencode", { permission: { edit: "deny" } }],
    ["reasonix", { "read-only": true }],
    ["qwencode", { approvalMode: "plan" }],
    ["roo", { groups: ["read", ["edit", { fileRegex: "\\.md$" }]] }],
    ["vibe", { tools: { bash: { permission: "never" } } }],
    ["xum", { base: "exec", tools: { remove: ["bash"] } }],
  ])("accepts the %s target's own limit: %j", async (target, value) => {
    await writeConfig({ targets: [target] });
    const own = target === "kiro-cli" ? { kiro: { tools: ["read"] } } : { [target]: value };
    await writeSubagent({ claudecode: { disallowedTools: ["Write"] }, ...own });
    expect(await check()).toEqual([]);

    const model = target === "amp" ? { amp: { model: "anthropic/claude-sonnet-4-6" } } : {};
    await writeSubagent({ claudecode: { disallowedTools: ["Write"] }, ...model });
    expect(await reportedTargets()).toEqual([target]);
  });

  it.each([
    ["qwencode", { tools: ["*"] }],
    ["cursor", { readonly: false }],
    ["codexcli", { sandbox_mode: "danger-full-access" }],
    ["reasonix", { "read-only": false }],
    ["mimocode", { permission: "allow" }],
    ["opencode", { permission: "allow" }],
    ["opencodev1", { permission: { "*": "allow" } }],
    ["roo", { groups: ["read", "edit", "command", "mcp"] }],
  ])("accepts full access stated for the %s target: %j", async (target, value) => {
    await writeConfig({ targets: [target] });
    await writeSubagent({ claudecode: { tools: ["Read"] }, [target]: value });

    expect(await check()).toEqual([]);
  });

  it("does not take an allow rule for one command as a limit of the target", async () => {
    await writeConfig({ targets: ["opencode"] });
    await writeSubagent({
      claudecode: { tools: ["Read"] },
      opencode: { permission: { bash: { "git diff": "allow" } } },
    });

    expect(await reportedTargets()).toEqual(["opencode"]);
  });

  it("reads the generated file, not the section named after the target", async () => {
    await writeConfig({ targets: ["claudecode", "claudecode-plugin"] });
    await writeSubagent({ claudecode: { tools: ["Read"] } });
    expect(await check()).toEqual([]);

    // Claude Code ignores `permissionMode` in a plugin agent, so rulesync drops it.
    await writeSubagent({ claudecode: { permissionMode: "plan" } });
    expect(await reportedTargets()).toEqual(["claudecode-plugin"]);
  });

  it("says so when the target's format cannot hold a limit", async () => {
    await writeConfig({ targets: ["goose"] });
    // Written to the file, but Goose does not read it.
    await writeSubagent({ claudecode: { tools: ["Read"] }, goose: { tools: ["read"] } });

    expect(await check()).toEqual([
      expect.objectContaining({
        severity: "warning",
        code: CODE,
        message: expect.stringContaining(
          "the subagent format rulesync writes for 'goose' cannot hold a tool limit",
        ),
        hint: expect.stringContaining("Leave 'goose' out of the subagent's 'targets'"),
      }),
    ]);
  });

  it("skips targets the subagent is not generated for", async () => {
    await writeConfig({
      targets: { claudecode: ["subagents"], qwencode: ["subagents"], opencode: ["rules"] },
      features: undefined,
    });
    await writeSubagent({ targets: ["claudecode"], claudecode: { tools: ["Read"] } });
    expect(await check()).toEqual([]);

    // Amp runs no agent without a model.
    await writeConfig({ targets: ["amp"] });
    await writeSubagent({ claudecode: { tools: ["Read"] } });
    expect(await check()).toEqual([]);
  });

  it("skips targets that do not read a nested subagent", async () => {
    await writeConfig({ targets: ["claudecode", "qwencode"] });
    await writeSubagent({ claudecode: { tools: ["Read"] } }, join("review", "security.md"));

    expect(await check()).toEqual([]);
  });

  it("skips targets that give a subagent no tools or read-only ones by default", async () => {
    await writeConfig({ targets: ["gitlabduo", "openhands", "openbitfun", "theia", "zero"] });
    await writeSubagent({ claudecode: { tools: ["Read"] } });
    expect(await check()).toEqual([]);

    // An OpenBitFun mode has writable tools by default.
    await writeSubagent({ claudecode: { tools: ["Read"] }, openbitfun: { kind: "mode" } });
    expect(await reportedTargets()).toEqual(["openbitfun"]);
  });

  it.each([
    ["agentsmd", "antigravity-ide", { tools: ["read_file"] }],
    ["agentsmd", "musecode", { disallowedTools: ["shell"] }],
    ["claudecode-plugin", "claudecode", { disallowedTools: ["Write"] }],
    ["copilotcli-plugin", "copilotcli", { tools: ["read"] }],
    ["devin-plugin", "devin", { "allowed-tools": ["read"] }],
    ["kimi-code-plugin", "kimi-code", { tools: ["Read"] }],
    ["kiro-cli", "kiro", { tools: ["read"] }],
    ["qodercn", "qoder", { tools: ["Read"] }],
    ["rovo", "rovodev", { tools: ["open_files"] }],
    ["vibe-plugin", "vibe", { disabled_tools: ["bash"] }],
    ["zcode-plugin", "zcode", { tools: ["Read"] }],
    ["zoocode", "roo", { groups: ["read"] }],
  ])("names a section '%s' reads: '%s'", async (target, section, limit) => {
    // Rovo CLI has global subagents only.
    const global = target === "rovo";
    vi.stubEnv("HOME_DIR", testDir);
    await writeConfig({ targets: [target], simulateSubagents: true, global });
    // The limit in the target's own section has no effect.
    const source = { junie: { tools: ["Read"] }, [target]: limit };
    await writeSubagent(source);
    const [diagnostic] = await check();
    expect(diagnostic?.hint).toMatch(new RegExp(`in the .*'${section}'.* section of the subagent`));
    expect(diagnostic?.message).toContain("sets tool limits for 'junie' ('tools'), but");

    await writeSubagent({ ...source, [section]: limit });
    expect(await check()).toEqual([]);
  });

  it("reports every project target whose subagents have all tools by default", async () => {
    const targets = [...toolSubagentFactories]
      .filter(([, { meta }]) => meta.supportsProject && meta.toolLimits !== "opt-in")
      .map(([target]) => target)
      // Amp needs a model; the two Claude Code targets write the limit.
      .filter((target) => !["amp", "claudecode", "claudecode-legacy"].includes(target));
    const missing: string[] = [];
    for (const target of targets) {
      await writeConfig({ targets: [target], simulateSubagents: true });
      await writeSubagent({ claudecode: { permissionMode: "plan" } });
      if ((await reportedTargets())[0] !== target) missing.push(target);
    }
    expect(missing).toEqual([]);
  });

  it("strips control characters from the subagent name", async () => {
    await writeConfig({ targets: ["qwencode"] });
    await writeSubagent({ name: "evil\u001b[2J name", claudecode: { tools: ["Read"] } });

    expect((await check())[0]?.message).toContain("Subagent 'evil[2J name'");
  });

  it("fails doctor --strict", async () => {
    await writeConfig({ targets: ["claudecode", "qwencode"] });
    await writeSubagent({ claudecode: { tools: ["Read"] } });
    await expect(doctorCommand(createMockLogger(), {})).resolves.toBeUndefined();
    await expect(doctorCommand(createMockLogger(), { strict: true })).rejects.toThrow(CLIError);

    await writeSubagent({ claudecode: { tools: ["Read"] }, qwencode: { tools: ["read_file"] } });
    await expect(doctorCommand(createMockLogger(), { strict: true })).resolves.toBeUndefined();
  });
});
